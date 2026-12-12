"use strict";
const { github, releaseBuild, run } = require("../../lib/release.js");
const { input, record } = require("../../lib/ios.js");

run(async () => {
  const api = github({ token: input("token"), repository: process.env.GITHUB_REPOSITORY, apiUrl: process.env.GITHUB_API_URL });
  const { sha, number } = await releaseBuild(api, {
    tag: input("tag"), sha: input("sha"), previous: input("previous"), number: input("number"), notes: input("notes"),
  });
  record(process.env.GITHUB_OUTPUT, { sha, number: number ?? "" });
  console.log(`TestFlight ${input("tag")} (${number || "original build"}) at ${sha}.`);
});
