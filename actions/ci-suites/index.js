"use strict";
const { appendFileSync, readFileSync } = require("node:fs");
const { relative, resolve, sep } = require("node:path");
const { github, run } = require("../../lib/release.js");
const router = require("../../lib/suites.js");

// A pinned checkout can also be imported by a repository's own Changes script.
module.exports = router;

if (require.main === module) run(async () => {
  const { gitIn, readConfig, route, summary } = router;
  const env = process.env;
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  const file = resolve(workspace, env.INPUT_CONFIG);
  const config = readConfig(file);
  const incremental = env.INPUT_INCREMENTAL === "true";
  const api = github({ token: env.INPUT_TOKEN, repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL });
  const routed = await route(config, { git: gitIn(workspace), api }, {
    eventName: env.GITHUB_EVENT_NAME,
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
    ref: env.GITHUB_REF,
    sha: env.GITHUB_SHA,
    runNumber: Number(env.GITHUB_RUN_NUMBER),
    workflowRef: env.GITHUB_WORKFLOW_REF,
    configPath: relative(workspace, file).split(sep).join("/"),
    incremental,
  });
  const { selected } = routed.result;
  const names = Object.keys(config.suites);
  const flags = names.map((name) => `${name}=${selected.includes(name)}\n`).join("");
  let outputs = `${flags}suites=${JSON.stringify(selected)}\nbase=${routed.base}\n`;
  for (const name of ["landingBase", "entryBase"]) {
    // Existing suites keep their boolean outputs until the workflow opts in.
    const suite = names.find((key) => key.toLowerCase() === name.toLowerCase());
    if (!suite) outputs += `${name}=${routed[name]}\n`;
    else if (incremental) throw new Error(`Rename suite ${suite} before enabling incremental routing: it conflicts with output ${name}.`);
  }
  appendFileSync(env.GITHUB_OUTPUT, outputs);
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary(config, routed));
  console.log(routed.result.why ? `Every suite runs: ${routed.result.why}.` : `Compared with ${routed.entryBase}.`);
  console.log(`Selected: ${selected.join(", ") || "none"}.`);
});
