"use strict";
const { appendFileSync, readFileSync } = require("node:fs");
const { github, run } = require("../../lib/release.js");
const { reviewGate, authorizeRequest } = require("../../lib/review-gate.js");

run(async () => {
  const env = process.env;
  const api = github({ token: env.INPUT_TOKEN, repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL });
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  if (env.INPUT_MODE === "authorize") {
    const authorized = await authorizeRequest(api, event.comment);
    appendFileSync(env.GITHUB_OUTPUT, `authorized=${authorized}\n`);
    return;
  }
  const url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  await reviewGate(api, event, url);
});
