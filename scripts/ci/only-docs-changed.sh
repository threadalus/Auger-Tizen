#!/usr/bin/env bash
# Print only_docs=true when every path a pull request changes is documentation that no build or test reads.
# Run in a checkout of the pull request's merge commit with its first parent fetched (fetch-depth: 2).
# Otherwise, and when the change list cannot be read or is empty, print only_docs=false so the tests run.
set -euo pipefail
# --no-renames: a file moved into docs/ still lists the path it left.
if changed="$(git diff --no-renames --name-only HEAD^1 HEAD)" && [[ -n "${changed}" ]] &&
    ! grep -qvE '^(docs/|\.kody/|\.out-of-scope/|[^/]+\.md$)' <<< "${changed}"; then
    echo "only_docs=true"
    echo "::notice::Only documentation changed, so the UI tests did not run." >&2
else
    echo "only_docs=false"
fi
