#!/usr/bin/env bash
# Tests ui-already-passed.sh against a fake `gh` that serves canned API answers through the real jq filters.
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ui-already-passed.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

cat > "${work}/gh" <<'SH'
#!/usr/bin/env bash
# gh api <path> --jq <filter>
case "$2" in
    */commits/merged/pulls) file=pulls ;;
    */commits/*/pulls) echo '[]' | jq -r "$4"; exit ;;
    *'/runs?head_sha=head1&event=pull_request&status=success') file=runs ;;
    */actions/runs/7/jobs*) file=jobs ;;
    *) echo "unexpected request: $2" >&2; exit 1 ;;
esac
[[ -f "${FAKE}/${file}.json" ]] || exit 1
jq -r "$4" "${FAKE}/${file}.json"
SH
chmod +x "${work}/gh"

step="UI tests, shard 1/3, tree abc"
fixtures() { # <conclusion of the step> [merge commit of the pull request]
    echo "[{\"merge_commit_sha\":\"${2:-merged}\",\"head\":{\"sha\":\"head1\"}}]" > "${work}/pulls.json"
    echo '{"workflow_runs":[{"id":7}]}' > "${work}/runs.json"
    echo "{\"jobs\":[{\"steps\":[{\"name\":\"${step}\",\"conclusion\":\"$1\"}]}]}" > "${work}/jobs.json"
}
expect() { # <passed> <case> [commit] [step name]
    local got
    got="$(FAKE="${work}" GITHUB_REPOSITORY=o/r PATH="${work}:${PATH}" bash "${script}" "${3:-merged}" "${4:-${step}}" 2> /dev/null)"
    if [[ "${got}" != "passed=$1" ]]; then
        echo "FAIL: $2: expected passed=$1, got ${got}"
        exit 1
    fi
}

fixtures success
expect true "the step passed on this tree"
expect false "another tree" merged "UI tests, shard 1/3, tree def"
expect false "another shard" merged "UI tests, shard 2/3, tree abc"
expect false "a commit with no pull request" direct
fixtures skipped
expect false "the step was skipped"
fixtures success other
expect false "a pull request that did not produce this commit"
fixtures success
echo '{"workflow_runs":[]}' > "${work}/runs.json"
expect false "no successful pull request run"
fixtures success
rm "${work}/jobs.json"
expect false "the job lookup fails"
rm "${work}/pulls.json"
expect false "the pull request lookup fails"
echo "ui-already-passed: all cases passed"
