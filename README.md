# Auger

Watch movies, series, and live channels from your self-hosted
[Silo](https://siloserver.org) Server on a Samsung TV. Browse your Libraries,
add titles to your Watchlist, and pick up an episode where you left off.

Auger is free and open source. It runs on **Tizen 4.0 or later**, with
[experimental support](#install) below 8.0. Auger is an independent project with
no affiliation with Silo Media L.L.C.

**[Install Auger](#install)** · [Connect to Silo](#connect-to-silo) ·
[Remote controls](#remote-controls) · [Troubleshooting](#troubleshooting)

![Auger Home with an episode selected above the Continue Watching row](./assets/readme/home.jpg)

## Install

You'll need a Silo Account, the address of a Server your TV can reach, and a
Samsung TV running Tizen 4.0 or later. Check the installed Tizen version in
Apps2Samsung. It can change with a TV software update.

- **Tizen 8.0 and later** use the modern app.
  [Hardware tests on a Samsung S95C running Tizen 9](docs/tizen-platform.md#hardware-validation-status)
  covered sign-in, browsing, Direct Play, resume, seeking, and about five
  minutes of live TV. Tizen 8.0 hardware and the TV keyboard remain unverified.
- **Tizen 4.0 to 7.0** support is
  [experimental](docs/tizen-platform.md#tizen-40-to-70), as the
  [community catalog](https://github.com/Apps2Samsung/tizen-community-packages/blob/main/packages/threadalus__Auger-Tizen.json)
  notes. Since
  [v1.14.0](https://github.com/threadalus/Auger-Tizen/releases/tag/v1.14.0), the
  package accepts 4.0 and later. Sign-in and browsing passed desktop browser
  tests. Installation and playback on these TVs remain unverified.

### Install with Apps2Samsung (recommended)

1. [Get Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung#get-it) on a
   computer or phone on the same network as your TV.
2. [Enable Developer Mode on the TV](https://github.com/Apps2Samsung/Apps2Samsung#how-it-works).
   Open Apps2Samsung and select your TV.
3. In the community catalog, choose **Media servers & players → Auger →
   Install**.
4. Sign in to Samsung when prompted. Apps2Samsung creates a certificate for your
   TV and signs the app.

Use the catalog for updates. Don't add this repository as a custom source. That
creates a duplicate **Unverified · Auger-Tizen** entry. Remove the extra source
under **Settings → Installing → Your sources**.

### Update or change install methods

Auger tells you at launch when a new version is out. To look yourself, open
**Settings → Support & About → Check for Updates**. On Tizen 5.0 and later,
**Update** installs it and restarts Auger. On Tizen 4.0, or when a release needs
a new package, it opens [TV-Store](https://github.com/Apps2Samsung/TV-Store) if
it's on your TV. Otherwise, update the same way you installed Auger.

Updates install in place with the same method and certificate. **Uninstall Auger
first** when switching between Apps2Samsung and a locally signed build, or
upgrading from `0.1.0-beta.*` to the new app ID `AugerTv001.Auger`. Uninstalling
clears local data, so you'll sign in again.

The [latest release](https://github.com/threadalus/Auger-Tizen/releases/latest)
includes `Auger.wgt`, its checksum, and release notes. The public certificate
doesn't include your TV's device ID. To install directly with Tizen Studio,
[sign your own build](#sign-package-and-release).

## Connect to Silo

Auger can't discover a Server on the local network or pair automatically with a
nearby phone. Ask your Server administrator for the address if you need it.

1. Enter the Server address, such as `https://media.example.com`, and choose
   **Connect**. Auger tries HTTPS first for a bare name. Open **Advanced
   options** to set a port or choose HTTP. Use HTTP only on a trusted network.
2. On your phone, scan the QR code or visit the address shown on the TV and
   enter the eight-digit code. Approve the sign-in on your phone. If your Server
   allows it, you can also choose **Sign in with a password** on the TV.
3. When **Who's Watching** appears, choose a Profile from your Household and
   enter its PIN if prompted. Auger can open a single Profile without a PIN
   automatically. Each Profile has its own watch history and settings.
4. Open **Movies**, **Series**, or **Search**. Choose **Play** or **Resume** on
   a movie, or select an available episode in a season to start it. Find it
   again on Home under **Continue Watching**.

Open **Profile** in the top bar and choose **Switch Profile** if your Household
has more than one. With one Profile, **Add Profile** appears if your Account
allows more. Choose **Change Account** to select another Account, switch Servers,
or **Add server**.

![Series details with playback, audio, and subtitle choices above the season's episodes](./assets/readme/series-details.jpg)

## Remote controls

Use the arrows to move, the center button (**Select**) to choose, and **Back**
to return. Hold **Select** on a movie or episode card for actions such as **Add
to Watchlist** or **Mark Watched**.

### Movies and episodes

- **Show controls.** Press **Up**, **Down** or **Select** to start on
  **Play/Pause**. If a skip or buffering prompt is showing, **Select** answers
  it. Press **Up** from **Play/Pause** to reach the timeline.
- **Play or pause.** Press **Play/Pause**, or use separate **Play** and
  **Pause** buttons if your remote has them.
- **Skip or seek.** Use **Rewind** or **Fast Forward**, or tap **Left** or
  **Right** with controls hidden to skip by your Profile's seek interval.
  Hold either arrow to start continuous seeking. After releasing the arrow,
  press **Select** to jump to the preview or **Back** to cancel. To scrub with
  the controls visible, press **Select** on the timeline, move left or right,
  and press **Select** again.
- **Change tracks.** From **Play/Pause**, move right to **Audio** or **Subtitles**.
- **Open playback options.** Choose **Playback** on the same row for **Info**,
  **Stats** and **Sleep Timer**. Depending on the stream, you can also change
  **Quality** or **Speed**, or jump to a chapter.
- **Stop watching.** While the video is playing, **Back** closes menus and hides
  controls before leaving the player. **Stop** exits directly.

### Live TV

If your Profile has channel access, open **Live**. Choose a channel in **On
Now** or a current program in **Guide** to watch. Select a future program to
read its details.

- **Change channels.** Press **Channel Up** for the next channel or **Channel
  Down** for the previous one. Double-press **Play/Pause** to return to the
  last channel you watched.
- **Choose a channel.** Hold **Up** or **Down** for half a second to open
  **Channels**, even while tuning. With controls hidden, **Left** also opens
  the list. Move up or down and press **Select** to tune in.
- **Show controls.** Tap **Up**, **Down**, **Right** or **Select** with
  controls hidden to start on **Play/Pause**. Live streams can pause and resume.
  Scheduled videos from a Library also have **Playback → Stats** and a
  timeline for seeking.

## Find something to watch

- Filter a Library in **Browse**, explore curated or personal **Collections**,
  find franchise films in **Box Sets**, or check **Calendar** for upcoming
  episodes.
- Highlight **For You** to open **Watchlist**, **Favorites**, and
  **Recommendations**.
- Open **Profile** for **History** and **Notifications**. If **Requests** is
  available, ask for a movie or series and follow it in **My Requests**.
- Resume a title from **Continue Watching**. If your Profile splits out
  **Next Up**, that Home row shows the next unwatched episodes. In the player,
  **Up Next** shows what you can play after the current title. Other
  playable titles appear in its **On Deck** row.
- Try **Watch Party** on a compatible Server under **Settings → General →
  Features**. It's experimental and off by default.

Auger doesn't support music or audiobook Libraries, voice search, or YouTube
trailers. The [feature list](FEATURES.md) compares Auger with Silo's Apple TV
and Android TV apps.

### Screenshots

| New releases in Movies | Search results for Dune |
| --- | --- |
| ![Movies](assets/readme/movies.jpg) | ![Search](assets/readme/search.jpg) |

## How it works

Auger uses Silo's `/api/v2` interface to read your Libraries and save progress.
Your Server chooses how to send each video to Samsung's built-in player, AVPlay.

- **Direct Play** sends the original file.
- **Remux** repackages the existing video and audio without re-encoding them.
- **Transcode** converts the stream as you watch to match the TV's capabilities,
  lower the bitrate, or add subtitles to the picture.

Full Remux and Transcode testing on a physical TV is still pending. 4K and HDR10
depend on the TV and playback settings. Samsung TVs don't support Dolby Vision.
Auger displays styled ASS subtitles as plain text unless the Server adds them to
the video. Image-based subtitles always need that conversion.

## Troubleshooting

**TV missing from Apps2Samsung?** Check that both devices are on the same
network. In Developer Mode on the TV, set **Host PC IP** to the address of the
device running Apps2Samsung. Restart the TV after changing it.

**Can't connect?** Open the Server address in a browser on the same network. On
the TV, leave off `/api/v2` and check the port under **Advanced options**.

**“This server isn't ready”** means the administrator needs to finish setup in
the Silo web app. Once that's done, choose **Check again** on the TV.

**Slow menus?** Turn on **Settings → General → Performance Mode** to reduce
background artwork and animations outside the player.

**Video stalls or won't play?** Try the same title in the web app. Check
**Settings → Playback → Connection speed** and **Maximum Bitrate**. Try a lower
**Quality** during playback if available.

**No sound?** Open **Audio** and try another track. Auger can't decode DTS
directly. Choose an AAC or Dolby Digital track if available, or check whether
the Server can convert the audio.

**Missing or mistimed subtitles?** Check the selected track. Try **Subtitles →
Search Subtitles** for another language or **Subtitles → Delay** to adjust
timing.

### Send a report

For movie, episode, or scheduled program playback problems, tap **Up** to
show the controls, then move right to open **Playback → Stats**. Note the
playback method, audio format, subtitle mode, and warnings.

Exit playback and open **Profile → Settings → Support & About** before starting
another title. You can find the app and Server versions and send a report there.

- **Share via QR Code** lets you review the report on your phone before sharing
  it.
- **Send Diagnostics Report** posts a redacted report to a **public GitHub
  issue** when you choose a category. No GitHub account is required. Keep the
  reference number.
- **Automatic Error Reports** is off by default. Enabling it sends eligible
  errors from **all Profiles on this TV** to public GitHub issues.

You can also
[report a bug](https://github.com/threadalus/Auger-Tizen/issues/new?template=bug-report.yml)
with steps, TV model, software versions, install method, and relevant Stats.
Without a GitHub account, share the same details in the Auger thread on
[Silo Discord](https://discord.gg/siloserver). If the problem also happens in
the Silo web app, it usually belongs in the
[Silo Server issue tracker](https://github.com/Silo-Server/silo-server/issues/new/choose).
[Remove private details](docs/reporting-bugs.md#privacy-before-posting) from
logs and photos. Report [security issues privately](SECURITY.md).

## Build from source

Install Node.js 26 or later. From the repository root, run

```sh
npm ci
npm run build
```

The build puts [both Tizen bundles](docs/tizen-platform.md#tizen-40-to-70) in
`dist/wgt/`. The TV chooses one at launch. Live sign-in, browsing, and playback
require a running Silo Server.

### Test

```sh
npx playwright install chromium
npm test
```

The suite runs strict type checks, the production build, native tests, and
Playwright screen tests. See the [test guide](test/README.md) and
[simulator instructions](docs/evidence/simulator-evidence.md) for coverage and
hardware limits.

### Sign, package, and release

Install the Tizen Studio Web CLI and add `tizen` to your path. In Certificate
Manager, create a Samsung author and distributor certificate profile for your
TV's device ID (DUID). Keep certificates, profiles, and passwords out of Git.

```sh
export TIZEN_SECURITY_PROFILE="MyTV"
./scripts/build-wgt.sh
```

Replace `MyTV` with your profile name. Install the signed `dist/Auger.wgt` on
your TV in Developer Mode using Tizen Studio Device Manager. The
[release guide](docs/releasing.md#sideloading-a-build) covers building from a
release tag, versioning, and signing.

## Contributing

Search [existing issues](https://github.com/threadalus/Auger-Tizen/issues)
first. A clear [bug report](docs/reporting-bugs.md) is the most helpful
contribution. Pull requests need an accompanying issue. Report Server and API
problems to
[silo-server](https://github.com/Silo-Server/silo-server/issues/new/choose).

Read [Contributing](CONTRIBUTING.md) for validation and pull request
requirements, [repository guidelines](AGENTS.md) for platform rules, and the
[glossary](GLOSSARY.md) for Silo terms.

## Credits

Auger follows Silo's
[Skyline design guide](https://github.com/Silo-Server/silo-apple/blob/main/docs/skyline-design-guide.md).
Contributors adapt TV behavior from
[silo-apple](https://github.com/Silo-Server/silo-apple) and check it against
[silo-android](https://github.com/Silo-Server/silo-android).

## License and trademarks

Auger is open source under [AGPL-3.0-or-later](LICENSE) with the
[Platform Library Exception](PLATFORM-EXCEPTION.md) under section 7 for platform
libraries and SDKs. Third-party code and fonts retain their
[own licenses](THIRD_PARTY_NOTICES.md).

The [Auger mark and wordmark](TRADEMARK.md) belong to this project. Silo and the
Silo logo are trademarks of Silo Media L.L.C., which does not make or endorse
Auger. Samsung, Tizen, Apple TV, TMDB, and other marks belong to their
respective owners.

## Support me

You can support independent development of Auger on
[Buy Me a Coffee](https://buymeacoffee.com/plaintextlab).
