"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { after, before, test } = require("node:test");
const { check, format, parseFragment, render, renderTestFlight } = require("../lib/notes.js");

// Real git, because which fragments a release has is git's answer: what a diff calls added, and which tags a commit
// contains. The repository is built once and only read; it takes nothing from the host's git configuration.
const ISOLATED = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const gitAt = (cwd) => (args) => execFileSync("git", args, { cwd, env: ISOLATED, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const entry = (category, summary) => ({ category, summary });
const fragment = (...entries) => JSON.stringify({ entries });

let root, git;
const commits = {};

/** Commit `files` (path to content) on the fixture's branch and remember the commit under `name`. */
function commit(name, files, tag) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, "repo", path)), { recursive: true });
    writeFileSync(join(root, "repo", path), content);
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", name]);
  if (tag) git(["tag", tag]);
  commits[name] = git(["rev-parse", "HEAD"]).trim();
}

before(() => {
  root = mkdtempSync(join(tmpdir(), "release-notes-"));
  mkdirSync(join(root, "repo"));
  git = gitAt(join(root, "repo"));
  git(["init", "-q", "-b", "main"]);
  commit("first", { "changelog.d/APP-1.json": fragment(entry("Fixed", "The first fix.")), "changelog.d/README.md": "Notes." }, "v1.0.0");
  commit("candidate", {
    "changelog.d/APP-2.json": fragment(entry("Added", "A new thing.")),
    "changelog.d/APP-3.json": JSON.stringify({ skip: "A build setting nobody sees." }),
  }, "v1.1.0-rc.1");
  commit("later", { "changelog.d/APP-10.json": fragment(entry("Fixed", "A later fix."), entry("Added", "A later thing <b>.")), "src/app.swift": "1" });
  commit("unnoted", { "src/app.swift": "2", "README.md": "Read me." }, "v1.2.0");
  commit("skipped", { "src/app.swift": "3", "changelog.d/APP-11.json": JSON.stringify({ skip: "A rename inside the app." }) });
  commit("broken", { "changelog.d/APP-12.json": fragment(entry("Improved", "Faster.")) });
  commit("original", { "src/version": "2" }, "v2.0.0");
  commit("replacement", { "changelog.d/APP-20.json": fragment(entry("Added", "Shipped in build two.")) });
  commit("next", { "changelog.d/APP-21.json": fragment(entry("Added", "New version.")) }, "v2.1.0");
  commit("again", { "changelog.d/APP-22.json": fragment(entry("Fixed", "Rebuild fix.")) });
});

after(() => rmSync(root, { recursive: true, force: true }));

const notes = (tag, name) => render(git, { tag, sha: commits[name], directory: "changelog.d" });

test("a release's notes are the fragments added since the last release, grouped New then Fixed in ticket order", () => {
  const result = notes("v1.1.0", "skipped");
  assert.equal(result.previous, "v1.0.0", "a release counts from the last release, past its own candidates");
  assert.equal(result.text, "New\n- A new thing.\n- A later thing <b>.\n\nFixed\n- A later fix.");
  assert.equal(result.markdown, "### New\n\n- A new thing.\n- A later thing \\<b\\>.\n\n### Fixed\n\n- A later fix.\n");
  assert.equal(result.count, 3);
});

test("rebuilds keep cumulative Markdown but send testers just the changes since the previous build", () => {
  const result = render(git, { tag: "v1.1.0", sha: commits.later, directory: "changelog.d", base: commits.candidate });
  assert.match(result.markdown, /A new thing/);
  assert.equal(result.text, "New\n- A later thing <b>.\n\nFixed\n- A later fix.");
});

function publishedBuild(sha) {
  return async (method, path) => {
    assert.equal(method, "GET");
    if (path === "/git/ref/tags/v2.0.0") return { status: 200, data: { object: { type: "commit", sha: commits.original } } };
    assert.equal(path, "/releases/tags/v2.0.0");
    return { status: 200, data: { body: sha ? `Notes\n<!-- testflight-build:2 ${sha} -->` : "Original notes" } };
  };
}

test("the final build of the previous version bounds both the next release and its rebuilds", async () => {
  const options = { tag: "v2.1.0", sha: commits.next, directory: "changelog.d" };
  const api = publishedBuild(commits.replacement);
  const first = await renderTestFlight(git, options, api);
  assert.equal(first.previous, commits.replacement);
  assert.equal(first.markdown, "### New\n\n- New version.\n");
  assert.equal(first.text, "New\n- New version.");
  const next = await renderTestFlight(git, { ...options, sha: commits.again, base: commits.next }, api);
  assert.equal(next.markdown, first.markdown + "\n### Fixed\n\n- Rebuild fix.\n");
  assert.equal(next.text, "Fixed\n- Rebuild fix.");
  assert.equal(next.count, 2);
});

test("TestFlight notes accept a legacy release but refuse a marker outside the release range", async () => {
  const options = { tag: "v2.1.0", sha: commits.next, directory: "changelog.d" };
  const legacy = await renderTestFlight(git, options, publishedBuild());
  assert.equal(legacy.markdown, render(git, options).markdown);
  for (const invalid of [commits.first, commits.again]) {
    await assert.rejects(renderTestFlight(git, options, publishedBuild(invalid)), /outside/);
  }
});

test("a prerelease's notes count from the prerelease before it", () => {
  const result = notes("v1.1.0-rc.2", "skipped");
  assert.equal(result.previous, "v1.1.0-rc.1");
  assert.equal(result.text, "New\n- A later thing <b>.\n\nFixed\n- A later fix.");
});

test("a first release's notes are every fragment, also when its own tag already exists", () => {
  const result = notes("v1.0.0", "first");
  assert.equal(result.previous, undefined);
  assert.equal(result.text, "Fixed\n- The first fix.");
});

test("a release whose fragments are all skips has empty notes", () => {
  assert.deepEqual(notes("v1.3.0", "skipped"), { previous: "v1.2.0", count: 0, text: "", markdown: "" });
});

test("a shallow checkout is refused, since without tags every fragment would read as new", () => {
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${join(root, "repo")}`, join(root, "shallow")], { env: ISOLATED });
  assert.throws(() => render(gitAt(join(root, "shallow")), { tag: "v1.1.0", sha: "HEAD", directory: "changelog.d" }), /fetch-depth: 0/);
});

test("text over the limit drops whole changes from the end and says how many", () => {
  const long = `Three${"!".repeat(40)}`;
  const entries = [entry("Added", "One."), entry("Fixed", "Two."), entry("Fixed", long)];
  assert.equal(format(entries, 40).text, "New\n- One.\n\n…and 2 more changes");
  assert.equal(format(entries, 50).text, "New\n- One.\n\nFixed\n- Two.\n\n…and 1 more change");
  assert.equal(format(entries, 4000).text, `New\n- One.\n\nFixed\n- Two.\n- ${long}`);
});

test("a fragment that is not an entries list or a skip, or whose summary is not written for a user, is refused naming the file", () => {
  for (const [source, reason] of [
    ["{", /not JSON/],
    [JSON.stringify({ entries: [] }), /use \{"entries"/],
    [JSON.stringify({ entries: [entry("Fixed", "A fix.")], skip: "no" }), /use \{"entries"/],
    [JSON.stringify({ skip: "" }), /"skip" is one line/],
    [fragment(entry("Improved", "Faster.")), /entries\[0\]\.category is one of Added, Changed, Fixed, Security/],
    [fragment({ category: "Fixed", summary: "A fix.", highlight: true }), /entries\[0\] has exactly/],
    [fragment(entry("Fixed", "A fix."), entry("Fixed", "Two\nlines.")), /entries\[1\]\.summary is one line/],
    [fragment(entry("Fixed", "x".repeat(201))), /at most 200 characters/],
    [fragment(entry("Fixed", "A fix for APP-7.")), /no ticket key/],
    [fragment(entry("Fixed", "A fix (#12).")), /no ticket key/],
    [fragment(entry("Fixed", "A fix to `load`.")), /no ticket key/],
  ]) assert.throws(() => parseFragment("changelog.d/APP-9.json", source), (error) => error.message.startsWith("changelog.d/APP-9.json: ") && reason.test(error.message), source);
  assert.deepEqual(parseFragment("changelog.d/APP-9.json", fragment(entry("Fixed", "Text now reads as UTF-8."))), [entry("Fixed", "Text now reads as UTF-8.")]);
});

test("a change to a shipped path needs a new fragment, which an entry or a skip gives", () => {
  const change = (base, head) => check(git, { base: commits[base], head: commits[head], directory: "changelog.d", paths: ["src/**"] });
  assert.deepEqual(change("candidate", "later").added, ["changelog.d/APP-10.json"]);
  assert.deepEqual(change("unnoted", "skipped").added, ["changelog.d/APP-11.json"]);
  assert.throws(() => change("later", "unnoted"), /src\/app\.swift is part of what ships, and this change adds no release note/);
  assert.deepEqual(check(git, { base: commits.later, head: commits.unnoted, directory: "changelog.d", paths: ["lib/**"] }).added, [], "a change to no shipped path needs none");
});

test("a change that adds an invalid fragment is refused naming the file", () => {
  assert.throws(() => check(git, { base: commits.skipped, head: commits.broken, directory: "changelog.d", paths: [] }), /changelog\.d\/APP-12\.json: entries\[0\]\.category/);
});
