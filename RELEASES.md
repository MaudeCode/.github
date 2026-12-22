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
   `merge_group`, and a starting release fails the queued commits that change a workflow file. List `release-freeze` as
   a required status check on the default branch.
7. **Publishes steps that can run again.** Re-running failed jobs, or dispatching the same version again from the same
   commit, must not fail on what an earlier attempt already published.
8. **Tags last.** One final job, needing every publishing job, runs `release-tag` and then creates the GitHub release.
   Nothing else creates the tag.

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

The GitHub Scheduler's Releases page, API and MCP tools recognise the contract from the workflow file. They dispatch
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

**Writing a summary.** The reader uses the product and has never seen its code.

- Say what is different for them, in their words: "Swipe sideways in the tab overview to move between tab groups."
- One change, one line, at most 200 characters. A sentence, ending with a full stop.
- No ticket key, pull request number, file, type or function name. The action refuses the first two and code
  formatting.
- No reason why it broke and no account of how it was fixed.
- Not the commit subject. "fix: keep a page that fits the screen still at any zoom" is written for the history.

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

The GitHub Scheduler recognises this workflow by its file name and its run title, `TestFlight Public <tag>`, and offers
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
