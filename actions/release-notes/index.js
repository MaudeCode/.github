"use strict";
const { randomUUID } = require("node:crypto");
const { appendFileSync } = require("node:fs");
const { github, run } = require("../../lib/release.js");
const { gitIn } = require("../../lib/suites.js");
const { check, render, renderTestFlight } = require("../../lib/notes.js");

run(async () => {
  const env = process.env;
  const git = gitIn(env.GITHUB_WORKSPACE ?? process.cwd());
  const directory = env.INPUT_DIRECTORY.replace(/\/+$/, "");
  const need = (name) => {
    const value = env[`INPUT_${name.toUpperCase()}`]?.trim();
    if (!value) throw new Error(`release-notes needs ${name} with mode ${env.INPUT_MODE}.`);
    return value;
  };
  if (env.INPUT_MODE === "check") {
    const paths = env.INPUT_PATHS.split("\n").map((line) => line.trim()).filter(Boolean);
    const { added } = check(git, { base: need("base"), head: need("head"), directory, paths });
    console.log(added.length ? `Release notes: ${added.join(", ")}.` : "This change ships nothing that needs a release note.");
    return;
  }
  if (env.INPUT_MODE !== "render") throw new Error('mode is "render" or "check".');
  const options = { tag: need("tag"), sha: need("sha"), base: env.INPUT_BASE?.trim(), directory };
  const notes = env.INPUT_TESTFLIGHT === "true"
    ? await renderTestFlight(git, options, github({ token: need("token"), repository: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL }))
    : render(git, options);
  const since = notes.previous ? `since ${notes.previous}` : "in the repository";
  const delimiter = `notes-${randomUUID()}`;
  appendFileSync(env.GITHUB_OUTPUT, `previous=${notes.previous ?? ""}\ncount=${notes.count}\n${["text", "markdown"].map((name) => `${name}<<${delimiter}\n${notes[name]}\n${delimiter}\n`).join("")}`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, notes.count ? `## Release notes\n\n${notes.markdown}` : `No release notes: no fragment ${since} has an entry.\n`);
  console.log(notes.count ? `${notes.count} release note${notes.count === 1 ? "" : "s"} ${since}:\n\n${notes.text}` : `No release notes: no fragment ${since} has an entry.`);
});
