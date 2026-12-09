"use strict";
const fs = require("node:fs");
const { run } = require("../../lib/release.js");
const { appStoreConnect, input, mask, record, testFlightPublic } = require("../../lib/ios.js");

run(async () => {
  const privateKey = input("app-store-connect-private-key");
  mask(privateKey);
  const api = appStoreConnect({ keyId: input("app-store-connect-key-id"), issuerId: input("app-store-connect-issuer-id"), privateKey });
  const [version, group] = [input("version"), input("group")];
  const { buildId, buildNumber, reviewState } = await testFlightPublic(api, { bundleId: input("bundle-id"), version, commit: input("commit"), variant: input("variant"), group });
  record(process.env.GITHUB_OUTPUT, { "build-id": buildId, "review-state": reviewState });
  const line = `TestFlight build ${version} (${buildNumber}) is in the ${group} group; Beta App Review: ${reviewState}.`;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  console.log(line);
});
