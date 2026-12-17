"use strict";
// A release's notes, from the fragment each change adds (RELEASES.md#release-notes). No dependencies: the action runs
// on the runner's own Node.
const { posix } = require("node:path");
const { compareVersions, latestVersion, parseVersion, releaseBuild } = require("./release.js");
const { changedPaths } = require("./suites.js");

/** A fragment's categories in the order a release prints them, each with its heading. */
const HEADINGS = { Added: "New", Changed: "Changed", Fixed: "Fixed", Security: "Security" };
/** App Store Connect's limit on a build's "What to Test" text. */
const TEXT_LIMIT = 4000;
const SUMMARY_LIMIT = 200;

const isLine = (value) => typeof value === "string" && value.length > 0 && value === value.trim() && !/[\u0000-\u001f]/.test(value);

/**
 * The entries of the fragment at `path`, or none for a skip. Throws, naming the file, unless it is
 * `{"entries": [{"category", "summary"}]}` or `{"skip": "<reason>"}`.
 * @returns {{ category: string, summary: string }[]}
 */
function parseFragment(path, source) {
  const fail = (why) => {
    throw new Error(`${path}: ${why}`);
  };
  let data;
  try {
    data = JSON.parse(source);
  } catch (error) {
    fail(`not JSON (${error.message}).`);
  }
  const keys = data !== null && typeof data === "object" ? Object.keys(data) : [];
  if (keys.length === 1 && keys[0] === "skip") {
    if (!isLine(data.skip)) fail('"skip" is one line saying why nobody using the product sees the change.');
    return [];
  }
  if (keys.length !== 1 || keys[0] !== "entries" || !Array.isArray(data.entries) || !data.entries.length) {
    fail('use {"entries": [{"category": "Fixed", "summary": "…"}]} or {"skip": "<reason>"}.');
  }
  // A fragment named after its ticket may not repeat the tracker's keys in what a user reads.
  const tracker = /^([A-Z][A-Z0-9]*)-\d+/.exec(posix.basename(path))?.[1];
  return data.entries.map((entry, i) => {
    const where = `entries[${i}]`;
    if (entry === null || typeof entry !== "object" || Object.keys(entry).sort().join() !== "category,summary") fail(`${where} has exactly "category" and "summary".`);
    if (!Object.hasOwn(HEADINGS, entry.category)) fail(`${where}.category is one of ${Object.keys(HEADINGS).join(", ")}.`);
    const { summary } = entry;
    if (!isLine(summary) || summary.length > SUMMARY_LIMIT) fail(`${where}.summary is one line of at most ${SUMMARY_LIMIT} characters.`);
    if (/#\d|`/.test(summary) || (tracker && new RegExp(`\\b${tracker}-\\d`).test(summary))) {
      fail(`${where}.summary is written for the person using the product: no ticket key, pull request number or code formatting.`);
    }
    return { category: entry.category, summary };
  });
}

const isFragment = (directory) => (path) => posix.dirname(path) === directory && path.endsWith(".json");

/** XEN-9 before XEN-10. */
const byName = (a, b) => a.localeCompare(b, "en", { numeric: true });

/** The fragments `head` has that `base` has not; with no `base`, every fragment `head` has. */
function addedFragments(git, base, head, directory) {
  const listed = base
    ? git(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", "--end-of-options", base, head, "--", directory])
    : git(["ls-tree", "-r", "--name-only", "-z", "--end-of-options", head, "--", directory]);
  return listed.split("\0").filter(isFragment(directory)).sort(byName);
}

const read = (git, commit, path) => parseFragment(path, git(["show", "--end-of-options", `${commit}:${path}`]));

/**
 * The release before `tag` among the version tags `sha` contains: for a release, the last release; for a prerelease,
 * the last tag of either kind. Undefined for a first release.
 */
function previousRelease(git, sha, tag) {
  // A shallow checkout can make every fragment look new.
  if (git(["rev-parse", "--is-shallow-repository"]).trim() === "true") throw new Error("Release notes need the repository's history and tags: check out with fetch-depth: 0.");
  const version = parseVersion(tag);
  if (!version) throw new Error(`${JSON.stringify(tag)} is not a version tag such as v1.2.3.`);
  return latestVersion(git(["tag", "--merged", sha]).split("\n").filter((name) => {
    const other = parseVersion(name);
    return other && compareVersions(other, version) < 0 && (version.prerelease.length > 0 || other.prerelease.length === 0);
  }));
}

/** `- summary` lines under each heading, cut to `limit` characters by whole changes, saying how many were left out. */
function plainText(groups, limit) {
  const total = groups.reduce((count, [, lines]) => count + lines.length, 0);
  for (let kept = total; ; kept--) {
    let left = kept;
    const blocks = [];
    for (const [heading, lines] of groups) {
      const shown = lines.slice(0, left);
      left -= shown.length;
      if (shown.length) blocks.push([heading, ...shown.map((line) => `- ${line}`)].join("\n"));
    }
    if (kept < total) blocks.push(`…and ${total - kept} more change${total - kept === 1 ? "" : "s"}`);
    const text = blocks.join("\n\n");
    if (text.length <= limit || kept === 0) return text;
  }
}

/**
 * Entries as a release's notes: plain text for TestFlight and Markdown for a GitHub release, both empty without
 * entries.
 * @param {{ category: string, summary: string }[]} entries
 */
function format(entries, limit = TEXT_LIMIT) {
  const groups = Object.entries(HEADINGS)
    .map(([category, heading]) => [heading, entries.filter((entry) => entry.category === category).map((entry) => entry.summary)])
    .filter(([, lines]) => lines.length);
  const markdown = groups.map(([heading, lines]) => `### ${heading}\n\n${lines.map((line) => `- ${line.replace(/[\\*_<>[\]~|#]/g, "\\$&")}`).join("\n")}\n`).join("\n");
  return { text: plainText(groups, limit), markdown };
}

/**
 * The notes of the release of `sha` as `tag`: the fragments added since the release before it.
 * @returns {{ previous: string | undefined, count: number, text: string, markdown: string }}
 */
function render(git, options) {
  return renderSince(git, options, previousRelease(git, options.sha, options.tag));
}

function renderSince(git, { tag, sha, directory, base }, previous) {
  const entriesSince = (start) => addedFragments(git, start, sha, directory).flatMap((path) => read(git, sha, path));
  const entries = entriesSince(previous);
  const notes = format(entries);
  if (base) notes.text = format(entriesSince(base)).text || "New build of " + tag + ".";
  return { previous, count: entries.length, ...notes };
}

// A replacement build leaves its version tag in place. The previous version's last
// processed build bounds the whole changelog. Only tester text uses this version's base.
async function renderTestFlight(git, options, api) {
  const { tag, sha, base } = options;
  const previous = previousRelease(git, sha, tag);
  if (!previous) return renderSince(git, options, previous);
  const build = await releaseBuild(api, { tag: previous });
  if (!build.number) return renderSince(git, options, previous);
  try {
    git(["merge-base", "--is-ancestor", previous, build.sha]);
    git(["merge-base", "--is-ancestor", build.sha, base || sha]);
    if (base) git(["merge-base", "--is-ancestor", base, sha]);
  } catch (cause) {
    throw new Error(`Recorded build ${build.sha} is outside the history from ${previous} to ${sha}.`, { cause });
  }
  return renderSince(git, options, build.sha);
}

/**
 * Throw unless the change from `base` to `head` carries its release notes: every fragment it adds or changes is
 * valid, and when it touches a path matching one of the `paths` globs it adds a fragment.
 * @returns {{ added: string[] }}
 */
function check(git, { base, head, directory, paths }) {
  const touched = git(["diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z", "--end-of-options", base, head, "--", directory]).split("\0").filter(isFragment(directory));
  for (const path of touched) read(git, head, path);
  const added = addedFragments(git, base, head, directory);
  const shipped = changedPaths(git, base, head).find((path) => paths.some((glob) => posix.matchesGlob(path, glob)));
  if (shipped && !added.length) {
    throw new Error(`${shipped} is part of what ships, and this change adds no release note. Add ${directory}/<ticket key>.json with {"entries": [{"category": "Fixed", "summary": "<what is different for the person using it>"}]}, or {"skip": "<reason>"} when nobody using it can see the change. A ticket whose fragment already exists adds another file, such as <ticket key>-2.json.`);
  }
  return { added };
}

module.exports = { parseFragment, format, render, renderTestFlight, check };
