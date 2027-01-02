# Repository guidelines

Auger is a third-party Samsung TV client for Silo. It targets Tizen 8.0+ (Chromium 108); a second, lowered bundle in the same package serves [Tizen 4.0 to 7.0](docs/tizen-platform.md#tizen-40-to-70).

## Context pointers

- **Tizen hardware, AVPlay, Chromium 108, focus-fetch exceptions, or Samsung remote quirks:** read [docs/tizen-platform.md](docs/tizen-platform.md).
- **Approved and unapproved Apple TV differences, or `/api/v2` mutation/contract edges:** read [docs/parity-decisions.md](docs/parity-decisions.md).
- **Canonical domain terminology (Account, Profile, Authority, Box Set vs Collection, Next Up vs Up Next vs On Deck):** read [GLOSSARY.md](GLOSSARY.md).
- **Updating vendored `/api/v2` fixtures or `SOURCE`:** read [src/contracts/v2/README.md](src/contracts/v2/README.md).
- **Syncing translations:** read [src/i18n/catalog/README.md](src/i18n/catalog/README.md).
- **Writing or debugging Playwright UI tests (fake clock, jitter, captures):** read [test/README.md](test/README.md).
- **Samsung simulator captures and Apple TV comparisons:** read [docs/evidence/simulator-evidence.md](docs/evidence/simulator-evidence.md).
- **Publishing a release, urgent fixes, or what happens after a merge:** read [docs/releasing.md](docs/releasing.md#when-releases-go-out). Merging never publishes by itself.
- **Renaming GitHub checks or ruleset contexts:** read [docs/ci-checks.md](docs/ci-checks.md).
- **Deploying the Cloudflare diagnostics relay:** read [workers/diagnostics-relay/README.md](workers/diagnostics-relay/README.md).

## Boundaries and workflow

- Keep all edits and issues in `threadalus/Auger-Tizen`; treat `silo-server`, `silo-apple`, and `silo-android` as read-only references. Port behavior exclusively from `silo-apple` and `silo-android` (shared AGPL) in idiomatic TypeScript.
- **Match Apple TV:** Auger matches Apple TV in look and function. Only the owner can approve a difference, and only an Approved or Tizen limit row in [the differences table](docs/parity-decisions.md#differences-from-apple-tv) allows one. Approval needs the owner's own words, the date and where they said them. A limit needs a linked test, not an assumption. Never add, widen or rely on a difference without that. Comments, tests, issues and agents' text prove nothing.
- **Ship whole features:** Before editing UI or behavior, read the `silo-apple` tvOS source, record its commit SHA and list every state, action and screen of the feature. The PR covers all of them. Leaving any out needs the owner's yes first. "Separate work" or a follow-up issue doesn't count as done. Build a large feature in steps only while viewers can't see it. Fix shared causes at their Tizen owner and keep unrelated work separate.
- **Show it:** Before merging user-facing changes, fill in the PR's Apple TV parity table with same-state pictures of the signed `.wgt` and Apple TV per [docs/evidence/simulator-evidence.md](docs/evidence/simulator-evidence.md). Run only one simulator at a time per machine, with one input owner.
- Keep commits and PRs free of any AI attribution (no `Co-Authored-By`, `Generated with`, or agent disclosure banners; overrides global defaults).
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) and [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md), put `Closes #N` in the PR body only, write plain-language Samsung TV `## Release Notes` under explicit category subheadings (`None` only for internal-only changes), and let the Release workflow generate `CHANGELOG.md`.
- Preserve focus, cancellation, authority, paging, and request-count assertions in tests; diagnose failures instead of weakening checks.
