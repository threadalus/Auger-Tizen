# Repository guidelines

Auger is a third-party Samsung TV client for Silo. It targets Tizen 8.0+ (Chromium 108); a second, lowered bundle in the same package serves [Tizen 4.0 to 7.0](docs/tizen-platform.md#tizen-40-to-70).

## Context pointers

- **Tizen hardware, AVPlay, Chromium 108, focus-fetch exceptions, or Samsung remote quirks:** read [docs/tizen-platform.md](docs/tizen-platform.md).
- **Deliberate Apple TV divergences, owner layout decisions, or `/api/v2` mutation/contract edges:** read [docs/parity-decisions.md](docs/parity-decisions.md).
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
- Before editing UI or behavior, read the affected `silo-apple` tvOS source (recording its commit SHA), compare all states, and fix shared causes at their Tizen owner.
- Before merging user-facing parity changes, demonstrate same-state Apple TV and signed `.wgt` Samsung parity per [docs/evidence/simulator-evidence.md](docs/evidence/simulator-evidence.md). Run at most one Apple TV simulator and one Samsung TV simulator concurrently with one input owner each.
- Keep commits and PRs free of any AI attribution (no `Co-Authored-By`, `Generated with`, or agent disclosure banners; overrides global defaults).
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) and [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md), put `Closes #N` in the PR body only, write plain-language Samsung TV `## Release Notes` under explicit category subheadings (`None` only for internal-only changes), and let the Release workflow generate `CHANGELOG.md`.
- Preserve focus, cancellation, authority, paging, and request-count assertions in tests; diagnose failures instead of weakening checks.
