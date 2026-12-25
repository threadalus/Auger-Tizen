#!/usr/bin/env bash
# Print passed=true when a successful pull request run of Tizen Builds for this commit's pull request already
# ran the named UI test step, whose name carries the tree it tested. Otherwise, and on any failed lookup,
# print passed=false so the tests run.
# Usage: scripts/ci/ui-already-passed.sh <commit on main> <step name>
set -euo pipefail
readonly commit="$1" step="$2"
readonly api="repos/${GITHUB_REPOSITORY}"

for head in $(gh api "${api}/commits/${commit}/pulls" --jq ".[] | select(.merge_commit_sha == \"${commit}\") | .head.sha"); do
    for run in $(gh api "${api}/actions/workflows/tizen-build.yml/runs?head_sha=${head}&event=pull_request&status=success" \
        --jq '.workflow_runs[].id'); do
        ran="$(gh api "${api}/actions/runs/${run}/jobs?per_page=100" \
            --jq '.jobs[].steps[] | select(.conclusion == "success") | .name')" || continue
        if grep -qxF -- "${step}" <<< "${ran}"; then
            echo "Already passed in run ${run}." >&2
            echo "passed=true"
            exit 0
        fi
    done
done
echo "passed=false"
