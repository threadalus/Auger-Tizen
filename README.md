# Auger

<img src="./app/icon.png" align="right" width="76" alt="Auger app icon on Samsung TV">

Auger is a free, independent Samsung TV app for [Silo](https://siloserver.org), a self-hosted media server.
Watch movies, series, and live channels from your Server on **Tizen 8.0 or later**.
Support for [Tizen 4.0 to 7.0](docs/tizen-platform.md#tizen-40-to-70) is experimental.

**[Install Auger](#install)** · [Connect to Silo](#connect-to-silo) · [Remote controls](#remote-controls) · [Troubleshooting](#troubleshooting)

![Auger Home with a selected episode above the Continue Watching row](./assets/readme/home.jpg)

## Install

You'll need a Silo Account and the address of a Server your TV can reach.
Check the installed Tizen version in Apps2Samsung. A software update can change which version your TV runs.

- **Tizen 8.0 and later** are supported. [Tests on a Samsung S95C running Tizen 9](docs/tizen-platform.md#hardware-validation-status) confirmed sign-in, browsing, Direct Play, resume, and seeking. Tizen 8.0 hardware remains unverified.
- **Tizen 4.0, 5.0, 5.5, 6.0, 6.5, and 7.0** are experimental. The [Apps2Samsung catalog](https://github.com/Apps2Samsung/tizen-community-packages/blob/main/packages/Artic0din__Auger-Tizen.json) lists 8.0+, but the package declares a 4.0 minimum. Sign-in and browsing passed in [desktop browser tests](docs/tizen-platform.md#tizen-40-to-70). Installation, launch, and playback on these TVs remain unverified.

### Install with Apps2Samsung (recommended)

1. [Get Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung#get-it) on a computer or phone on the same network as your TV.
2. [Enable Developer Mode on the TV](https://github.com/Apps2Samsung/Apps2Samsung#how-it-works). Open Apps2Samsung and select your TV.
3. In the community catalog, open **Media servers & players**, choose **Auger**, and select **Install**.
4. Sign in to Samsung when prompted. Apps2Samsung creates a certificate for your TV and signs the app. You'll sign in to Silo when you open Auger.

Update Auger from the catalog. Adding this repository as a custom source creates a duplicate **Unverified · Auger-Tizen** entry.
Remove the extra source in Apps2Samsung under **Settings → Installing → Your sources**.

### Update or change install methods

You can update in place with the same install method and signing certificate.
**Uninstall Auger first** in either of these cases. This clears Auger's data on the TV, so you'll need to sign in again.

- You're switching between Apps2Samsung and a local build in either direction. The signatures differ.
- You're upgrading from `0.1.0-beta.*`. The app ID changed to `AugerTv001.Auger`.

The [latest GitHub release](https://github.com/threadalus/Auger-Tizen/releases/latest) includes release notes, the TV package (`Auger.wgt`), and its checksum.
The public Tizen certificate doesn't include your TV's device ID. To install directly with Tizen Studio, [build and sign your own copy](#sign-package-and-release).

## Connect to Silo

1. Open Auger. Enter your Server's address, such as `https://media.example.com`, and choose **Connect**. Auger can't find local Servers automatically.
2. Scan the QR code with your phone, or open the displayed address on another device and enter the code. Approve the sign-in there. Some Servers also offer **Sign in with a password** on the TV.
3. Choose your Profile and enter its PIN if prompted. Each Profile has its own history and settings.
4. Open **Movies**, **Series**, or **Search**. Choose a title, then **Play** or **Resume**. Pick it up later in **Continue Watching** on Home.

Open the **Profile** icon in the top bar for **Settings** and **Change Account**. You can change Servers here too.
If your Household has more than one Profile, choose **Switch Profile** to change viewers.

![Series details with Play, version, audio, and subtitle choices above the season's episodes](./assets/readme/series-details.jpg)

## Remote controls

Use the arrows to move, the center button (**Select**) to choose, and **Back** to return.
Hold **Select** on a movie or episode to add it to your Watchlist or mark it watched.

### Movies and episodes

| Action | Samsung remote |
| --- | --- |
| Show controls | With controls hidden, press **Select** to show the timeline without pausing. |
| Pause or resume | Press **Play/Pause** or choose the on-screen play or pause button. |
| Skip back or ahead | With controls hidden, tap **Left** or **Right**. **Rewind** and **Fast Forward** also work. |
| Preview a position | Press **Select** on the timeline. Move **Left** or **Right**, then press **Select** to jump or **Back** to cancel. |
| Change tracks | From the timeline, press **Down**. Move right to **Audio** or **Subtitles** when available. |
| Open playback options | From the timeline, press **Down** and move right to **Playback** for **Stats** and **Sleep Timer**. Some titles also offer **Quality** and **Chapters**. |
| Stop watching | Press **Back** to close menus and hide controls, then **Back** to leave. **Stop** exits directly. |

### Live TV

If your Server allows Live TV for your Profile, open **Live**. Select a channel in **On Now** or a current program in **Guide** to watch.
Select a future program to read its details.

With channel controls hidden, press **Down** for the next channel, **Up** for the previous one, **Left** for the channel list, or **Right** for controls.
You can pause and resume a live stream. Only channels playing scheduled Library videos have a timeline for seeking.

## Find something to watch

- Filter a Library in **Browse** or explore **Collections**. Open **Calendar** to see what's airing this week.
- Highlight **For You** and wait for the menu to see **Watchlist**, **Favorites**, and **Recommendations**.
- Open your **Profile** for **History** and any **Notifications**. If you see **Requests**, you can ask for a missing movie or series and track it in **My Requests**.
- To try **Watch Party** on a compatible Server, turn it on under **Settings → General → Features**. It's experimental and off by default.

Auger doesn't support music or audiobook Libraries, voice search, or YouTube trailers.
See the [feature list](FEATURES.md) for supported features, limits, and comparisons with the Apple TV and Android TV apps.

### Screenshots

| New releases in Movies | Search results for Dune |
| --- | --- |
| ![Movie posters with the selected film's synopsis above](./assets/readme/movies.jpg) | ![Search results with filters for movies and series and a row of titles available to request](./assets/readme/search.jpg) |

## How it works

Auger needs a Server that supports Silo's version 2 interface (`/api/v2`) to read your Libraries and save progress.
The Server chooses how to send each video to Samsung's built-in player, AVPlay.

- **Direct Play** sends the original file.
- **Remux** repackages the video and audio without re-encoding them.
- **Transcode** converts the stream as you watch to meet the TV's limits, lower the bitrate, or add subtitles to the picture.

Full Remux and Transcode testing on a physical TV is still pending.
4K and HDR10 depend on the TV and playback settings. Samsung TVs don't support Dolby Vision.
Auger shows styled ASS subtitles as plain text unless the Server adds them to the video. Image-based subtitles always need that conversion.

## Troubleshooting

**Can't connect?** Open the Server address in a browser to check it. In Auger, leave off `/api/v2`.
Auger tries HTTPS first if you enter just the server name. Use **Advanced options** to set the port or choose HTTP.
Only accept unencrypted HTTP on a network you trust.

**"This server isn't ready"** means the Server administrator needs to finish setup in the web app. Then choose **Check again** on the TV.

**Video stalls or won't play?** Try the same title in the Silo web app.
In Auger, check **Settings → Playback → Connection speed** and **Maximum Bitrate**.
During playback, try a lower **Quality** if available.

**Audio or subtitles missing?** Check the selected tracks. For another subtitle language, try **Subtitles → Search Subtitles** when available.
For captions that appear too early or late, adjust **Subtitles → Delay**.

### Send a report

For playback problems, open **Playback → Stats** and note the playback method, audio format, subtitle mode, and warnings.
Open **Profile → Settings → Support & About** for the Auger and Silo Server versions and these reporting options.

- **Send Diagnostics Report** posts a redacted report to a **public GitHub issue** as soon as you choose a category. No GitHub account is required. Keep the reference number shown on the TV.
- **Share via QR Code** lets you review the report on your phone before sharing it.
- **Automatic Error Reports** is off by default. Turning it on sends eligible errors from **all Profiles on this TV** to public GitHub issues.

You can also [report a bug](https://github.com/threadalus/Auger-Tizen/issues/new?template=bug-report.yml).
Include steps, the TV model, software versions, install method, and relevant Stats.
[Remove private details](docs/reporting-bugs.md#privacy-before-posting) from logs and photos first.
Report [security issues privately](SECURITY.md).

## Build from source

With Node.js 26 or later, run these commands in the repository root.

```sh
npm ci
npm run build
```

The build puts [both versions of the app](docs/tizen-platform.md#tizen-40-to-70) in `dist/wgt/`.
The TV chooses one at launch. When `app/config.xml` has the placeholder version `0.0.1`, the build uses the checked-out `vX.Y.Z` release tag if present.
You need a running Silo Server to try sign-in, browsing, and playback.

### Test

```sh
npx playwright install chromium
npm test
```

The suite runs strict type checks, the production build, native tests, and Playwright screen tests.
See the [test guide](test/README.md) and [Samsung simulator instructions](docs/evidence/simulator-evidence.md).
A simulator can't verify playback or remote behavior on a physical TV.

### Sign, package, and release

Install the Tizen Studio Web CLI and add `tizen` to your path.
In Certificate Manager, create a Samsung author and distributor certificate profile for your TV's device ID (DUID).
Keep certificates, profile files, and passwords out of Git.

```sh
export TIZEN_SECURITY_PROFILE="YourProfileName"
./scripts/build-wgt.sh
```

The script builds and signs `dist/Auger.wgt`. Install it on your TV in Developer Mode with Tizen Studio Device Manager.
To reproduce a release, follow the [instructions for building from a release tag](docs/releasing.md#sideloading-a-build).
The [release guide](docs/releasing.md) covers versioning, public signing, and publishing.

## Contributing

Search [existing issues](https://github.com/threadalus/Auger-Tizen/issues) first.
A clear [bug report](docs/reporting-bugs.md) is the most helpful contribution. Pull requests need an accompanying issue.
Report Server and API problems to [silo-server](https://github.com/Silo-Server/silo-server/issues/new/choose).

Read [Contributing](CONTRIBUTING.md) for validation and pull request requirements, [repository guidelines](AGENTS.md) for platform rules, and the [glossary](GLOSSARY.md) for Silo terms.

## Credits

Auger's interface follows Silo's [Skyline design guide](https://github.com/Silo-Server/silo-apple/blob/main/docs/skyline-design-guide.md).
Contributors adapt TV behavior from [silo-apple](https://github.com/Silo-Server/silo-apple) and check it against [silo-android](https://github.com/Silo-Server/silo-android).

## License and trademarks

Auger is open source under [AGPL-3.0-or-later](LICENSE).
The [section 7 permission](PLATFORM-EXCEPTION.md) allows combining it with platform libraries and SDKs.
Third-party code and fonts retain their [own licenses](THIRD_PARTY_NOTICES.md).

Silo and the Silo logo are trademarks of Silo Media L.L.C., which does not make, endorse, or sponsor Auger.
Auger is independent of Silo Media L.L.C. and has its [own name, mark, and wordmark](TRADEMARK.md).
Samsung, Tizen, Apple TV, TMDB, and other marks belong to their respective owners.

## Support me

You can support independent development of Auger on [Buy Me a Coffee](https://buymeacoffee.com/plaintextlab).
