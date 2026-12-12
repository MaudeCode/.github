"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const timers = require("node:timers/promises");
const { reviewGate, authorizeRequest } = require("../lib/review-gate.js");

const sha = "a".repeat(40);
const old = "b".repeat(40);
const start = Date.UTC(2026, 0, 1);
const at = seconds => new Date(start + seconds * 1000).toISOString();
const codex = { type: "Bot", id: 199175422 };
const rabbit = { type: "Bot", id: 136622811 };
const owner = { type: "User", login: "maintainer" };
const command = (bot, time = 1) => ({ user: owner, body: `@${bot} review`, created_at: at(time), updated_at: at(time) });
const limit = { user: codex, html_url: "https://github.com/example/repo/pull/8#issuecomment-1", created_at: at(2), body: "You have reached your Codex usage limits for code reviews." };
const check = { name: "CodeRabbit", app: { id: 347564 }, head_sha: sha, started_at: at(1), status: "completed",
  conclusion: "success", output: { title: "Finished", summary: "Result: Success - Review completed" } };
const reviewed = user => ({ user, commit_id: sha, submitted_at: at(4), state: "COMMENTED" });

function fixture(t, seconds = 10) {
  t.mock.timers.enable({ apis: ["Date"], now: start + seconds * 1000 });
  const repo = { full_name: "MaudeCode/talaria", visibility: "public" };
  const pull = { number: 8, state: "open", base: { repo }, head: { sha } };
  const event = { pull_request: pull };
  const posted = [];
  const rows = {
    "/pulls/8": pull,
    "/actions/workflows/review-gate.yml/runs": { workflow_runs: [{ display_title: `Review Gate #8 at ${sha}`, created_at: at(0) }] },
    "/issues/8/comments": [command("codex")],
    "/collaborators/maintainer/permission": { permission: "write" },
    "/pulls/8/reviews": [],
    "/issues/8/reactions": [],
    [`/commits/${sha}/check-runs`]: { check_runs: [] },
    [`/commits/${sha}/statuses`]: [],
  };
  async function api(method, path, body) {
    if (method === "POST") {
      assert.equal(path, `/statuses/${sha}`);
      assert.equal(body.context, "Review Gate");
      posted.push(body);
      return { status: 201 };
    }
    const key = path.split("?")[0];
    assert.ok(Object.hasOwn(rows, key), key);
    return { status: 200, data: rows[key] };
  }
  const run = async (input = event, client = api) => {
    await reviewGate(client, input, "https://github.com/example/repo/actions/runs/1");
    return posted.at(-1);
  };
  return { repo, rows, posted, api, run, comments: rows["/issues/8/comments"], reviews: rows["/pulls/8/reviews"],
    checks: rows[`/commits/${sha}/check-runs`].check_runs, reactions: rows["/issues/8/reactions"] };
}

test("corrections block until a fresh maintainer command, even after the timeout window", async t => {
  const f = fixture(t, 1000);
  f.rows["/collaborators/guest/permission"] = { permission: "read" };
  f.comments.splice(0, 1, command("codex", -10), { ...command("codex"), updated_at: at(5) },
    { ...command("codex"), user: { ...owner, login: "guest" } });
  f.reviews.push(reviewed(codex), reviewed(rabbit));
  assert.equal((await f.run()).state, "pending");
  f.comments.push(command("codex", 999));
  assert.equal((await f.run({ issue: { number: 8, pull_request: {} }, comment: f.comments.at(-1) })).state, "success");
});

test("only a standalone maintainer request can enter the PR queue", async t => {
  const f = fixture(t);
  f.rows["/collaborators/guest/permission"] = { permission: "read" };
  const comment = { ...command("codex"), body: "\n@codex review  " };
  const authorized = patch => authorizeRequest(f.api, { ...comment, ...patch });
  assert.equal(await authorized({}), true);
  assert.equal(await authorized({ body: "  @CodeRabbitAI review\n" }), true);
  assert.equal(await authorized({ body: "I saw @codex review" }), false);
  assert.equal(await authorized({ updated_at: at(5) }), false);
  assert.equal(await authorized({ user: { ...owner, login: "guest" } }), false);
  assert.deepEqual(f.posted, []);
});

test("an edited OSS quota notice must identify the current head and follow the Rabbit request", async t => {
  const f = fixture(t, 650);
  f.comments.push(command("coderabbitai", 3));
  f.checks.push({ ...check, conclusion: "skipped", output: { title: "Review skipped" } });
  const notice = (head, updated_at, user = rabbit) => ({ user, created_at: at(-1), updated_at,
    body: "<!-- coderabbit-ai-generated:v1 -->\n<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n" +
      "> [!WARNING]\n> ## Review limit reached\n> You've used all free OSS reviews for now.\n" +
      `> Reviewing files that changed from the base of the PR and between ${old} and ${head}.` });
  f.comments.push(notice(old, at(5)), notice(sha, at(2)), notice(sha, at(5), owner));
  assert.equal((await f.run()).description, "Codex: timed out, CodeRabbit: timed out");
  f.comments.push(notice(sha, at(5)));
  assert.equal((await f.run()).description, "Codex: timed out, CodeRabbit: rate-limited");
});

test("both explicit rate limits end the round immediately without approval", async t => {
  const f = fixture(t);
  f.comments.push(limit);
  f.checks.push({ ...check, conclusion: "neutral", output: { title: "Review rate limited" } });
  const result = await f.run();
  assert.equal(result.state, "success");
  assert.equal(result.description, "Codex: rate-limited, CodeRabbit: rate-limited");
});

test("a final CodeRabbit status supersedes its stalled check only for the same round", async t => {
  const f = fixture(t);
  f.reviews.push(reviewed(codex));
  f.checks.push({ ...check, status: "in_progress", started_at: at(5) });
  const statuses = f.rows[`/commits/${sha}/statuses`];
  const refusal = { creator: rabbit, context: "CodeRabbit", state: "success", description: "Review rate limited" };
  statuses.push({ ...refusal, created_at: at(3) });
  const wait = t.mock.method(timers, "setTimeout", async ms => {
    t.mock.timers.tick(ms);
    statuses.unshift({ ...refusal, created_at: at(12) });
  });
  const result = await f.run();
  assert.equal(result.description, "Codex: completed, CodeRabbit: rate-limited");
  assert.equal(wait.mock.callCount(), 1);
});

test("a limited reviewer cannot excuse the other reviewer or reset the shared deadline", async t => {
  const f = fixture(t, 600);
  f.comments.push(limit, command("coderabbitai", 595), command("codex", 599));
  const wait = t.mock.method(timers, "setTimeout", async ms => {
    assert.equal(ms, 1000);
    t.mock.timers.tick(ms);
  });
  const result = await f.run();
  assert.equal(wait.mock.callCount(), 1);
  assert.equal(result.description, "Codex: rate-limited, CodeRabbit: timed out");
  assert.equal(result.state, "success");
});

test("missing Rabbit request cannot time out on a skipped, unrelated or stale green check", async t => {
  const f = fixture(t, 650);
  f.reactions.push({ user: codex, content: "+1", created_at: at(9) });
  f.checks.push({ ...check, app: { id: 1 } }, { ...check, head_sha: old },
    { ...check, conclusion: "skipped", output: { title: "Review skipped" } });
  assert.equal((await f.run()).state, "pending");
  f.checks.unshift(check);
  const result = await f.run();
  assert.equal(result.description, "Codex: completed, CodeRabbit: completed");
  assert.equal(result.state, "success");
});

test("a fresh Codex receipt needs the bot's completed code review for the full head", async t => {
  const f = fixture(t, 620);
  f.reviews.push(reviewed(rabbit));
  const summary = (commit_sha, status) => ({
    user: codex, created_at: at(-100), updated_at: at(4),
    body: "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
      JSON.stringify({ code_review: { commit_sha, status }, security_review: { status: "running" } }) + " -->",
  });
  const receipt = { user: codex, created_at: at(3),
    body: "<!-- codex-review-receipt:v1 -->\n\nCodex Review: No issues.\n\n**Reviewed commit:** `aaaaaaaaaa`" };
  f.comments.push(summary(sha, "completed"), { ...receipt, user: owner }, { ...receipt, created_at: at(0) });
  assert.equal((await f.run()).description, "Codex: timed out, CodeRabbit: completed");
  f.comments.push(receipt);
  f.comments[1] = summary("a".repeat(10) + "b".repeat(30), "completed");
  assert.match((await f.run()).description, /Codex: timed out/);
  f.comments[1] = summary(sha, "running");
  assert.match((await f.run()).description, /Codex: timed out/);
  f.comments[1] = summary(sha, "completed");
  assert.equal((await f.run()).description, "Codex: completed, CodeRabbit: completed");
});

test("ignore stale reviews, pre-request reactions and false quota signals", async t => {
  const f = fixture(t, 602);
  f.comments.push({ ...limit, user: owner }, { ...limit, created_at: at(0) }, { ...limit, body: "> " + limit.body });
  f.reviews.push({ ...reviewed(codex), commit_id: old });
  f.reactions.push({ user: codex, content: "+1", created_at: at(0) });
  f.rows[`/commits/${sha}/statuses`].push({ creator: rabbit, context: "CodeRabbit", created_at: at(5),
    state: "success", description: "Review completed" });
  assert.equal((await f.run()).description, "Codex: timed out, CodeRabbit: completed");
});

test("require Rabbit only on the selected public repositories", async t => {
  const f = fixture(t, 700);
  f.reviews.push(reviewed(codex));
  for (const [full_name, visibility, state] of [
    ["xenonbrowser/browser", "public", "pending"], ["xenonbrowser/sync", "public", "pending"],
    ["XenonBrowser/design", "public", "pending"], ["xenonbrowser/design", "private", "success"],
    ["xenonbrowser/browser", "internal", "success"], ["xenonbrowser/other", "public", "success"],
    ["kiliantyler/xenon-sync", "public", "success"], ["kiliantyler/xenon-browser", "public", "success"],
    ["MaudeCode/talaria", "private", "success"], ["MaudeCode/talaria-relay", "private", "success"],
    ["another/talaria", "public", "success"],
  ]) {
    Object.assign(f.repo, { full_name, visibility });
    assert.equal((await f.run()).state, state, full_name);
  }
});

test("a later page can supply a request, but a push during evaluation prevents publication", async t => {
  const f = fixture(t);
  f.reviews.push(reviewed(codex), reviewed(rabbit));
  let reads = 0;
  const api = async (method, path, body) => {
    if (path.startsWith("/issues/8/comments?")) return { status: 200, data: [], next: "/page2" };
    if (path === "/page2") return { status: 200, data: f.comments };
    if (path === "/pulls/8" && ++reads === 2) return { status: 200, data: { state: "open", head: { sha: old } } };
    return f.api(method, path, body);
  };
  await f.run(undefined, api);
  assert.deepEqual(f.posted.map(s => s.state), ["pending"]);
  assert.equal((await f.run(undefined, api)).state, "success");
});

test("an API rate limit blocks even after the deadline", async t => {
  const f = fixture(t, 720);
  const wait = t.mock.method(timers, "setTimeout", async () => {});
  await assert.rejects(f.run(undefined, (method, path, body) =>
    path.includes("/reviews") ? { status: 429 } : f.api(method, path, body)), /HTTP 429/);
  assert.equal(wait.mock.callCount(), 2);
  assert.deepEqual(f.posted.map(s => s.state), ["pending"]);
});

test("a maintainer's manual Rabbit trigger starts review without treating the skipped check as completion", async t => {
  const f = fixture(t);
  f.reviews.push(reviewed(codex));
  f.comments.push(command("coderabbitai", 2));
  f.checks.push({ ...check, conclusion: "skipped", output: { title: "Review skipped" } });
  const wait = t.mock.method(timers, "setTimeout", async ms => {
    t.mock.timers.tick(ms);
    f.reviews.push({ ...reviewed(rabbit), submitted_at: at(30) });
  });
  const result = await f.run();
  assert.equal(wait.mock.callCount(), 1);
  assert.equal(result.description, "Codex: completed, CodeRabbit: completed");
});

test("a successful prior round cannot satisfy a reopened pull request", async t => {
  const f = fixture(t, 620);
  f.rows["/actions/workflows/review-gate.yml/runs"].workflow_runs.unshift({
    display_title: `Review Gate #8 at ${sha}`, created_at: at(600),
  });
  f.reviews.push(reviewed(codex), reviewed(rabbit));
  f.comments.push(command("codex", 610));
  f.checks.push({ ...check, completed_at: at(10) });
  t.mock.method(timers, "setTimeout", async () => {
    f.comments.push({ ...limit, created_at: at(622) });
    f.checks.unshift({ ...check, started_at: at(615), completed_at: at(630) });
    t.mock.timers.tick(30_000);
  });
  assert.equal((await f.run()).description, "Codex: rate-limited, CodeRabbit: completed");
});

function correction(t) {
  const f = fixture(t);
  const comment = { ...command("codex"), body: `Review Gate verified ${sha} after ${old}` };
  f.comments.splice(0, 1, comment);
  const status = { context: "Review Gate", creator: { login: "github-actions[bot]", type: "Bot" },
    description: "Codex: completed, CodeRabbit: timed out", state: "success",
    target_url: "https://github.com/example/repo/actions/runs/72", created_at: at(-12) };
  const run = { path: ".github/workflows/review-gate.yml", event: "issue_comment", display_title: "Review Gate #8 at request" };
  f.rows[`/commits/${old}/statuses`] = [status];
  f.rows["/actions/runs/72"] = run;
  return { ...f, comment, status, source: run };
}

test("a maintainer can verify a correction after a terminal round on this PR without requesting more bots", async t => {
  const f = correction(t);
  const result = await f.run({ issue: { number: 8, pull_request: {} }, comment: f.comment });
  assert.equal(result?.state, "success");
  assert.match(result.description, /verified locally/i);
  assert.equal((await f.run()).state, "success");
  f.comments.push(command("codex", 2), command("coderabbitai", 3));
  f.reviews.push(reviewed(codex), reviewed(rabbit));
  assert.equal((await f.run()).description, "Codex: completed, CodeRabbit: completed");
});

test("local verification covers a missing Rabbit request while respecting the current Codex deadline", async t => {
  const f = correction(t);
  f.comments.push(command("codex", 2));
  t.mock.method(timers, "setTimeout", async ms => t.mock.timers.tick(ms));
  const result = await f.run();
  assert.equal(result.state, "success");
  assert.equal(result.description, "Codex: timed out, CodeRabbit: verified locally");
});

test("a correction requires a fresh standalone writer confirmation for this exact head", async t => {
  const f = correction(t);
  f.rows["/collaborators/guest/permission"] = { permission: "read" };
  for (const patch of [
    { user: { type: "User", login: "guest" } }, { updated_at: at(3) }, { created_at: at(-1), updated_at: at(-1) },
    { body: f.comment.body.replace(sha, old) }, { body: "> " + f.comment.body },
  ]) {
    f.comments[0] = { ...f.comment, ...patch };
    assert.equal((await f.run()).state, "pending");
  }
});

test("another PR, a copied status or a local verification cannot stand in for the original round", async t => {
  const f = correction(t);
  for (const patch of [
    { display_title: "Review Gate #18 at request" }, { path: ".github/workflows/other.yml" },
    { event: "pull_request_target", display_title: `Review Gate #8 at ${sha}` },
  ]) {
    f.rows["/actions/runs/72"] = { ...f.source, ...patch };
    assert.equal((await f.run()).state, "pending");
  }
  f.rows["/actions/runs/72"] = f.source;
  for (const patch of [
    { creator: owner }, { state: "pending" }, { target_url: "https://github.com/another/repo/actions/runs/72" },
    { description: "Verified locally" }, { description: "Codex: completed" }, { created_at: at(2) },
  ]) {
    f.rows[`/commits/${old}/statuses`] = [{ ...f.status, ...patch }];
    assert.equal((await f.run()).state, "pending");
  }
});
