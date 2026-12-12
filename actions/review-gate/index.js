"use strict";
const { readFileSync } = require("node:fs");
const { github, run } = require("../../lib/release.js");
const { reviewGate } = require("../../lib/review-gate.js");

run(async () => {
  const env = process.env;
  const api = github({ token: env.INPUT_TOKEN, repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL });
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  await reviewGate(api, event, url);
});
