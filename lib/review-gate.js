"use strict";
const timers = require("node:timers/promises");

const CODEX = 199175422;
const RABBIT = 136622811;
const RABBIT_APP = 347564;
const OSS = new Set(["maudecode/talaria", "xenonbrowser/browser", "xenonbrowser/sync", "xenonbrowser/design"]);
const WINDOW = 10 * 60_000;

async function read(api, path) {
  for (const backoff of [1000, 3000, 0]) {
    const page = await api("GET", path);
    if (page.status === 200) return page;
    if (!backoff || (page.status < 500 && page.status !== 429)) {
      throw new Error(`Cannot read review evidence (HTTP ${page.status}).`);
    }
    await timers.setTimeout(backoff);
  }
}

async function* pages(api, path, field) {
  while (path) {
    const { data, next } = await read(api, path);
    yield* field ? data[field] : data;
    path = next;
  }
}

// A commit date is chosen by the committer. Use the trusted workflow event for this PR and SHA.
// Read the same boundary on comment wakes and reruns, including after a force push.
async function boundary(api, number, sha) {
  const runs = pages(api, "/actions/workflows/review-gate.yml/runs?event=pull_request_target&per_page=100", "workflow_runs");
  for await (const run of runs) {
    if (run.display_title === `Review Gate #${number} at ${sha}`) return Date.parse(run.created_at);
  }
  throw new Error("No Review Gate run for this PR head. Reopen the PR or push a new head.");
}

function fromBot(item, id) {
  return item.user?.type === "Bot" && item.user.id === id;
}

function limited(comment, id) {
  if (!fromBot(comment, id)) return false;
  const body = (comment.body ?? "").trim();
  return id === CODEX
    ? /^You have reached your Codex usage limits for code reviews\./i.test(body)
    : /^(?:#+\s*|\*\*)?(?:Review rate limited|Rate limit exceeded)(?:\b|\*)/i.test(body);
}

// The OSS quota message replaces an earlier walkthrough. Its creation date can predate the push.
function ossLimit(comment, sha, request) {
  if (!fromBot(comment, RABBIT) || (request && !(comment.updated_at > request.created_at))) return false;
  const body = comment.body ?? "";
  return body.startsWith("<!-- coderabbit-ai-generated:v1 -->") &&
    body.includes("<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->") &&
    /^> ## Review limit reached\s*$/m.test(body) &&
    /^> You've used all free OSS reviews for now\./m.test(body) &&
    /^> Reviewing files that changed from the base of the PR and between [0-9a-f]{40} and ([0-9a-f]{40})\./m.exec(body)?.[1] === sha;
}

function reviewOutcome(reviews, comments, id, request, sha) {
  const submitted = reviews.filter(r => fromBot(r, id) &&
    ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"].includes(r.state));
  if (submitted.some(r => !limited(r, id))) return "completed";
  const refusal = submitted[0] ?? comments.find(c => (after(c, request) && limited(c, id)) ||
    (id === RABBIT && ossLimit(c, sha, request)));
  if (refusal) {
    console.log(`Review rate limit: ${refusal.html_url}`);
    return "rate-limited";
  }
}

// Only an unedited, standalone command from a maintainer can start the timeout.
async function maintainer(api, login, permissions) {
  if (!permissions.has(login)) {
    const { data } = await read(api, `/collaborators/${encodeURIComponent(login)}/permission`);
    permissions.set(login, ["admin", "write", "maintain"].includes(data.permission));
  }
  return permissions.get(login);
}

async function requests(api, comments, permissions, head) {
  const result = {};
  for (const comment of comments) {
    const body = (comment.body ?? "").trim();
    const match = /^@(codex|coderabbitai) review$/i.exec(body) ??
      /^Review Gate (verified) ([0-9a-f]{40}) after ([0-9a-f]{40})$/.exec(body);
    if (!match || comment.user?.type !== "User" || comment.updated_at !== comment.created_at) continue;
    const key = match[1].toLowerCase();
    if (key === "verified") {
      if (head && head !== match[2]) continue;
      if (await maintainer(api, comment.user.login, permissions)) {
        result.verified = { head: match[2], prior: match[3], at: Date.parse(comment.created_at) };
      }
      continue;
    }
    if (result[key]) continue;
    if (await maintainer(api, comment.user.login, permissions)) result[key] = comment;
  }
  return result;
}

async function authorizeRequest(api, comment, permissions = new Map()) {
  return Object.keys(await requests(api, [comment], permissions)).length > 0;
}

function after(item, request) {
  return request && (item.created_at > request.created_at ||
    (item.created_at === request.created_at && item.id > request.id));
}

// Codex edits a PR-wide summary and posts a separate receipt with an abbreviated commit.
// Require both to avoid crediting an old summary or a matching short SHA on its own.
function codexReceipt(comments, sha, request) {
  const bot = comments.filter(c => fromBot(c, CODEX));
  const receipt = bot.some(c => after(c, request) &&
    c.body?.startsWith("<!-- codex-review-receipt:v1 -->") &&
    c.body.split(/\r?\n/).includes("**Reviewed commit:** `" + sha.slice(0, 10) + "`"));
  if (!receipt) return false;
  return bot.some(c => {
    if (!(c.updated_at >= request.created_at)) return false;
    const state = /^<!-- codex-pull-request-review-summary -->\r?\n<!-- codex-review-state:v1 (.+) -->/.exec(c.body);
    if (!state) return false;
    try {
      const review = JSON.parse(state[1])?.code_review;
      return review?.commit_sha === sha && review.status === "completed";
    } catch {
      return false;
    }
  });
}

async function rabbitOutcome(api, sha, since, request) {
  const runs = pages(api, `/commits/${sha}/check-runs?check_name=CodeRabbit&filter=latest&per_page=100`, "check_runs");
  let pending = Boolean(request);
  for await (const check of runs) {
    if (check.app?.id !== RABBIT_APP || check.name !== "CodeRabbit" || check.head_sha !== sha) continue;
    if (check.completed_at && Date.parse(check.completed_at) < since) continue;
    if (check.status !== "completed") {
      const started = Date.parse(check.started_at);
      if (started < since) continue;
      if (Number.isFinite(started)) since = started;
      pending = true;
      break;
    }
    const { title, summary } = check.output ?? {};
    if (check.conclusion === "success" && title === "Finished" && /Review completed|Review approved/i.test(summary ?? "")) return "completed";
    if (title === "Review rate limited") return "rate-limited";
    return request ? "pending" : "request missing";
  }
  // CodeRabbit also falls back to a commit status when it cannot finish an existing check.
  for await (const status of pages(api, `/commits/${sha}/statuses?per_page=100`)) {
    if (status.context !== "CodeRabbit" || status.creator?.id !== RABBIT || Date.parse(status.created_at) < since) continue;
    if (status.state === "success" && /^Review (completed|approved)\b/i.test(status.description)) return "completed";
    if (status.description === "Review rate limited") return "rate-limited";
    if (status.state === "pending" && /^Review (queued|in progress)/i.test(status.description)) return "pending";
    break;
  }
  return pending ? "pending" : "request missing";
}

// A correction names the original bot round. A local verification cannot bootstrap another one.
// Bind the GitHub Actions status to this repository, workflow and PR even when PRs share a commit.
async function verifiedCorrection(api, { number, sha, rabbit, targetUrl }, proof) {
  if (proof?.head !== sha || proof.prior === sha) return false;
  const prefix = targetUrl.slice(0, targetUrl.lastIndexOf("/") + 1);
  for await (const status of pages(api, `/commits/${proof.prior}/statuses?per_page=100`)) {
    if (status.context !== "Review Gate" || status.creator?.login !== "github-actions[bot]" ||
        status.creator.type !== "Bot" || !status.target_url?.startsWith(prefix)) continue;
    const id = status.target_url.slice(prefix.length);
    if (!/^\d+$/.test(id)) continue;
    const { data: run } = await read(api, `/actions/runs/${id}`);
    if (run.path !== ".github/workflows/review-gate.yml") continue;
    const title = `Review Gate #${number} at `;
    if (!(run.event === "issue_comment" && run.display_title === title + "request") &&
        !(run.event === "pull_request_target" && run.display_title === title + proof.prior)) continue;
    const terminal = /^Codex: (completed|rate-limited|timed out)(?:, CodeRabbit: (completed|rate-limited|timed out))?$/.exec(status.description);
    return status.state === "success" && Date.parse(status.created_at) <= proof.at &&
      Boolean(terminal && (!rabbit || terminal[2]));
  }
  return false;
}

async function evidence(api, round) {
  const { number, sha, since, rabbit, permissions } = round;
  const comments = [];
  for await (const c of pages(api, `/issues/${number}/comments?per_page=100`)) {
    if (Date.parse(c.created_at) >= since ||
      ((fromBot(c, CODEX) || fromBot(c, RABBIT)) && Date.parse(c.updated_at) >= since)) comments.push(c);
  }
  const { codex, coderabbitai, verified } = await requests(api, comments, permissions, sha);
  if (!codex && await verifiedCorrection(api, round, verified)) {
    return { Correction: `verified locally after ${verified.prior.slice(0, 12)}` };
  }
  if (!codex) return { Codex: "request missing" };

  const reviews = [];
  for await (const r of pages(api, `/pulls/${number}/reviews?per_page=100`)) {
    if (r.commit_id === sha && Date.parse(r.submitted_at) >= since) reviews.push(r);
  }
  const result = { Codex: reviewOutcome(reviews, comments, CODEX, codex) ?? "pending" };
  if (result.Codex === "pending" && codexReceipt(comments, sha, codex)) result.Codex = "completed";
  if (result.Codex === "pending") {
    for await (const r of pages(api, `/issues/${number}/reactions?per_page=100`)) {
      if (fromBot(r, CODEX) && r.content === "+1" && r.created_at > codex.created_at) result.Codex = "completed";
    }
  }
  if (rabbit) result.CodeRabbit = reviewOutcome(reviews, comments, RABBIT, coderabbitai, sha)
    ?? await rabbitOutcome(api, sha, since, coderabbitai);
  if (result.CodeRabbit === "request missing" && await verifiedCorrection(api, round, verified)) {
    result.CodeRabbit = "verified locally";
  }
  return { ...result, deadline: Date.parse(codex.created_at) + WINDOW };
}

/** Publish only to the PR head. A pull_request_target job itself runs on the base SHA. */
async function reviewGate(api, event, targetUrl) {
  const number = event.pull_request?.number ?? (event.issue?.pull_request && event.issue.number);
  if (!Number.isSafeInteger(number)) throw new Error("A pull request is required.");
  const permissions = new Map();
  if (event.comment && !await authorizeRequest(api, event.comment, permissions)) return;
  const current = async () => (await read(api, `/pulls/${number}`)).data;
  const pull = await current();
  if (pull.state !== "open" || pull.draft) return;
  const sha = pull.head.sha;
  if (event.pull_request && event.pull_request.head.sha !== sha) return;
  const { full_name, visibility } = pull.base.repo;
  const eligible = OSS.has(full_name.toLowerCase());
  if (eligible && !["public", "private", "internal"].includes(visibility)) throw new Error("Cannot verify repository visibility.");
  const publish = async (state, description) => {
    const posted = await api("POST", `/statuses/${sha}`, { context: "Review Gate", state, description, target_url: targetUrl });
    if (posted.status !== 201) throw new Error(`Cannot publish Review Gate (HTTP ${posted.status}).`);
    console.log(`${sha} ${state} ${description}`);
  };

  await publish("pending", "Verifying review requests and results");
  const since = await boundary(api, number, sha);
  if (!Number.isFinite(since)) throw new Error("Invalid head event timestamp.");
  const round = { number, sha, since, targetUrl, rabbit: eligible && visibility === "public", permissions };
  for (;;) {
    const { deadline, ...results } = await evidence(api, round);
    const remaining = deadline === undefined ? 0 : deadline - Date.now();
    if (remaining <= 0) {
      for (const bot in results) if (results[bot] === "pending") results[bot] = "timed out";
    }
    const latest = await current();
    if (latest.state !== "open" || latest.draft || latest.head.sha !== sha) return;
    if (latest.base.repo.visibility !== visibility) throw new Error("Repository visibility changed. Re-run Review Gate.");
    const summary = Object.entries(results).map(([bot, outcome]) => `${bot}: ${outcome}`).join(", ");
    const states = Object.values(results);
    if (!states.includes("pending") && !states.includes("request missing")) return publish("success", summary);
    // No timeout waiver for absent requests. A later command wakes the gate again.
    if (remaining <= 0) return publish("pending", summary);
    if (!Number.isFinite(remaining)) throw new Error("Invalid review request timestamp.");
    console.log(summary);
    await timers.setTimeout(Math.min(30_000, remaining));
  }
}

module.exports = { reviewGate, authorizeRequest };
