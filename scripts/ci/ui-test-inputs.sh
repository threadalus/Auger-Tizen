#!/usr/bin/env bash
# Each root directory's tree ID covers all its descendants. Only the release changelog can differ.
set -euo pipefail
sha="$(git ls-tree HEAD |
    awk -F '\t' '$1 !~ /^100644 blob / || $2 != "CHANGELOG.md"' |
    git hash-object --stdin)" || sha=''
echo "sha=${sha}"
