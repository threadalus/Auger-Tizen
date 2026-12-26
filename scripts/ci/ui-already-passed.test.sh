#!/usr/bin/env bash
# Compare real Git trees against a fake `gh` that serves canned API answers through the real jq filters.
set -euo pipefail
scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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

commit() { git add -A && git -c user.name=t -c user.email=t@example.test -c core.hooksPath=/dev/null commit -qm c; }
step_name() {
    local output
    output="$("${scripts}/ui-test-inputs.sh")"
    [[ "${output}" =~ ^sha=[0-9a-f]{40}$ ]] || { echo "Invalid inputs: ${output}" >&2; exit 1; }
    echo "UI tests, shard $1/8, inputs ${output#sha=}"
}

fixtures() { # <conclusion of the step> [merge commit of the pull request]
    echo "[{\"merge_commit_sha\":\"${2:-merged}\",\"head\":{\"sha\":\"head1\"}}]" > "${work}/pulls.json"
    echo '{"workflow_runs":[{"id":7}]}' > "${work}/runs.json"
    echo "{\"jobs\":[{\"steps\":[{\"name\":\"${step}\",\"conclusion\":\"$1\"}]}]}" > "${work}/jobs.json"
}
expect() { # <passed> <case> [commit] [shard]
    local got current
    current="$(step_name "${4:-1}")"
    got="$(FAKE="${work}" GITHUB_REPOSITORY=o/r PATH="${work}:${PATH}" \
        bash "${scripts}/ui-already-passed.sh" "${3:-merged}" "${current}" 2> /dev/null)"
    if [[ "${got}" != "passed=$1" ]]; then
        echo "FAIL: $2: expected passed=$1, got ${got}"
        exit 1
    fi
}

git init -q "${work}/repo"
cd "${work}/repo"
unreadable="$("${scripts}/ui-test-inputs.sh" 2> /dev/null)"
[[ "${unreadable}" == "sha=" ]] || { echo "FAIL: unreadable HEAD gave ${unreadable}"; exit 1; }
mkdir -p src docs
files=(src/app.ts docs/CHANGELOG.md README.md CHANGELOGXmd CHANGELOG.md.bak)
for file in CHANGELOG.md "${files[@]}"; do echo a > "${file}"; done
commit
step="$(step_name 1)"
fixtures success
expect true "the step passed on this tree"
echo b >> CHANGELOG.md
commit
expect true "only the release changelog changed"
expect false "another shard" merged 2
expect false "a commit with no pull request" direct
fixtures skipped
expect false "the step was skipped"
fixtures failure
expect false "the step failed"
echo '{"jobs":[{"steps":[]}]}' > "${work}/jobs.json"
expect false "the step is missing"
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
for response in pulls runs jobs; do
    fixtures success
    echo '{' >> "${work}/${response}.json"
    expect false "the ${response} lookup fails after printing a match"
done

fixtures success
for file in "${files[@]}"; do
    echo b >> "${file}"
    commit
    expect false "${file} changed"
    echo a > "${file}"
done
chmod +x CHANGELOG.md
commit
expect false "the release changelog became executable"
rm CHANGELOG.md
ln -s README.md CHANGELOG.md
commit
expect false "a symlink named CHANGELOG.md"
rm CHANGELOG.md
mkdir CHANGELOG.md
echo x > CHANGELOG.md/file
commit
expect false "a directory named CHANGELOG.md"
echo "ui-already-passed: all cases passed"
