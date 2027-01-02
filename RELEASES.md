# Releases: tag last

Part of the setup formula every MaudeCode repository follows: [REPOSITORIES.md](REPOSITORIES.md).

A version tag means the release shipped. A release is started by dispatching the repository's release workflow on its
default branch; the workflow publishes, and its last job creates the `vX.Y.Z` tag. A release that fails leaves no tag,
so the same version is released again once the cause is fixed.

Every MaudeCode repository that publishes versions releases this way. A new repository adopts it from the start:
copy the workflow below, name its CI's gate job in `checks` ([CI.md](CI.md) sets up that CI), and release its first
version through it.

## The contract

`.github/workflows/release.yml`:

1. **Starts by dispatch only.** `on: workflow_dispatch` with two string inputs, and no `push: tags` trigger:
   - `tag` (required): the version, `vX.Y.Z` with an optional prerelease such as `v1.2.0-rc.1`.
   - `sha` (optional): the full SHA of the commit to release: any commit on the default branch after the last
     release. Left empty, the release is of the default branch's head when the run started. The run stays on that
     commit whatever is merged afterwards. Jobs read the commit from preflight's `sha` output, never from the input
     or `github.sha`, which is the branch's head.
2. **Names its run after the version:** `run-name: Release ${{ inputs.tag }}`. Tools find a version's run by this title.
3. **Checks before anything else.** Its first job runs `release-preflight`, and every other job needs it. It refuses a
   run that is not a dispatch on the default branch, a malformed or existing tag, a version that does not come after
   every existing `vX.Y.Z` tag, and a `sha` that is not on the default branch after the last release. It also refuses a
   `sha` whose workflow files differ from the default branch's: GitHub does not let a workflow's token tag such a
   commit, so release a newer one.
4. **Verifies by reuse or by running, and waits on nothing else.** The release names the checks it needs in
   preflight's `checks` input, one `workflow.yml: Job name` a line. A job name ending in `*` names a suite: every
   job whose name starts with what comes before it, such as `ci.yml: web / *`, which is how a repository on
   [CI.md](CI.md) names a suite. For each check, preflight uses the newest push, manual dispatch, or scheduled run of
   the named workflow on the default branch at the release commit that ran the check. A missing job or a skipped
   match means the check did not run. For a suite, at least one job must match and none may be skipped. The deciding
   run must have succeeded on every match to count as passed. A failed, cancelled, or running check in that run makes
   the release run the check itself. A repository with scheduled full CI can reuse its checks by releasing that
   run's commit. The `verified` output is true when all named checks passed, `checks` says which passed, and `runs`
   links each check to its deciding run. The release runs the other checks in its own jobs without waiting for CI.
   For a check that passed on an earlier commit of the default branch, that job may run only the tests selected by
   the changes since the newest such commit, plus any that failed on the default branch since then. Without such a
   commit, or when those failures cannot be read, it runs the whole check.
   A failure in an unnamed job does not hold the release up. Pull request CI is unchanged.
5. **Uses no credential of its own.** Every ref and tag is written with the workflow's `github.token`. A release
   workflow adds no token, deploy key or App for tagging.
6. **Holds workflow changes while it runs.** GitHub refuses a workflow's own token when it tags a commit whose workflow
   files differ from the default branch's, so a workflow change that merges during a release leaves it published and
   untagged. The `release-freeze` action prevents that with a commit status of the same name. A job right after
   preflight runs it with `mode: start`, which fails that status on every open pull request that changes a workflow
   file, and every publishing job needs that job: a release that could not set the freeze publishes nothing. A last
   job with `if: always()` runs `mode: end`, which passes the status again however the release ended. A small workflow
   of its own, on `pull_request_target`, runs `mode: pull-request` for every pull request, so one opened or pushed
   mid-release is caught and every pull request carries the status. It is `pull_request_target` because a fork's or
   Dependabot's `pull_request` run gets a read-only token and could not post a status; it checks out nothing, so it
   never runs the pull request's code. With a [merge queue](CI.md#merge-queue), the same workflow also runs on
   `merge_group`, and a starting release fails the queued commits that change a workflow file. A queued commit counts the
   workflow changes of the pull requests ahead of it. List `release-freeze` as a required status check on the default
   branch.
7. **Publishes steps that can run again.** Re-running failed jobs, or dispatching the same version again from the same
   commit, must not fail on what an earlier attempt already published.
8. **Tags last.** One final job, needing every publishing job, runs `release-tag` and then creates the GitHub release.
   Nothing else creates the tag.
9. **Keeps caches and unnamed secrets out of its secret jobs.** A job that can read release secrets restores no
   dependency or build cache. A package manager checks a package when it downloads it, not when it takes it from a
   cache, so a cache poisoned by another job would run beside the signing key. A reusable workflow declares each secret
   it reads as `required: true`, and its callers pass exactly those by name, never with `secrets: inherit`. GitHub
   gives the called workflow an empty string, not an error, for a secret it reads and nobody passed.

```yaml
name: Release
run-name: Release ${{ inputs.tag }}

on:
  workflow_dispatch:
    inputs:
      tag: { description: "Version to release, such as v1.2.3", required: true, type: string }
      sha: { description: "Full SHA of the commit to release; empty for the head of main", required: false, type: string }

permissions:
  contents: read

concurrency:
  group: release
  cancel-in-progress: false

jobs:
  preflight:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      actions: read # to look up checks that already passed
    outputs:
      version: ${{ steps.check.outputs.version }}
      sha: ${{ steps.check.outputs.sha }}
      prerelease: ${{ steps.check.outputs.prerelease }}
      verified: ${{ steps.check.outputs.verified }}
    steps:
      - id: check
        uses: MaudeCode/.github/actions/release-preflight@<full commit SHA>
        with:
          tag: ${{ inputs.tag }}
          sha: ${{ inputs.sha }}
          checks: |
            ci.yml: Checks

  freeze:
    needs: preflight
    runs-on: ubuntu-24.04
    permissions: { contents: read, statuses: write, pull-requests: read, actions: read }
    steps:
      - uses: MaudeCode/.github/actions/release-freeze@<full commit SHA>
        with: { mode: start }

  # Runs only when CI has not already passed on this commit.
  verify:
    needs: preflight
    if: needs.preflight.outputs.verified != 'true'
    uses: ./.github/workflows/ci.yml
    with:
      sha: ${{ needs.preflight.outputs.sha }}

  publish:
    needs: [preflight, freeze, verify]
    # A skipped verify is a pass; a failed one stops the release.
    if: ${{ !failure() && !cancelled() }}
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ needs.preflight.outputs.sha }}
      # Build and publish version ${{ needs.preflight.outputs.version }}.

  release:
    needs: [preflight, publish]
    if: ${{ !failure() && !cancelled() }}
    runs-on: ubuntu-24.04
    permissions:
      contents: write
    steps:
      - uses: MaudeCode/.github/actions/release-tag@<full commit SHA>
        with:
          tag: ${{ inputs.tag }}
          sha: ${{ needs.preflight.outputs.sha }}
      - env:
          GH_TOKEN: ${{ github.token }}
          PRERELEASE: ${{ needs.preflight.outputs.prerelease }}
        run: |
          gh release create "${{ inputs.tag }}" --repo "$GITHUB_REPOSITORY" --verify-tag --generate-notes \
            $([[ "$PRERELEASE" == true ]] && echo --prerelease)
```

The release's last job:

```yaml
  # In release.yml: after everything else, whatever happened.
  thaw:
    needs: [freeze, release]
    if: always()
    runs-on: ubuntu-24.04
    permissions: { contents: read, statuses: write, pull-requests: read, actions: read }
    steps:
      - uses: MaudeCode/.github/actions/release-freeze@<full commit SHA>
        with: { mode: end }
```

And `.github/workflows/release-freeze.yml`, for pull requests:

```yaml
name: Release freeze

# pull_request_target, so pull requests from forks and Dependabot get the status too. Safe because nothing is checked
# out: the action reads the pull request's file list through the API and never runs its code. Keep it that way.
on:
  pull_request_target:
    types: [opened, reopened, synchronize]

permissions: {}

jobs:
  status:
    runs-on: ubuntu-24.04
    permissions: { contents: read, statuses: write, pull-requests: read, actions: read }
    steps:
      - uses: MaudeCode/.github/actions/release-freeze@<full commit SHA>
        with: { mode: pull-request }
```

A release workflow not named `release.yml` passes its file name as `workflow` to all three.

Pin every action to a full commit SHA of this repository.

## Starting a release

Pipeline's Releases page, API and MCP tools recognise the contract from the workflow file. They dispatch
the workflow with the next version and the commit shown on the page, follow the run titled `Release <tag>`, and offer the
same version again after a failure. From a terminal:

```sh
gh workflow run release.yml --repo OWNER/REPO --ref main -f tag=v1.2.3
```

## When a release fails

- **Before anything published** (a failing test or build): fix it, then release the same version from the new commit.
- **A flaky step:** re-run the failed jobs of the same run.
- **The tag step is refused (HTTP 403):** a workflow file changed on the default branch while the release ran, which
  `release-freeze` exists to prevent (a direct push, or a merge made over a failing status, still can).
  Everything has published; the step prints the `git tag` and `git push` commands to finish it by hand.
- **After something published under that version from a commit that has since changed:** registries do not take a
  version twice, so release the next version.

## Release notes

A release's notes are written by the changes it ships, one line each, and printed by the release. The
`release-notes` action reads them; nothing is written at release time.

**The fragment.** A change to what ships adds `changelog.d/<ticket key>.json`:

```json
{"entries": [{"category": "Fixed", "summary": "A page that fits the screen no longer slides around when you zoom."}]}
```

`category` is `Added`, `Changed`, `Fixed` or `Security`; a release prints them under New, Changed, Fixed and Security.
A change to what ships that nobody using the product can see, such as a build setting or a rename, says so instead:
`{"skip": "<reason>"}`. A fragment is added once and not edited after a release has printed it; a ticket's second
change adds another file, such as `<ticket key>-2.json`.

**Writing a summary.** Write for someone skimming the changes on a phone. Lead with the action they can take
or the problem that went away. Use the names they see in the product.

- Give each distinct outcome one sentence ending in a full stop. Aim for 8–14 words. Shorter is fine.
  Keep a longer line when the reader needs a condition, a changed default, a privacy choice or a warning
  about losing data. The limit is 200 characters.
- Cut the cause, implementation details and explanations of obvious benefits. Keep a gesture or settings
  path when it helps someone find the change.
- Leave out commit subjects, ticket keys, pull request numbers, files, types and function names.
  The action rejects ticket keys, pull request numbers and code formatting.

| Draft | Ready to publish |
| --- | --- |
| Mark All as Read clears every report’s Updated mark at once, so you no longer have to open each one. | Mark all reports as read at once in My Reports. |
| Improved handling of downloaded files in private tabs. | Private downloads disappear when you close the last private tab. |
| Added a new gesture for reloading the current page. | Pull down at the top of a page to reload it. |

**Review before merge.** Read each proposed line against the diff, then skim it in its section alongside
the other unreleased notes. Would someone recognize the problem or know what to try? Split unrelated
changes and combine repeats of the same outcome. Across PRs, keep each distinct benefit and preserve
links to the original fixes. Use a skip with a reason for follow-up work with no further visible change.
Never rewrite a published entry. Finish this pass in the PR so every release path gets the same copy.

**In a pull request workflow.** After a full checkout, in the job that selects the suites:

```yaml
      - uses: MaudeCode/.github/actions/release-notes@<full commit SHA>
        if: github.event_name == 'pull_request' && steps.suites.outputs.base != ''
        with:
          mode: check
          base: ${{ steps.suites.outputs.base }}
          head: ${{ github.event.pull_request.head.sha }}
          paths: |
            app/**
            project.yml
```

It fails a fragment the change adds or edits that is not valid, and a change to one of `paths` that adds no fragment.
`paths` lists what ships and leaves out tests, documentation and CI. Give `changelog.d/**` a rule in the suites file
that selects no suite.

**In a release workflow.** In the preflight job, after `release-preflight`:

```yaml
      - uses: actions/checkout@<sha>
        with: { ref: "${{ steps.check.outputs.sha }}", fetch-depth: 0, persist-credentials: false }
      - id: notes
        uses: MaudeCode/.github/actions/release-notes@<full commit SHA>
        with:
          mode: render
          tag: ${{ steps.check.outputs.tag }}
          sha: ${{ steps.check.outputs.sha }}
```

The notes are the fragments added since the release before this one: for a release, the last release, so it also
carries what its release candidates shipped; for a prerelease, the last tag of either kind; for a first release, every
fragment. `text` is plain text for `ios-publish`'s `whats-new`
([IOS.md](IOS.md#actionsios-publish)), kept within TestFlight's 4000 characters by leaving whole changes off the end
and saying how many. `markdown` goes above GitHub's generated list in the release:

```yaml
          gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --verify-tag --generate-notes --notes "$NOTES"
```

Both are empty when no fragment since the last release has an entry, and the release publishes without them.

## Publishing another TestFlight build

A repository can opt in by adding a boolean `rebuild` dispatch input, default false, to its serialized release
workflow. Give the run the title `Rebuild vX.Y.Z` for this path. Pass the input to `release-preflight` alongside
`tag` and `sha`. A rebuild requires the latest stable tag, its GitHub release and the explicit default-branch
head at dispatch. The commit must advance the last processed build. A closed Apple version still fails the
normal build-number check.

Set `testflight: true` on `release-notes` in render mode for both new versions and rebuilds, including
internal previews. It reads the preceding version's last processed build from its GitHub release with
`github.token` and uses that commit instead of the original tag. A release without a build marker keeps
its tag as the boundary. An unreadable release, invalid marker or unrelated build fails the run. Use the
`previous` output for any fallback that reads commit subjects. Other callers keep tag-based ranges.

Keep the usual checks, freeze and signing steps. Pass `previous-build` to `release-notes` as `base` so testers
see just the new changes. Bundle its cumulative Markdown. After processing, skip tag creation and call
`ios-release-build` with `tag`, `sha`, `previous` (the preflight commit for the previous build), `number` and
`notes` (the cumulative Markdown). This updates the existing release body and its trailing build record in
one write. Preserve that comment when editing notes. Retry a failed publishing job with the same inputs.
Rebuild the changelog when its contents change, even when the version is unchanged.

Public distribution remains separate. Call `ios-release-build` with only `tag` and pass its `sha` output to
`ios-testflight-public`. It resolves the original tag until a replacement has been recorded. Serialize promotion
with publication so an earlier build cannot be selected while a replacement is being recorded.

## Making a release public on TestFlight

An iOS app's release stops at a processed TestFlight build that only its internal groups see. Making that build
available to public testers is a separate, deliberate step for each version: dispatch the app's
`.github/workflows/testflight-public.yml` with the version's tag. Release workflows never call it. It runs
`ios-testflight-public` ([IOS.md](IOS.md#actionsios-testflight-public)), which adds the tag's build to the app's
external TestFlight group and submits it for Beta App Review. Dispatching it again for the same version sends nothing
twice.

The external group, its public link, the Test Information and the review contact details are set up once per app in
App Store Connect beforehand. The `testflight` environment's App Store Connect key is the one key every iOS app uses for
its releases as well, and its role is App Manager. Apple refuses a Developer key here, even though that role is enough
for a release.

Pipeline recognises this workflow by its file name and its run title, `TestFlight Public <tag>`, and offers
it for each released version on its Releases page. From a terminal:

```sh
gh workflow run testflight-public.yml --repo OWNER/REPO --ref main -f tag=v1.2.3
```

`.github/workflows/testflight-public.yml`:

```yaml
name: TestFlight Public
run-name: TestFlight Public ${{ inputs.tag }}

on:
  workflow_dispatch:
    inputs:
      tag:
        description: The released version to make public, such as v1.2.3.
        required: true
        type: string

permissions:
  contents: read

jobs:
  public:
    name: TestFlight Public
    runs-on: ubuntu-24.04
    environment: testflight
    timeout-minutes: 10
    steps:
      - id: release
        env:
          TAG: ${{ inputs.tag }}
          GH_TOKEN: ${{ github.token }}
        run: |
          if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
            echo "::error::$TAG is not a released version such as v1.2.3."
            exit 1
          fi
          if ! gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$TAG" --silent; then
            echo "::error::$TAG is not a tag of this repository."
            exit 1
          fi
          echo "version=${TAG#v}" >> "$GITHUB_OUTPUT"
          echo "sha=$(gh api "repos/$GITHUB_REPOSITORY/commits/$TAG" --jq .sha)" >> "$GITHUB_OUTPUT"
      - uses: MaudeCode/.github/actions/ios-testflight-public@<full commit SHA>
        with:
          bundle-id: dev.example.app
          version: ${{ steps.release.outputs.version }}
          commit: ${{ steps.release.outputs.sha }}
          app-store-connect-key-id: ${{ secrets.APP_STORE_CONNECT_KEY_ID }}
          app-store-connect-issuer-id: ${{ secrets.APP_STORE_CONNECT_ISSUER_ID }}
          app-store-connect-private-key: ${{ secrets.APP_STORE_CONNECT_PRIVATE_KEY }}
```

The job runs in the app's `testflight` environment, where its App Store Connect secrets live. An app whose release
uploads with a `variant`, or whose external group is not named `Public`, passes `variant` or `group` as well.

## Hosted staging and production deployments

A repository that hosts a web app or a backend has two workflows. `.github/workflows/deploy-staging.yml` puts commits of
the default branch on staging. `.github/workflows/promote-production.yml` puts a commit that staging has deployed on
production, and only when someone dispatches it: neither `release.yml` nor `deploy-staging.yml` ever calls it.

They come in two forms. Use the one that matches what performs the deployment:

- **[Deployed by the workflow](#deployed-by-the-workflow).** The workflow's own job deploys, with the repository's
  script or the provider's command. Use it for every provider and site the other form does not fit.
- **[Deployed by Vercel](#deployed-by-vercel).** Vercel builds and deploys each push itself, and the workflow records
  it. Use it when the site's Vercel project is connected to Git and its build deploys everything the site needs, such as
  its Convex backend.

Deployments and `vX.Y.Z` releases are independent. A repository can have both, such as a hosted server beside a
published app, or deploy without ever publishing a version. Neither workflow needs or creates a tag, and a release
deploys nothing here.

Both workflows:

- **Name their run after the commit:** `Deploy Staging <sha>` and `Promote Production <sha>`, with the full 40-character
  SHA. Read the deployed commit from this title. A run's own `head_sha` is the default branch's head when the run
  started, which can be a later commit.
- **Deploy only the default branch.** They run on it, and `sha` must be the full SHA of a commit on it. Limit the
  `staging` and `production` environments to deployments from the default branch, so that a workflow edited on another
  branch cannot read their secrets.
- **Leave CI to the promotion.** `promote-production.yml` refuses a commit without a successful run of `ci.yml` on the
  default branch. Being on staging does not prove that CI passed: a dispatched staging deployment does not check it,
  and Vercel deploys without waiting for it.
- **Deploy one at a time.** The `concurrency` group is on the deploying job, so a skipped or refused run never takes a
  place in it. One deployment runs and one waits; a newer one replaces the one that waits, whose run ends `cancelled`.
- **Count as deployed only when the job of that name succeeded.** A staging run can end `success` with its
  `Deploy Staging` job skipped, for example without credentials, and deployed nothing.
- **Pin every action to a full commit SHA** ([CI.md](CI.md#the-contract), item 6). The deploying job holds the
  environment's credentials, and a tag can be moved to other code.

Pipeline recognises each workflow by its file name, its `workflow_dispatch` input `sha` and its run title's
prefix, `Deploy Staging` or `Promote Production`, with no configuration per repository. Both forms use the same ones,
and the same job names. Keep them as they are here.

### Deployed by the workflow

#### Deploying to staging

The workflow starts when a run of the workflow named `CI` completes, and deploys only when that run succeeded on the
default branch and was not a pull request's. To deploy a commit again, or one whose deployment was replaced, dispatch it
with that commit. A dispatch does not check CI, but the promotion does. Commits deploy in the order their CI finishes,
so when an older commit's CI finishes last, dispatch the newer commit again.

Staging's credentials are secrets of the `staging` environment. Where they are not set, as in a fork or a repository
still being set up, the run ends with a notice instead of a failure. Give that environment no required reviewers, since
every green commit deploys to it.

```sh
gh workflow run deploy-staging.yml --repo OWNER/REPO --ref main -f sha=<full commit SHA>
```

`.github/workflows/deploy-staging.yml`:

```yaml
name: Deploy Staging
run-name: Deploy Staging ${{ inputs.sha || github.event.workflow_run.head_sha }}

on:
  workflow_run:
    workflows: ["CI"]
    types: [completed]
    branches: [main]
  workflow_dispatch:
    inputs:
      sha:
        description: The full SHA of the commit on the default branch to deploy.
        required: true
        type: string

permissions:
  contents: read

jobs:
  check:
    name: Check commit
    # A fork's branch can be named main too, so a pull request's CI run is refused by its event.
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event != 'pull_request' &&
      github.event.workflow_run.head_branch == github.event.repository.default_branch)
    runs-on: ubuntu-24.04
    environment:
      name: staging
      deployment: false # reads the environment's secrets without recording a deployment
    timeout-minutes: 5
    outputs:
      configured: ${{ steps.check.outputs.configured }}
    steps:
      - id: check
        env:
          SHA: ${{ inputs.sha || github.event.workflow_run.head_sha }}
          DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}
          GH_TOKEN: ${{ github.token }}
          DEPLOY_TOKEN: ${{ secrets.STAGING_DEPLOY_TOKEN }}
        run: |
          if [[ "$GITHUB_REF" != "refs/heads/$DEFAULT_BRANCH" ]]; then
            echo "::error::Run this workflow on $DEFAULT_BRANCH, not $GITHUB_REF."
            exit 1
          fi
          if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
            echo "::error::sha must be a full 40-character commit SHA."
            exit 1
          fi
          status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$SHA...$DEFAULT_BRANCH?per_page=1" --jq .status || true)"
          if [[ "$status" != ahead && "$status" != identical ]]; then
            echo "::error::$SHA is not a commit on $DEFAULT_BRANCH."
            exit 1
          fi
          if [[ -z "$DEPLOY_TOKEN" ]]; then
            echo "::notice::Nothing was deployed: the staging environment has no STAGING_DEPLOY_TOKEN."
            echo "configured=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi
          echo "configured=true" >> "$GITHUB_OUTPUT"

  deploy:
    name: Deploy Staging # promote-production.yml looks for this name
    needs: check
    if: needs.check.outputs.configured == 'true'
    runs-on: ubuntu-24.04
    concurrency: { group: deploy-staging, cancel-in-progress: false }
    environment: staging
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@<full commit SHA>
        with:
          ref: ${{ inputs.sha || github.event.workflow_run.head_sha }}
          persist-credentials: false
      # Replace with the provider's own steps. They must be safe to run again for the same commit.
      - env:
          DEPLOY_TOKEN: ${{ secrets.STAGING_DEPLOY_TOKEN }}
        run: ./scripts/deploy.sh staging
```

#### Promoting to production

Dispatch the workflow with a commit that staging has deployed. Before the job that can read production's secrets
starts, it checks that `ci.yml` has a successful run for that exact commit on the default branch, and that
`deploy-staging.yml` has a succeeded run there titled `Deploy Staging <sha>` whose `Deploy Staging` job succeeded. A
commit that CI has not passed or that never reached staging is refused, whatever later commits did.

Production's credentials are secrets of the `production` environment. Required reviewers on that environment are
optional; with them, a promotion that passed its checks waits for an approval before it deploys. Missing production
credentials fail the run, because a promotion is always asked for.

```sh
gh workflow run promote-production.yml --repo OWNER/REPO --ref main -f sha=<full commit SHA>
```

`.github/workflows/promote-production.yml`:

```yaml
name: Promote Production
run-name: Promote Production ${{ inputs.sha }}

on:
  workflow_dispatch:
    inputs:
      sha:
        description: The full SHA of the commit to promote, already deployed to staging.
        required: true
        type: string

permissions:
  contents: read

jobs:
  check:
    name: Check commit
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      actions: read # to look up CI and the staging deployment
    timeout-minutes: 5
    steps:
      - env:
          SHA: ${{ inputs.sha }}
          DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}
          GH_TOKEN: ${{ github.token }}
        run: |
          if [[ "$GITHUB_REF" != "refs/heads/$DEFAULT_BRANCH" ]]; then
            echo "::error::Run this workflow on $DEFAULT_BRANCH, not $GITHUB_REF."
            exit 1
          fi
          if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
            echo "::error::sha must be a full 40-character commit SHA."
            exit 1
          fi
          status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$SHA...$DEFAULT_BRANCH?per_page=1" --jq .status || true)"
          if [[ "$status" != ahead && "$status" != identical ]]; then
            echo "::error::$SHA is not a commit on $DEFAULT_BRANCH."
            exit 1
          fi
          # A fork's branch can be named main too, so a pull request's CI run does not count.
          passed="$(gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
            -f branch="$DEFAULT_BRANCH" -f head_sha="$SHA" -f status=success -F per_page=100 \
            --jq 'any(.workflow_runs[]; .event != "pull_request")')"
          if [[ "$passed" != true ]]; then
            echo "::error::CI has no successful run for $SHA on $DEFAULT_BRANCH."
            exit 1
          fi
          runs="$(gh api --method GET --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/deploy-staging.yml/runs" \
            -f branch="$DEFAULT_BRANCH" -f status=success -F per_page=100 \
            --jq '.workflow_runs[] | select(.display_title == "Deploy Staging \(env.SHA)") | .id')"
          for run in $runs; do
            # A run that skipped for want of credentials succeeded too, and deployed nothing.
            deployed="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" \
              --jq 'any(.jobs[]; .name == "Deploy Staging" and .conclusion == "success")')"
            if [[ "$deployed" == true ]]; then
              echo "Staging deployed $SHA in run $run."
              exit 0
            fi
          done
          echo "::error::Staging has not deployed $SHA. Dispatch deploy-staging.yml with it first."
          exit 1

  deploy:
    name: Promote Production
    needs: check
    runs-on: ubuntu-24.04
    concurrency: { group: promote-production, cancel-in-progress: false }
    environment: production
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@<full commit SHA>
        with:
          ref: ${{ inputs.sha }}
          persist-credentials: false
      # Replace with the provider's own steps. They must be safe to run again for the same commit.
      - env:
          DEPLOY_TOKEN: ${{ secrets.PRODUCTION_DEPLOY_TOKEN }}
        run: ./scripts/deploy.sh production
```

### Deployed by Vercel

Vercel deploys each push to the default branch to staging. A promotion then has Vercel build the same source again as a
production deployment, with production's environment variables. The site's build command deploys the backend too, so
production's backend changes during that build and not before. For Convex the build command is:

```sh
convex deploy --cmd '<site build>'
```

When the site's build fails, `convex deploy` leaves the backend as it was. Convex refuses to deploy to a production-type
deployment from a Vercel build that is not a production one. If staging's Convex deployment is of that type, add
`--check-build-environment disable`.

#### Setting up the Vercel project

One Vercel project serves both environments:

1. Create a custom environment named `staging`, give it the staging domain, and have its branch tracking follow the
   default branch.
2. Set the production branch to a name nobody pushes to, such as `vercel-production`. While it is the default branch,
   each merge deploys to production. Promotions still build commits of the default branch. Vercel offers the setting
   only for a connected repository and a branch that exists: connect the repository before production has its deploy
   key, create the branch, save the setting and delete the branch again.
3. Limit Git deployments to the default branch in `vercel.json`. `**` also covers branch names that contain a slash:

   ```json
   { "git": { "deploymentEnabled": { "**": false, "main": true } } }
   ```

4. In the project's Git settings, turn on `repository_dispatch` events. Without them Vercel deploys to staging and
   announces nothing, so no commit can be promoted. If the project is not at the repository's root, include source
   files outside its root directory, and turn off the skipping of unaffected projects: a change only in the backend
   would otherwise deploy nothing.
5. Set the backend's deploy key, `CONVEX_DEPLOY_KEY` for Convex, separately for the `staging` and production
   environments, each with the key of its own deployment.
6. In GitHub, set the repository variables `VERCEL_PROJECT_ID` and `VERCEL_ORG_ID`. In the `staging` and `production`
   environments, set the secret `VERCEL_TOKEN` and the variable `SITE_URL`, the environment's full address. Scope the
   token to the one project. Vercel cannot limit it to one environment, so staging's token can promote too.
7. Give GitHub's `staging` environment no required reviewers, since every deployment Vercel announces runs in it.

**Never promote a staged production build when the build deploys a backend.** Vercel can also build the default branch
for production without assigning the domain, and promote that build later without rebuilding it. The backend would then
change at the merge, before anyone promotes, while production still serves the old site.

**Promote only through `promote-production.yml`.** A promotion made in Vercel's dashboard or with its command skips the
checks, and Pipeline does not see it.

`xenonbrowser/sync` runs this form: its merges reach staging through Git, Vercel's event records them, and a promotion
rebuilds the same commit for production. When another repository adopts it, check that its first merge ends in a
`Deploy Staging` run whose job of that name succeeded.

#### Recording a staging deployment

Vercel sends GitHub a `repository_dispatch` event when a deployment succeeds, and `deploy-staging.yml` starts on it. The
workflow deploys nothing then. It checks the commit and the staging address, and its run is the record that a promotion
looks for. GitHub delivers the event only to the workflow file on the default branch.

Vercel announces every deployment of every project connected to the repository, so the first job accepts only this
project's deployments of the default branch outside production. Runs for the others end with both jobs skipped. The
condition excludes `production` instead of matching `staging`, because Vercel does not document what it sends for a
custom environment. It is exact only while Git deployments are limited to the default branch.

To deploy a commit again, or one that Vercel did not deploy or whose run was replaced, dispatch the workflow with it.
That run deploys the commit itself with Vercel's command. The promotion finds the deployment by the metadata set there,
which Vercel also sets on deployments from Git.

The smoke check wants a `200` answer. When Deployment Protection covers the staging address, send the project's
automation bypass secret in an `x-vercel-protection-bypass` header.

`.github/workflows/deploy-staging.yml`:

```yaml
name: Deploy Staging
run-name: Deploy Staging ${{ inputs.sha || github.event.client_payload.git.sha }}

on:
  repository_dispatch:
    types: [vercel.deployment.success]
  workflow_dispatch:
    inputs:
      sha:
        description: The full SHA of the commit on the default branch to deploy.
        required: true
        type: string

permissions:
  contents: read

jobs:
  check:
    name: Check commit
    # The payload names production, but not what a custom environment such as staging is called.
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event.client_payload.project.id == vars.VERCEL_PROJECT_ID &&
      github.event.client_payload.git.ref == github.event.repository.default_branch &&
      github.event.client_payload.environment != 'production')
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - env:
          SHA: ${{ inputs.sha || github.event.client_payload.git.sha }}
          DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}
          GH_TOKEN: ${{ github.token }}
        run: |
          if [[ "$GITHUB_REF" != "refs/heads/$DEFAULT_BRANCH" ]]; then
            echo "::error::Run this workflow on $DEFAULT_BRANCH, not $GITHUB_REF."
            exit 1
          fi
          if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
            echo "::error::sha must be a full 40-character commit SHA."
            exit 1
          fi
          status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$SHA...$DEFAULT_BRANCH?per_page=1" --jq .status || true)"
          if [[ "$status" != ahead && "$status" != identical ]]; then
            echo "::error::$SHA is not a commit on $DEFAULT_BRANCH."
            exit 1
          fi

  deploy:
    name: Deploy Staging # promote-production.yml looks for this name
    needs: check
    runs-on: ubuntu-24.04
    concurrency: { group: deploy-staging, cancel-in-progress: false }
    environment: staging
    timeout-minutes: 30
    steps:
      # Vercel has already deployed a commit it announced. Only a dispatch deploys here.
      - if: github.event_name == 'workflow_dispatch'
        uses: actions/checkout@<full commit SHA>
        with:
          ref: ${{ inputs.sha }}
          persist-credentials: false
      - if: github.event_name == 'workflow_dispatch'
        run: npm install --global vercel@69.8.0
      - if: github.event_name == 'workflow_dispatch'
        env:
          SHA: ${{ inputs.sha }}
          VERCEL_ORG_ID: ${{ vars.VERCEL_ORG_ID }}
          VERCEL_PROJECT_ID: ${{ vars.VERCEL_PROJECT_ID }}
          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}
        run: vercel deploy --yes --environment staging --meta "githubCommitSha=$SHA"
      # Replace with the site's own smoke check.
      - env:
          SITE_URL: ${{ vars.SITE_URL }}
        run: |
          code="$(curl --fail --silent --show-error --retry 5 --retry-all-errors \
            --output /dev/null --write-out '%{http_code}' "$SITE_URL")"
          if [[ "$code" != 200 ]]; then
            echo "::error::$SITE_URL answered $code."
            exit 1
          fi
```

#### Promoting a staging deployment

Dispatch it the same way as in the other form. Its first job makes the same checks: the commit is on the default branch,
CI passed on it, and `deploy-staging.yml` recorded it. The second job finds the commit's newest ready deployment in
Vercel's `staging` environment and promotes it. `vercel promote` does not wait for the build it starts, so the job does.
It then checks that production's address serves the new deployment before it smoke-checks the site.

`.github/workflows/promote-production.yml`:

```yaml
name: Promote Production
run-name: Promote Production ${{ inputs.sha }}

on:
  workflow_dispatch:
    inputs:
      sha:
        description: The full SHA of the commit to promote, already deployed to staging.
        required: true
        type: string

permissions:
  contents: read

jobs:
  check:
    name: Check commit
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      actions: read # to look up CI and the staging deployment
    timeout-minutes: 5
    steps:
      - env:
          SHA: ${{ inputs.sha }}
          DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}
          GH_TOKEN: ${{ github.token }}
        run: |
          if [[ "$GITHUB_REF" != "refs/heads/$DEFAULT_BRANCH" ]]; then
            echo "::error::Run this workflow on $DEFAULT_BRANCH, not $GITHUB_REF."
            exit 1
          fi
          if [[ ! "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
            echo "::error::sha must be a full 40-character commit SHA."
            exit 1
          fi
          status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$SHA...$DEFAULT_BRANCH?per_page=1" --jq .status || true)"
          if [[ "$status" != ahead && "$status" != identical ]]; then
            echo "::error::$SHA is not a commit on $DEFAULT_BRANCH."
            exit 1
          fi
          # A fork's branch can be named main too, so a pull request's CI run does not count.
          passed="$(gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
            -f branch="$DEFAULT_BRANCH" -f head_sha="$SHA" -f status=success -F per_page=100 \
            --jq 'any(.workflow_runs[]; .event != "pull_request")')"
          if [[ "$passed" != true ]]; then
            echo "::error::CI has no successful run for $SHA on $DEFAULT_BRANCH."
            exit 1
          fi
          runs="$(gh api --method GET --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/deploy-staging.yml/runs" \
            -f branch="$DEFAULT_BRANCH" -f status=success -F per_page=100 \
            --jq '.workflow_runs[] | select(.display_title == "Deploy Staging \(env.SHA)") | .id')"
          for run in $runs; do
            # A run that skipped for want of credentials succeeded too, and deployed nothing.
            deployed="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" \
              --jq 'any(.jobs[]; .name == "Deploy Staging" and .conclusion == "success")')"
            if [[ "$deployed" == true ]]; then
              echo "Staging deployed $SHA in run $run."
              exit 0
            fi
          done
          echo "::error::Staging has not deployed $SHA. Dispatch deploy-staging.yml with it first."
          exit 1

  deploy:
    name: Promote Production
    needs: check
    runs-on: ubuntu-24.04
    concurrency: { group: promote-production, cancel-in-progress: false }
    environment: production
    timeout-minutes: 30
    steps:
      - run: npm install --global vercel@69.8.0
      - env:
          SHA: ${{ inputs.sha }}
          SITE_URL: ${{ vars.SITE_URL }}
          VERCEL_ORG_ID: ${{ vars.VERCEL_ORG_ID }}
          VERCEL_PROJECT_ID: ${{ vars.VERCEL_PROJECT_ID }}
          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}
        run: |
          found="$(vercel list --environment staging --status READY --meta "githubCommitSha=$SHA" --json)"
          # Vercel ignores the filter when the project has no environment of that name, so check each result's.
          staging="$(jq -r '[.deployments[] | select(.customEnvironment.slug == "staging")]
            | max_by(.createdAt) | .id // empty' <<< "$found")"
          if [[ -z "$staging" ]]; then
            echo "::error::Vercel has no ready staging deployment of $SHA. Dispatch deploy-staging.yml with it first."
            exit 1
          fi
          promoted="$(vercel promote "$staging" --yes --json)"
          production="$(jq -er .deployment.id <<< "$promoted")"
          echo "Vercel is building $production from $staging."
          vercel inspect "$production" --wait --timeout 20m
          # The address can move to the new deployment a moment after its build is ready.
          for _ in {1..12}; do
            serving="$(vercel inspect "$SITE_URL" --json | jq -r .id)"
            if [[ "$serving" == "$production" ]]; then
              exit 0
            fi
            sleep 10
          done
          echo "::error::$SITE_URL still serves $serving. After an Instant Rollback, run: vercel promote $production"
          exit 1
      # Replace with the site's own smoke check.
      - env:
          SITE_URL: ${{ vars.SITE_URL }}
        run: |
          code="$(curl --fail --silent --show-error --retry 5 --retry-all-errors \
            --output /dev/null --write-out '%{http_code}' "$SITE_URL")"
          if [[ "$code" != 200 ]]; then
            echo "::error::$SITE_URL answered $code."
            exit 1
          fi
```

#### Rolling back

Vercel's Instant Rollback points production's address at an earlier deployment. **It restores the site and not the
Convex deployment**, which keeps the functions and schema of the newer commit. Use it only when the earlier site works
with the newer backend. Otherwise promote a commit that fixes the problem.

After a rollback, Vercel stops assigning production's address to new deployments. The next promotion then changes the
backend, but the site stays on the old deployment and the run fails with the command that finishes it. This is the one
time to run `vercel promote` by hand: it assigns the address to the deployment the workflow built, without another
build, and turns the assignment on again. Then dispatch the promotion once more, so that a succeeded run records it.

## The actions

- `actions/release-preflight`: inputs `tag`, `sha`, optional `checks`; outputs `tag`, `version` (without the `v`),
  `sha`, `prerelease` (`true` for a version such as `v1.2.0-rc.1`; pass it on, since GitHub does not infer a prerelease
  from the tag), `verified`, `checks` and `runs`. Looking up checks needs `actions: read`.
- `actions/release-tag`: inputs `tag`, `sha`, optional `message`. Needs `contents: write`. Creating the tag again at the
  same commit succeeds; at another commit it fails. It finishes once GitHub's API shows the tag, waiting up to a minute,
  because `gh release create --verify-tag` right after it can otherwise miss the new tag.

- `actions/release-notes`: inputs `mode` (`render` or `check`), `tag` and `sha` for render, `base`, `head` and `paths`
  for check, optional `directory` (`changelog.d` by default); outputs `previous`, `text`, `markdown` and `count`. Needs a checkout
  with `fetch-depth: 0`. See [Release notes](#release-notes).
- `actions/release-freeze`: inputs `mode` (`pull-request`, `start` or `end`), optional `workflow` (the release workflow's
  file name, `release.yml` by default); outputs `frozen` and `thawed`, the pull request numbers set each way. Needs
  `statuses: write`, and `contents: read`, `pull-requests: read` and `actions: read`.

All run on the runner's own Node and depend on nothing else. `node --test` runs their tests.

An iOS app's publishing job signs, numbers and uploads to TestFlight through `ios-signing`, `ios-build-number` and
`ios-publish`; see [IOS.md](IOS.md). Re-running it for the same version and commit uploads nothing twice. Making the
build public afterwards is its own dispatch: [Making a release public on TestFlight](#making-a-release-public-on-testflight).
