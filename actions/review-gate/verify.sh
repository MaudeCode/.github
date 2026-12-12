#!/usr/bin/env bash
# Read-only preflight from the shared repository. Run after merging the caller and exercising a fresh PR.
set -euo pipefail
repo=${1:?expected OWNER/REPO PR_NUMBER SHARED_SHA}
number=${2:?missing trial PR number}
sha=${3:?missing shared commit SHA}
[[ $repo =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ && $number =~ ^[1-9][0-9]*$ && $sha =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$sha" origin/main
base=$(gh api "repos/$repo" --jq '.default_branch')
expected=$(git show "$sha:actions/review-gate/workflow.yml.template" | sed "s/REVIEW_GATE_SHA/$sha/")
actual=$(gh api "repos/$repo/contents/.github/workflows/review-gate.yml?ref=$base" -H 'Accept: application/vnd.github.raw+json')
if [[ $expected != "$actual" || $expected != *"MaudeCode/.github/actions/review-gate@$sha"* ]]; then
  echo "The deployed caller differs from the pinned template." >&2
  exit 1
fi
head=$(gh api "repos/$repo/pulls/$number" | jq -er --arg base "$base" 'select(.base.ref == $base) | .head.sha')
gh api "repos/$repo/commits/$head/statuses" --paginate | jq -es --arg repo "$repo" '
  [.[][] | select(.context == "Review Gate")][0] |
  select(.state == "success" and .creator.login == "github-actions[bot]" and
    (.target_url | startswith("https://github.com/" + $repo + "/actions/runs/"))) |
  {state, description, target_url}'
