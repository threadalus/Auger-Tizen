# CI Rulesets and External Checks

Local workflows live in `.github/workflows/*.yml` and are cross-checked against `scripts/pr-gate.py` by `scripts/test-pr-gate.py`. This file records only the external GitHub settings not stored in Git.

## Reused UI results on `main`

On a push to `main`, `Tizen Builds` reuses a UI shard only if that shard passed in a successful run of the merged pull request. The test step's name records the shard and a hash of the tracked inputs. `scripts/ci/ui-test-inputs.sh` excludes only the regular `CHANGELOG.md` file at the repository root because Release can update it while the tests run.

Any other tracked change, including a nested changelog or another Markdown file, runs the tests. The tests also run if the hash or lookup fails, or if the earlier step is missing, skipped or failed. Each job keeps its required name. Start `Tizen Builds` by hand to run every shard regardless.

## Apple TV parity

`Apple TV parity` runs `scripts/ci/check-parity.py` on every pull request. It proves that approvals, tests, source lines and pictures are referenced, not that they are genuine or that every state is listed. It isn't a required context in the ruleset, but `scripts/pr-gate.py` stops on any failing check.

## Documentation-only pull requests

When a pull request changes only `docs/`, `.kody/`, `.out-of-scope/` or Markdown files in the repository root, the `Tizen Builds` UI shards report success without running the UI tests (`scripts/ci/only-docs-changed.sh`). Type checks, the build, native tests and packaging still run. The push to `main` then runs the UI tests, because no pull request run did.

## External GitHub Apps

- **`Kody Code Review`** (required in `scripts/pr-gate.py`) and **`Sourcery review`** (advisory) are installed GitHub Apps configured in repository settings, not workflow files. Their status context names cannot be changed from `.github/workflows/`.

## `main` branch ruleset

Configured in GitHub (`Settings > Rules > Rulesets > main`, outside Git). Required status check contexts:

- `All build and test checks`
- `Package and sign .wgt`
- `API v2 guard and automation script tests`
- `Gitleaks secret scan`
- `Standards / Repository baseline`
- `Standards / Pull request hygiene`

`scripts/pr-gate.py` additionally requires each individual build/UI shard job and `Kody Code Review`, plus zero unresolved review threads.

The Release workflow reads this list from GitHub and publishes only a commit that passed all of it. After adding a context, releases wait until a commit on `main` reports it.

### Kody provider outages

When Kody's model provider is out of quota or unreachable, `Kody Code Review` fails without reviewing. `python3 scripts/pr-gate.py --allow-kody-outage <number>` then prints `READY <head> (kody-outage-bypass)` only when all of these hold:

- `Kody Code Review` is the only failing check, with conclusion `FAILURE`.
- The latest comment from `plaintext-review` (Kody) was posted after that run started and contains `usage limit is reached`, `Transient error reaching the provider`, or `Code Review Could Not Complete`.
- Every other check passes and no review thread is unresolved.

A Kody failure with any other latest comment still fails. Without the flag the gate is unchanged. The bypass replaces Kody, not review: run an independent review before merging.

## Safely renaming a required check

Changing a job `name:` that the `main` ruleset requires will block the rename PR and open PRs unless coordinated across the workflow, the GitHub ruleset, and `REQUIRED_CHECKS` in `scripts/pr-gate.py`:

- **Staged switch (preferred):** add the new check alongside the old one, update the GitHub ruleset and `scripts/pr-gate.py` `REQUIRED_CHECKS` to require the new name once PRs report it, then remove the old check in a follow-up PR.
- **Direct switch (administrator bypass required):** update the workflow job name and `scripts/pr-gate.py` `REQUIRED_CHECKS` in one PR, merge it with an authorized administrator ruleset bypass (since `main` still requires the old check until the merge lands), and immediately update the ruleset context name in GitHub Settings.
