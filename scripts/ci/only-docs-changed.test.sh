#!/usr/bin/env bash
# Tests only-docs-changed.sh in a throwaway repository.
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/only-docs-changed.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
cd "${work}"
git init -q
commit() { git add -A && git -c user.name=t -c user.email=t@example.test -c core.hooksPath=/dev/null commit -qm c --allow-empty; }
mkdir -p src docs
echo a > src/app.ts
commit

expect() { # <true|false> <case>
    local got
    got="$(bash "${script}" 2> /dev/null)"
    if [[ "${got}" != "only_docs=$1" ]]; then
        echo "FAIL: $2: expected only_docs=$1, got ${got}"
        exit 1
    fi
}

expect false "no parent to compare with"
mkdir -p .kody/rules .out-of-scope
for file in README.md docs/a.md docs/data.json .kody/rules/r.md .out-of-scope/s.md; do echo x > "${file}"; done
commit
expect true "documentation only"
commit
expect false "no changes"
echo b >> src/app.ts
echo y >> README.md
commit
expect false "documentation and code"
mkdir -p test app
echo x > test/README.md
commit
expect false "Markdown outside the documentation folders"
echo x > package.json
commit
expect false "a package file"
git mv src/app.ts docs/app.ts
commit
expect false "code moved into docs"
echo "only-docs-changed: all cases passed"
