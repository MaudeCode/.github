"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { main } = require("../lib/cli.js");

const BIN = resolve(__dirname, "../bin/maudecode-ci.js");
const HOOK = resolve(__dirname, "../hooks/pre-push");
const ZERO = "0".repeat(40);
const HEAD = "a".repeat(40);

const FIXTURE = resolve(__dirname, "fixtures");
const config = require("./fixtures/.github/ci-suites.json");

/** A repository in a temporary directory with the suites file, removed when the test ends. */
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "maudecode-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@example.com");
  git("config", "user.name", "CI");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github/ci-suites.json"), JSON.stringify(config));
  return { root, git };
}

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

test("maudecode-ci suites prints one line per suite, counting a rename under both paths, and --explain names each path's rule", (t) => {
  const { root, git } = repository(t);
  write(root, { "web/a.ts": "a\n", "cli/b.ts": "b\n" });
  git("add", ".");
  git("commit", "-qm", "base");
  git("mv", "web/a.ts", "cli/a.ts");
  git("commit", "-qm", "move");
  const ran = spawnSync(process.execPath, [BIN, "suites", "--base", "HEAD~1", "--explain"], { cwd: root, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, ["web=true", "cli=true", "docs=false", "# cli/a.ts: rules[1] (cli/**) -> cli", "# web/a.ts: rules[0] (web/**) -> web", ""].join("\n"));
});

test("ci-suites selects only the last entry of a verified stack when incremental is true", (t) => {
  const { root, git } = repository(t);
  function commit(path) {
    write(root, { [path]: path });
    git("add", ".github", path);
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD").trim();
  }
  const main = commit("base.md");
  git("update-ref", "refs/remotes/origin/main", main);
  const a = commit("web/a.ts");
  const b = commit("cli/b.ts");
  const c = commit("c.md");
  function action(head, parent, input, sha = head) {
    const event = { merge_group: { base_ref: "refs/heads/main", base_sha: parent, head_sha: head } };
    write(root, { event: JSON.stringify(event), outputs: "", summary: "" });
    execFileSync(process.execPath, [resolve(__dirname, "../actions/ci-suites")], {
      cwd: root,
      env: {
        ...process.env, GITHUB_WORKSPACE: root, GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: sha,
        GITHUB_EVENT_PATH: join(root, "event"), GITHUB_OUTPUT: join(root, "outputs"), GITHUB_STEP_SUMMARY: join(root, "summary"),
        INPUT_CONFIG: ".github/ci-suites.json", INPUT_INCREMENTAL: input,
      },
    });
    return Object.fromEntries(readFileSync(join(root, "outputs"), "utf8").trim().split("\n").map((line) => line.split("=")));
  }
  const entry = action(c, b, "true");
  assert.deepEqual(JSON.parse(entry.suites), ["docs"]);
  assert.deepEqual([entry.base, entry.landingBase, entry.entryBase, entry.web, entry.cli, entry.docs], [main, main, b, "false", "false", "true"]);
  assert.ok(readFileSync(join(root, "summary"), "utf8").includes(b.slice(0, 12)));

  for (const output of [
    action(c, b, undefined), action(c, b, "false"), action(c, a, "true"), action(c, undefined, "true"), action(c, b, "true", a),
  ]) {
    assert.deepEqual([output.base, output.landingBase, output.entryBase], [main, main, main]);
    assert.deepEqual(JSON.parse(output.suites), ["web", "cli", "docs"]);
  }
  git("checkout", "-q", a);
  assert.equal(action(c, b, "true").entryBase, main);
  assert.equal(action(a, main, "true").entryBase, main);
  git("checkout", "-q", main);
  const rebuilt = commit("c.md");
  assert.equal(action(rebuilt, b, "true").entryBase, main);
  // The landing base is reachable only through the second parent of this merge.
  const unrelated = git("commit-tree", "HEAD^{tree}", "-m", "other root").trim();
  const ambiguous = git("commit-tree", "HEAD^{tree}", "-p", unrelated, "-p", main, "-m", "side merge").trim();
  git("checkout", "-q", ambiguous);
  assert.equal(action(ambiguous, unrelated, "true").entryBase, main);
});

/** The pre-push hook's world: a git that answers the hook's questions, and a runner that records each command. */
function prePush({ stdin, paths = ["web/a.ts"], failing = [], defaultBranch = "origin/main" }) {
  const [ran, out, err] = [[], [], []];
  const git = (args) => {
    const key = args.join(" ");
    if (key === "rev-parse HEAD") return `${HEAD}\n`;
    if (key === "rev-parse --show-toplevel") return `${FIXTURE}\n`;
    if (key === "symbolic-ref --short refs/remotes/origin/HEAD" && defaultBranch) return `${defaultBranch}\n`;
    if (key === `diff --name-only --no-renames -z --end-of-options ${defaultBranch}...HEAD --`) return paths.map((path) => `${path}\0`).join("");
    throw Object.assign(new Error(`git ${key}`), { stderr: "fatal: no such ref\n" });
  };
  const exec = (command, cwd) => {
    ran.push(command);
    assert.equal(cwd, FIXTURE);
    return failing.includes(command) ? { status: 1, output: `${command}: 2 errors\n` } : { status: 0, output: "" };
  };
  let clock = 0;
  const status = main(["pre-push", "origin", "git@example.com:o/r.git"], { git, exec, stdin: () => stdin, out: (line) => out.push(line), err: (line) => err.push(line), now: () => (clock += 1500) });
  return { status, ran, out, err };
}

const branch = `refs/heads/topic ${HEAD} refs/heads/topic ${ZERO}\n`;

test("the pre-push hook skips tags and deletions", () => {
  for (const stdin of [`refs/tags/v1.0.0 ${"b".repeat(40)} refs/tags/v1.0.0 ${ZERO}\n`, `(delete) ${ZERO} refs/heads/old ${"c".repeat(40)}\n`, ""]) {
    const result = prePush({ stdin });
    assert.deepEqual([result.status, result.ran], [0, []], stdin);
  }
});

test("the pre-push hook refuses a branch that is not the commit checked out", () => {
  const result = prePush({ stdin: `refs/heads/other ${"b".repeat(40)} refs/heads/other ${ZERO}\n${branch}` });
  assert.equal(result.status, 1);
  assert.deepEqual(result.ran, []);
  assert.match(result.err.join("\n"), /refs\/heads\/other is not the commit checked out here/);
});

test("the pre-push hook runs the selected suites' commands in order, each once", () => {
  const result = prePush({ stdin: branch, paths: ["cli/x.ts", "web/a.ts", "README.md"] });
  assert.equal(result.status, 0, result.err.join("\n"));
  assert.deepEqual(result.ran, ["lint web", "typecheck", "lint cli"]);
  assert.deepEqual(result.out, ["ok lint web (1.5s)", "ok typecheck (1.5s)", "ok lint cli (1.5s)"]);
  assert.deepEqual(prePush({ stdin: branch, paths: ["README.md"] }).ran, []);
});

test("the pre-push hook stops at the first failure with its output and exits 1", () => {
  const result = prePush({ stdin: branch, failing: ["lint web"] });
  assert.equal(result.status, 1);
  assert.deepEqual(result.ran, ["lint web"]);
  assert.deepEqual(result.err, ["lint web: 2 errors", "failed: lint web (1.5s)", "Fix it and push again; never use --no-verify."]);
});

test("the pre-push hook runs every suite's commands when it cannot select", () => {
  const result = prePush({ stdin: branch, defaultBranch: null });
  assert.equal(result.status, 0, result.err.join("\n"));
  assert.deepEqual(result.ran, ["lint web", "typecheck", "lint cli"]);
  assert.match(result.out[0], /^Checking every suite: the default branch could not be found/);
});

test("hooks/pre-push runs the installed command, and fails with the install command without it", (t) => {
  const { root } = repository(t);
  const run = () => spawnSync("sh", [HOOK, "origin", "url"], { cwd: root, encoding: "utf8", input: branch });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /maudecode-ci is not installed\. Install the dev dependencies with: pnpm install/);
  write(root, { "node_modules/.bin/maudecode-ci": '#!/bin/sh\necho "$@"\ncat\nexit 3\n' });
  chmodSync(join(root, "node_modules/.bin/maudecode-ci"), 0o755);
  const installed = run();
  assert.equal(installed.status, 3);
  assert.equal(installed.stdout, `pre-push origin url\n${branch}`);
});

test("maudecode-ci pre-push strips Git local env vars for prePush commands while keeping other variables", (t) => {
  const { root, git } = repository(t);
  const { root: nested } = repository(t);
  const outFile = join(root, "env.out");
  write(root, {
    ".github/ci-suites.json": JSON.stringify({
      suites: {
        check: {
          prePush: [
            'cd "$INPUT_NESTED" && printf \'%s\\0\' "$(git rev-parse --git-dir)" "${GIT_DIR+set}" "${GIT_INDEX_FILE+set}" "${GIT_CONFIG_PARAMETERS+set}" "$PATH" "$HOME" "$INPUT_KEEP" > "$INPUT_OUT"',
          ],
        },
      },
      rules: [{ paths: ["**"], suites: ["check"] }],
    }),
  });
  git("add", ".");
  git("commit", "-qm", "init");
  const head = git("rev-parse", "HEAD").trim();
  const home = process.env.HOME ?? tmpdir();
  const ran = spawnSync(process.execPath, [BIN, "pre-push", "origin", "url"], {
    cwd: root,
    encoding: "utf8",
    input: `refs/heads/main ${head} refs/heads/main ${ZERO}\n`,
    env: {
      ...process.env,
      HOME: home,
      INPUT_KEEP: "kept",
      INPUT_NESTED: nested,
      INPUT_OUT: outFile,
      GIT_DIR: join(root, ".git"),
      GIT_INDEX_FILE: join(root, ".git", "index"),
      GIT_CONFIG_PARAMETERS: "'user.name=Hook'",
    },
  });
  assert.equal(ran.status, 0, ran.stderr);
  const [gitDir, hasGitDir, hasGitIndex, hasGitConfig, seenPath, seenHome, seenKeep] = readFileSync(outFile, "utf8").split("\0");
  assert.equal(realpathSync(resolve(nested, gitDir)), realpathSync(join(nested, ".git")));
  assert.equal(hasGitDir, "");
  assert.equal(hasGitIndex, "");
  assert.equal(hasGitConfig, "");
  assert.equal(seenPath, process.env.PATH);
  assert.equal(seenHome, home);
  assert.equal(seenKeep, "kept");
});

test("git push from a linked worktree passes when a prePush command runs git in a nested clone", (t) => {
  const base = mkdtempSync(join(tmpdir(), "maudecode-ci-wt-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cleanEnv = { ...process.env };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split(/\r?\n/)) {
    if (name) delete cleanEnv[name];
  }
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const { root: dep, git: depGit } = repository(t);
  write(dep, { "dep.txt": "nested\n" });
  depGit("add", ".");
  depGit("commit", "-qm", "dep");
  const depSha = depGit("rev-parse", "HEAD").trim();

  const remote = join(base, "remote.git");
  const mainRepo = join(base, "main");
  const worktree = join(base, "worktree");
  const checkout = join(base, "checkout");
  mkdirSync(remote);
  git(remote, "init", "--bare", "-q", "-b", "main");

  git(base, "clone", "-q", remote, mainRepo);
  git(mainRepo, "config", "user.email", "ci@example.com");
  git(mainRepo, "config", "user.name", "CI");
  git(mainRepo, "config", "commit.gpgsign", "false");
  git(mainRepo, "config", "core.hooksPath", ".githooks");
  mkdirSync(join(mainRepo, ".githooks"));
  copyFileSync(HOOK, join(mainRepo, ".githooks", "pre-push"));
  chmodSync(join(mainRepo, ".githooks", "pre-push"), 0o755);
  write(mainRepo, {
    ".github/ci-suites.json": JSON.stringify({
      suites: {
        ios: {
          prePush: ['git clone -q "$INPUT_DEP" "$INPUT_CHECKOUT" && git -C "$INPUT_CHECKOUT" checkout -q "$INPUT_DEP_SHA"'],
        },
      },
      rules: [{ paths: ["**"], suites: ["ios"] }],
    }),
  });
  git(mainRepo, "add", ".");
  git(mainRepo, "commit", "-qm", "init");
  git(mainRepo, "push", "-q", "--no-verify", "-u", "origin", "main");
  git(mainRepo, "remote", "set-head", "origin", "main");

  git(mainRepo, "worktree", "add", "-q", "-b", "topic", worktree);
  write(worktree, {
    "node_modules/.bin/maudecode-ci": `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    "app.swift": "let ok = true\n",
  });
  chmodSync(join(worktree, "node_modules/.bin/maudecode-ci"), 0o755);
  git(worktree, "add", "app.swift");
  git(worktree, "commit", "-qm", "change");

  const pushed = spawnSync("git", ["push", "-u", "origin", "topic"], {
    cwd: worktree,
    encoding: "utf8",
    env: { ...cleanEnv, INPUT_DEP: dep, INPUT_DEP_SHA: depSha, INPUT_CHECKOUT: checkout },
  });
  assert.equal(pushed.status, 0, `${pushed.stdout}\n${pushed.stderr}`);
  assert.equal(readFileSync(join(checkout, "dep.txt"), "utf8"), "nested\n");
});
