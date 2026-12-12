# Review Gate

A maintainer requests review with a standalone `@codex review` PR comment on the initial head. For public
`MaudeCode/talaria`, `xenonbrowser/browser`, `xenonbrowser/sync` and `xenonbrowser/design`, also request
`@coderabbitai review` separately if CodeRabbit hasn't started automatically. A manual-trigger prompt needs a request.
Only unedited commands from users with write, maintain or admin access count. The action never posts commands,
adds repository access or enables paid services.

The factory decides whether a verified P0/P1 needs one additional review. The number of fixes is unlimited.
Before pushing the first correction, record the SHA of a successful bot round on this PR. After verifying
each correction locally and checking for outstanding findings, the agent posts one standalone comment
with both full commit SHAs, replacing the placeholders below.

```text
Review Gate verified CURRENT_SHA after REVIEWED_SHA
```

Use the original bot round again on later corrections. A local confirmation never counts as a bot round.
The gate validates the writer, current head and event boundary, then checks the earlier Actions status,
its workflow run and PR number, and the required reviewer outcomes. It reports local verification explicitly.
Existing Codex requests still run to their normal deadline. Missing evidence stays pending. The agent
checks the status on the current head and corrects any missing or stale evidence without asking for permission.
This statement is the maintainer's attestation. The gate does not execute local tests or replace required CI.

A separate GitHub rule requires resolution of review conversations. Humans and agents still assess findings,
including top-level comments. The action neither judges fixes nor resolves threads.

## How it works

The [workflow](workflow.yml.template) runs trusted code from the default branch without checking out PR contents.
The pull request event records its number and SHA in the run name. The gate uses the latest matching run's creation
time as the boundary for commands. Keep the workflow filename, run name and triggers together. A maintainer's
command wakes the gate through `issue_comment`. A read-only job validates the command and writer before
it can join the PR queue. Head events skip that job. The action reads the current PR from GitHub, checks evidence
again while waiting, and posts the `Review Gate` commit status to the PR head. The workflow job runs on the
base branch, so its own success cannot stand in for the head status.

- A submitted review on the head or a fresh Codex thumbs-up on the PR body after the request counts.
  A new Codex receipt also counts when its commit matches and the bot's updated summary confirms the
  completed code review on the full head SHA. The separate security review has its own status.
  CodeRabbit can also report explicit completion through its [check or commit status](https://docs.coderabbit.ai/pr-reviews/status-check).
- An explicit rate limit excuses only that reviewer. If both are limited, the review wait ends immediately.
  An edited CodeRabbit OSS limit notice must name the exact head and follow any manual request.
  A generic green, skipped or neutral check does not establish completion.
- The earliest eligible Codex request sets one deadline for both bots. After ten minutes, requested reviews
  still pending are recorded as timed out. Repeating a request or rerunning a job cannot extend the deadline.
  A timeout or rate limit never means approval.
- An API error cannot excuse a review. Inspect the run and rerun it after recovery. For PRs predating installation,
  reopen or push to create an event boundary before posting commands. A new head needs its own evidence.

## Rollout

1. Merge and test the shared action first. Render the workflow at the shared commit that reached main.
   From this repository, with the adopter checkout in `TARGET` and the full shared commit in `SHA`, run

   ```sh
   git merge-base --is-ancestor "$SHA" origin/main &&
     test "$(git rev-parse "$SHA^{commit}")" = "$SHA" &&
     git show "$SHA:actions/review-gate/workflow.yml.template" |
       sed "s/REVIEW_GATE_SHA/$SHA/" > "$TARGET/.github/workflows/review-gate.yml"
   ```

2. Lint the caller with `actionlint`, run its repository checks and merge it. Check the repository's Actions
   event policies. Where GitHub requires permission for `pull_request_target`, scope that permission to
   `.github/workflows/review-gate.yml` and leave other workflow policies intact. Validate on a fresh PR before
   enabling protection. Confirm a missing request is pending, a real round records both outcomes and a new
   push blocks again. Run [verify.sh](verify.sh) with the repository, a successful trial PR number and the
   shared SHA. It reads GitHub and compares the deployed workflow to the pinned source.
3. Only after owner approval and successful verification, add [ruleset.json](ruleset.json) as a **separate**
   default-branch ruleset with no bypass actors. Review existing rules first. Leave CI, release-freeze and
   existing signature policies intact. Require the `Review Gate` status from GitHub Actions. Confirm in a
   second PR that a missing request and an unresolved conversation each independently block merging.
   GitHub Actions identifies the publisher, not an individual workflow. Limit statuses write access to trusted
   workflows. Never check out a PR branch in a privileged workflow.
4. For rollback disable only this ruleset first, then remove or revert the caller. Removing the workflow first
   leaves new commits blocked waiting for a required status.
