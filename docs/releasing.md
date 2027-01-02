# Releasing

User-facing changes that land on `main` go out together, up to four times a day, as one GitHub Release with a signed `Auger.wgt`.
Auger ships through [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung) and by sideloading.

## When releases go out

Merging to `main` never publishes by itself.
The **Release** workflow (`.github/workflows/release.yml`) runs at **5:17 am, 11:17 am, 5:17 pm and 11:17 pm Melbourne time**, all year, through daylight saving.
GitHub can start a scheduled run late or drop one. The next run then takes everything that was waiting.
To change the times, edit the one `cron` line in that file.

Each run publishes one release with everything merged since the last one, only when all of these hold:

- [Publishing is on](#holding-releases).
- Every check the `main` ruleset requires passed on the exact commit being released. If one failed or is still running, nothing publishes, the run fails, and the next run tries again.
- At least one waiting change is user-facing: a `feat`, `fix`, `perf`, `revert` or breaking commit whose pull request does not say `None` under `## Release Notes`. Internal changes go out with the next release.

Runs never overlap, and a commit that is already released never releases again, so repeated runs are safe.

### Urgent fixes

An urgent fix is a crash, sign-in or playback not working, data loss, or a security problem. Everything else waits for the next scheduled run.

1. Merge the fix and wait for the required checks to pass on `main`.
2. Run `gh workflow run release.yml --ref main`, or open **Actions > Release > Run workflow** and leave the defaults.

The release also includes everything else waiting on `main`.

### Holding releases

The `PUBLISH_RELEASES` repository variable is the switch for every scheduled, urgent and retried run. Only the repository owner changes it.

- Publish: `gh variable set PUBLISH_RELEASES --body on`
- Hold: `gh variable set PUBLISH_RELEASES --body off`

Anything except `on`, including no variable, holds. A held run shows as skipped, and its changes wait.
A run that is already building checks the switch again before it publishes. A release that is publishing at that moment still finishes.

### Agents and automatic issue builds

Merge as usual and stop there: a merged change is done without a release, so do not wait for one.
Start a release only for an urgent fix as defined above, and say so in the pull request.
Never change `PUBLISH_RELEASES`, force a bump or set a version unless the owner asks.

## Versions and tags

`scripts/release-version.py` reads the Conventional Commit messages since the latest published release (or tester tag) and picks the bump:

| Commits since the latest release | Bump |
| --- | --- |
| `feat!:`, `fix(ui)!:` or any type with `!`, or a body line starting `BREAKING CHANGE:` | major from `1.0.0` onward (`1.4.2` to `2.0.0`), or minor while on `0.x` (`0.10.0` to `0.11.0`) |
| `feat` | minor (`1.4.2` to `1.5.0`) |
| `fix`, `perf`, `revert`, or a `Revert "..."` subject | patch (`1.4.2` to `1.4.3`) |
| only `docs`, `chore`, `ci`, `test`, `refactor`, `style`, `build` or merge commits | no release |

The largest bump wins.
When the workflow releases, it writes `X.Y.Z` into `app/config.xml` and signs the `.wgt` with the Tizen SDK public distributor certificate (no personal Samsung TV certificates or DUIDs).
It then reserves the `vX.Y.Z` tag on the commit, publishes the release on that tag, and commits the release notes to `CHANGELOG.md` on `main`.
A commit that is already at or behind the latest published `vX.Y.Z` release never releases again, so re-runs are safe.

Only tags with a published GitHub Release count as released.
If a run stops after reserving its tag, the next run on that commit publishes the same version (`bump=recover`).
A run on a newer commit picks a version past the unpublished tag, and its notes still cover every commit since the last published release.

Tizen limits widget versions to `[0-255].[0-255].[0-65535]` without leading zeroes, and both `scripts/release-version.py` and `scripts/ci/set-wgt-version.sh` refuse a version outside that range.

A pre-release tag (`vX.Y.Z-rc.N`) has lower SemVer precedence than `vX.Y.Z`, so the first release after `v0.11.0-rc.1` graduates to `v0.11.0` unless the commits require a larger bump.
Build metadata (`+...`) is ignored when comparing version precedence.

### Running a release by hand

Open **Actions**, select **Release**, and run it on `main`.
The same switch and required checks apply.

- `bump: auto` releases only when a user-facing change is waiting, as above.
- `bump: patch`, `minor` or `major` forces that bump from the latest tag (use `bump: major` or `version: 1.0.0` to graduate from `0.x` to `1.0.0`).
- `version: X.Y.Z` releases exactly that version, which must be newer than the latest tag (or match an unpublished `vX.Y.Z` tag already on the target commit to recover it).

No mode releases a commit that is already released.

If a run fails, use **Re-run failed jobs**.
The publish step refreshes every asset and release notes on any leftover draft, skips tags that are already published, refuses a tag that points at another commit, and never demotes a newer Latest release.

## Release artifacts

Each release carries five files:

- `Auger.wgt`, the signed package, with `<widget version="X.Y.Z">` in its `config.xml`.
- `Auger.wgt.sha256`, its checksum.
- `Auger-update.bin`, the scripts, styles and languages an installed Auger downloads.
- `Auger-update.legacy.bin`, the same for Tizen 5.0 to 7.0, uncompressed because their browsers cannot unpack gzip.
- `Auger-update.json`, the signed version, and the size and SHA-256 of both.

Every release is marked Latest, so `https://github.com/threadalus/Auger-Tizen/releases/latest/download/Auger.wgt` always serves the newest build.

## Release notes and the changelog

`scripts/generate-changelog.py` writes two records of each release from the commits since the previous release.

The GitHub Release body is for people who use Auger.
For each commit, the Release workflow reads the merged pull request named by its `(#123)` suffix and uses that pull request's `## Release Notes` (or `## Release note`) section.
`CI Scripts and Guards` runs `scripts/generate-changelog.py check-pr` against the pull request's effective squash commit (`--base-sha` and `--head-sha`) so every `feat`, `fix`, `perf`, `revert`, or breaking pull request includes a populated `## Release Notes` section with explicit category subheadings (`### Breaking Changes`, `### New`, `### Improved`, `### Security`, or `### Fixed`, plus optional `### Highlights`) matching its SemVer bump (`### Breaking Changes` on and only on breaking PRs, `### New` or `### Improved` on `feat`, `### Improved` without `### New` on `perf`, `### Fixed` or `### Security` without `### New` on `fix` and `revert`, and `None` only on internal-only fixes or non-releasing PRs) without raw `#123` references or Conventional Commit prefixes.
That section can hold `### Highlights`, `### Breaking Changes`, `### New`, `### Improved`, `### Security`, and `### Fixed` subheadings.
Text outside a subheading goes to the section the commit type implies, or to Improved for an internal commit type.
`None`, `N/A`, or `No user-visible changes` leaves the pull request out, unless the commit is breaking.
A pull request without that section falls back to a legacy `Release note:` line, then to the commit itself.
A pull request the workflow cannot read also falls back to its commit, so a GitHub API failure never blocks a release.
The body opens with `Released: YYYY-MM-DD`, then Breaking Changes, Highlights, New, Improved, Security, and Fixed, without emojis.
It ends with links to `CHANGELOG.md` and [Reporting bugs](reporting-bugs.md).

`CHANGELOG.md` is the full technical record, written from all non-bot commits in the release range without emojis.
Each bullet links its pull request (`#123`) and short commit SHA (`a1b2c3d4`) and groups commits by technical category:

| Section | Commits |
| --- | --- |
| Breaking Changes | any type with `!`, or a `BREAKING CHANGE:` footer, whose text it uses when present |
| Features | `feat` |
| Performance | `perf` |
| Security | `fix` with the `security` or `sec` scope, or a subject naming a vulnerability, CVE, or secret leak |
| Fixes | `fix` (including internal scopes), `revert`, or a `Revert "..."` subject |
| Refactors & Maintenance | `refactor`, `chore`, `build`, `style` |
| Tests | `test` |
| Documentation | `docs` (excluding automated `docs(changelog): record vX.Y.Z release notes` commits) |
| CI | `ci` |
| Other Changes | other non-merge commits |

It leaves out only automated `docs(changelog): record vX.Y.Z release notes` commits and merge commits unless they are breaking.
A release with no commits in range reads `General maintenance and stability improvements.`

The Release workflow uses the user-facing notes as the GitHub Release body.
After publishing, a separate **Update CHANGELOG.md on main** job inserts `## [X.Y.Z] - YYYY-MM-DD` in descending version order below `<!-- changelog:releases -->` in `CHANGELOG.md` and pushes the `docs(changelog): record vX.Y.Z release notes` commit directly to `main` (retrying on concurrent pushes).
It pushes with the `CHANGELOG_DEPLOY_KEY` write deploy key, a secret of the `changelog` environment that only `main` can deploy to, the only actor besides repository admins that bypasses the `main` ruleset, and marks the commit `[skip ci]` so it never starts Tizen Builds.
A changelog that already has the version stays unchanged.
If the changelog job fails after the release is published, use **Re-run failed jobs** to retry only the changelog update, or add the section locally with:

```sh
python3 scripts/generate-changelog.py update --file CHANGELOG.md --version X.Y.Z --from vPREVIOUS --to vX.Y.Z
```

Preview the GitHub Release body locally with `python3 scripts/generate-changelog.py release --version X.Y.Z --from <tag>`, adding `--pr-notes-file PR.json` (`{"123": "<pull request body>"}`) to include pull request notes.
`.github/release.yml` groups only the notes from GitHub's **Generate release notes** button.

## Installing and updating with Apps2Samsung

Auger is listed in the [Apps2Samsung community catalog](https://github.com/Apps2Samsung/tizen-community-packages/blob/main/packages/threadalus__Auger-Tizen.json), which automatically tracks each new `vX.Y.Z` GitHub Release.

1. Open Apps2Samsung and find **Auger** under **Media servers & players**.
2. Install Auger directly from the catalog.
   Apps2Samsung re-signs the `.wgt` with your own Samsung certificate, so it installs straight onto your TV.
3. Update with one click.
   Every release raises `X.Y.Z` in `app/config.xml`, so Apps2Samsung's updater sees every release.

Do not add `github.com/threadalus/Auger-Tizen` as a custom source unless you are testing an unlisted build.
Adding it alongside the community catalog creates a duplicate `Unverified · Auger-Tizen` entry, which can be removed in Apps2Samsung under **Settings > Installing > Your sources**.

Upgrading from a `0.1.0-beta.*` build requires uninstalling the older build first, because the package ID is now `AugerTv001.Auger` and Tizen treats a new package ID as a separate app.
Uninstalling removes saved sign-in data, so you sign in again once; subsequent builds with `AugerTv001.Auger` update in place within the same install method (Apps2Samsung or sideloading).

## The update notice

Auger asks GitHub for the latest release once per launch, after Home loads, and offers it there.

- **Update** installs it [inside the app](#in-app-updates) and restarts Auger.
- When the release cannot be installed that way, **Update** opens Auger's page in [TV-Store](https://github.com/Apps2Samsung/TV-Store/blob/main/docs/other-apps.md). If TV-Store is missing or refuses, the notice explains the other ways to update. If TV-Store is already open, it can come forward without changing page (seen with 0.3.48 on the S95C).
- **Not Now** or Back hides that version for good and any later version for seven days, because several releases can ship in one day.
- A release is offered once it is six hours old, so the Apps2Samsung catalog, which syncs every two hours, has it.
- **Check for Updates** in Settings, under Support & About, asks whenever it is pressed. It ignores **Not Now** and the six-hour wait, so on a TV that updates through TV-Store it can offer a release the catalog does not have yet.
- At launch, nothing shows during playback, when the check fails, or in an untagged build (`0.0.1`).

The requests carry no account, server or device details. GitHub sees the TV's public IP address and browser user agent.

## In-app updates

Samsung allows package installs only for platform-signed apps, so Auger updates its own code instead.
`src/appUpdate.ts` downloads `Auger-update.bin` or `Auger-update.legacy.bin`, checks it against the signed `Auger-update.json`, and saves it in the app's private folder. `app/boot.js` runs that copy from the next start.

- **What needs a new package:** anything in `app/` (permissions, `boot.js`, `index.html`, images, fonts). `scripts/update-shell.ts` hashes that folder, and a TV whose hash differs opens TV-Store instead. Changing `app/` costs every TV one package update.
- **Which TVs:** Tizen 5.0 and later. Tizen 4.0 cannot write files this way, so it uses TV-Store. So does any TV that fails to save an update.
- **When a TV software update crosses Tizen 8.0**, the TV needs the other bundle, so Auger drops the saved copy and runs the installed package.
- **If an update breaks:** an error before the first screen, or three starts that never reach it, returns to the installed package and never tries that version again. A break after the first screen needs a newer release or a reinstall.
- **Installing any package**, newer or older, replaces a saved update.

### The signing key

A TV runs only updates signed by the key in `src/updateKey.ts`.
The private half is the `UPDATE_SIGNING_KEY` secret of the `app-update` environment, which only `main` can deploy to. The maintainer keeps an offline copy.
Only the **Sign the in-app update** job reads it, and that job installs no packages.

To replace the key, because it leaked or was lost:

1. Create one with `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out key.pem`.
2. Put `openssl pkey -in key.pem -pubout -outform DER | base64` in `src/updateKey.ts`, `key.pem` in the secret, and a copy offline.
3. Release. Installed TVs refuse the new key, so everyone needs that release as a package.

If it leaked, delete the secret first and tell people to install the new package.

## Sideloading a build

Public GitHub Releases use the Tizen SDK public distributor certificate so no personal TV DUID is embedded in public artifacts.
To sideload directly onto a Samsung TV in Developer Mode, build and sign locally with your own Samsung certificate profile:

1. Create a Samsung author and distributor certificate profile in Tizen Studio Certificate Manager for your TV's DUID.
2. Clone the release tag into a temporary directory (`git clone --depth 1 --branch vX.Y.Z https://github.com/threadalus/Auger-Tizen.git auger-release && cd auger-release`), install dependencies (`npm ci`), and stamp its version into `app/config.xml`: `scripts/ci/set-wgt-version.sh X.Y.Z` (required on `v0.11.0` and earlier; newer tags also stamp `dist/wgt/config.xml` automatically during `npm run build`).
3. Package locally: `export TIZEN_SECURITY_PROFILE="YourProfileName" && ./scripts/build-wgt.sh`.
4. Install through Tizen Studio Device Manager or run `tizen install -n dist/Auger.wgt -t <device>`, then delete the temporary `auger-release` directory when done.

## Switching between Apps2Samsung and a sideloaded build

Apps2Samsung and a local Tizen Studio profile sign with different certificates.
Uninstall Auger before switching in either direction.
Uninstalling clears the app's data, so you sign in again afterwards.
