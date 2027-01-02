# Samsung Tizen Platform Constraints

Hardware, AVPlay, Chromium 108, and Samsung remote facts that cannot be inferred from TypeScript types or desktop Playwright runs. Validate capabilities against target hardware (Samsung S95C baseline), never model year (older TVs receive Tizen OS upgrades).

## AVPlay and HLS quirks (S95C Tizen 9.0 empirical findings)

- **`#EXT-X-DEFINE` and HLS subtitle renditions freeze JS until Tizen kills the app (#650, #314, 29 Nov 2026):**
  - Samsung General Specifications mark `#EXT-X-DEFINE` unsupported; passing a playlist containing `#EXT-X-DEFINE` or `{$` to `prepareAsync` freezes the web view until closed. `NativeHttp.playlistHeads` pre-scans 64 KiB to fail fast.
  - A multivariant HLS master with ~47 subtitle renditions (even without `#EXT-X-DEFINE`) froze the page after fetching only `master.m3u8`; even a single subtitle rendition errored after ~2 s of segments. Keep HLS subtitle renditions excluded from `CLIENT_FEATURES`.
  - Long copy remuxes without subtitle renditions (`EVENT` media playlist as `master.m3u8`) played reliably past 10:55 across skips with app-drawn caption overlays.
- **Stream auth and HTTP surface:** AVPlay cannot attach custom HTTP headers (`COOKIE` and `USER_AGENT` are the only request-shaping properties; `HttpHeader` is PlayReady-only). Same-origin stream and subtitle URLs pass `token=<access>` in the query string (still a server Gate C candidate).
- **Subtitle limitations:** AVPlay has no general font/color/background styling API, `setExternalSubtitlePath` needs local filesystem write privileges, `setSelectTrack("TEXT", i)` selects only one track (so secondary subtitles work only when the app draws the primary), and S95C ignores `setSubtitlePosition` on AVPlay-drawn text (#538), so `original_http` sets `embedded_text: false`. Samsung TVs expose no OS caption-appearance API.
- **Playback speed and aspect:** `setSpeed` accepts integer rates only (`1×`, `2×`) on `http_progressive` (unsupported on HLS); Watch Party therefore keeps `CORRECTS_BY_RATE = false`. `Fill` aspect is omitted because `PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO` does not match Apple TV's crop-to-fill.
- **Lifecycle and duration:** `restoreAsync` is invalid in `READY` (resume prepared pipelines via `play`/`pause` and pass `bPrepare=false` to avoid blocking/black frames). `setSelectTrack` requires `PLAYING` for `AUDIO` and accepts `PLAYING` or `PAUSED` for `TEXT`. AVPlay can play slightly past `plan.durationSeconds`, so Up Next keeps the end window open past reported duration.
- **Stills from the playing video (not yet tested on a TV):** Samsung's [AVPlay reference](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/avplay-api.html), read on 2 January 2027, has no call, callback or property that returns a picture or buffered video. `onbufferingprogress` gives a percentage, `setVideoStillMode` only freezes the screen and `setVideoRoi` is for signage. Seek previews therefore use only the Server's pictures. [This TV test](#avplay-stills-test) decides whether that is a Tizen limit.
- **Stats and telemetry (21 Nov S95C / AVPlay 7.0 probe, #556):** `getStreamingProperty("CURRENT_BANDWIDTH")` returned positive bps on Direct Play MKV; `AVAILABLE_BITRATE` and `extra_info` `Bit_rate` stayed `"0"`. `getCodecInfo()` / `getVideoSize()` require Tizen 10.0. Tizen 9.0 exposes no buffered-end, byte-count, dropped-frame, or A/V sync getters — omit unavailable Stats rows rather than estimating them.
- **Video plane compositing:** AVPlay renders beneath the web layer, so CSS `backdrop-filter` cannot blur underlying video.
- **HDR and codecs:** `webapis.avinfo.isHdrTvSupport()` returns one unprivileged boolean (no HDR10+/HLG/Dolby Vision discrimination); Samsung TVs lack Dolby Vision; UHD H.264 caps at Level 5.1 (4K30); AVPlay lacks dynamic-range management (`client_managed_dynamic_range_v1` stays unset); Tizen 7.0+ lacks TrueHD and DTS. Empirical S95C check (#985): `QCQS95` (`23_PTM_QD_T09`, listed in Samsung's spec table as `23TV_PREMIUM3` HEVC Main only) direct-plays 10-bit HEVC cleanly, contradicting Samsung's published table; keep `bit_depths: [8, 10]` unless a specific model fails on hardware.
- **AVPlay-excluded settings rationale:** Seek Cache (`PREBUFFER_MODE` is start-only and `seekTo` flushes), Buffer Ahead (`setBufferingParam` is IDLE-only ≥4 s), Deinterlacing (`ScanType` is read-only), Lossless/Atmos/DTS:X (`tvaudiocontrol.getOutputMode()` cannot attest lossless sink, no TrueHD/DTS), Dolby Vision (unsupported hardware).
- **Theme music handoff:** AVPlay is single-instance (video-owned), so Details theme music uses `<audio>` and must `pause()`, clear `src`, and `load()` before AVPlay opens to release the hardware audio decoder (S95C verified for mp3 only, muted; other codecs unverified).
- **Background services / MSE rejected (#314):** Tizen kills `<tizen:service>` after 5 min and crashes playback on TVs without service support; `hls.js` rejects E-AC-3 in MPEG-TS and `default-src *` excludes `blob:` under CSP Level 3.

### AVPlay stills test

Not run yet. It takes about five minutes on a development-mode TV.

1. Open Auger with the Web Inspector attached. Play a film that direct plays and wait for the picture.
2. Run this in the console and keep the output:

   ```js
   const names = o => { const all = new Set(); for (; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) Object.getOwnPropertyNames(o).forEach(n => all.add(n)); return [...all]; };
   const context = Object.assign(document.createElement("canvas"), { width: 320, height: 180 }).getContext("2d");
   const draw = node => { try { context.drawImage(node, 0, 0, 320, 180); return [...context.getImageData(160, 90, 1, 1).data].join(); } catch (error) { return error.name + ": " + error.message; } };
   JSON.stringify({
     firmware: webapis.productinfo.getFirmware(), avplay: webapis.avplay.getVersion(), state: webapis.avplay.getState(),
     players: names(webapis.avplay), pictures: names(webapis.avplay).concat(names(webapis)).filter(n => /captur|frame|thumb|snap|shot|image|buffer/i.test(n)),
     object: [...document.querySelectorAll('object[type="application/avplayer"]')].map(draw), videos: document.querySelectorAll("video").length,
   }, null, 1);
   ```
3. It is a Tizen limit if `pictures` lists only `setBufferingParam` and `setTimeoutForBuffering`, and every `object` entry is a `TypeError` or `0,0,0,0`. Any other name, or a colour, means stills may be possible: try that call before recording a limit.
4. Record the model, firmware, date and output here. Then add a `Tizen limit` row that links to this section to the [differences table](parity-decisions.md#differences-from-apple-tv).

## Current web app limits

Auger stays a web app; a native `.tpk` client is [out of scope](../.out-of-scope/native-tpk-client.md).

- **LAN server discovery:** a `.wgt` has no raw UDP or mDNS sockets, and the server's LAN responder answers only multicast queries sent from UDP source port 5353.
- **Nearby phone pairing:** plain JavaScript cannot listen for a phone or announce the TV. The one documented route, a WebAssembly module with the Tizen Sockets Extension, is untested on a TV.
- **Smart Hub preview:** `webapis.preview.setPreviewData` must be called from a web background service, which Auger does not use (see "Background services / MSE rejected" above).
- **Styled ASS and bitmap subtitles:** no client renderer is proven within TV memory and frame-time limits. ASS text is drawn without its styling or burned in by the server, and bitmap subtitles are always burned in. A renderer is unproven, not shown to be impossible.

## Remote, focus, and Chromium 108 quirks

- **Remote and IME:** Samsung remotes have no `Tab` key; Chromium fires `click` on `Enter` `keydown` (so `selectRelease.ts` defers activation to `keyup`) and may omit `KeyboardEvent.repeat` on held Enter (`SELECT_HOLD_MS = 650` is untuned on TV). Samsung's IME shrinks `visualViewport.height` (`568` on S95C, with `1079` transient frames while closing) without shrinking the layout viewport, so CSS media queries miss it (`824` px threshold).
- **Focus-move fetch policy (zero fetches on focus move except these 8 parity exceptions):**
  1. `filter`: focusing a filter option or chip that scopes a server-filtered list.
  2. `season-pill`: 70 ms dwell on a season chip loads that season's episodes.
  3. `episode-detail`: 120 ms dwell on a focused episode loads missing playback detail (fired before the loading repaint because synchronous Details repaint costs 130–180 ms on S95C).
  4. `outer-edge`: reaching the prefetch margin near the end of a paged grid/rail requests the next page.
  5. `featured-card`: 150 ms dwell on Home/For You cards enriches marquee metadata.
  6. `marquee-rest`: 1500 ms dwell triggers opt-in description translation.
  7. `guide`: after 180 ms on one channel or programme, Guide loads the picture and any missing live programme description. The grid requests adjacent pages within 12 rows of an edge.
  8. In the player’s Channels list, a 400 ms pause loads a missing schedule or a live programme’s missing description. Moving away cancels the read. Moving within six rows of either edge requests the adjacent page.
- **`.browse-row` scroll-key contract:** `FocusHost` saves and restores horizontal scroll offsets by `[data-section]` when present and otherwise by `.browse-row` DOM index (`src/ui/browseFocus.ts`). Reserve `.browse-row` exclusively for horizontally scrollable rails — giving a conditional control strip (such as `.details-episode-parts`) `.browse-row` shifts every downstream rail index and snaps scrolled rails back to `0`.
- **Chromium 108 gaps:**
  - Lacks logical gradients/masks (use `:root[dir="rtl"]` overrides; register RTL server text in the `unicode-bidi: plaintext` list at the top of `src/ui/browse.css`). `color-mix()`, `float: inline-end`, and `text-wrap: pretty` are banned in `src/**/*.css` by `repoInvariants`.
  - `Intl.Segmenter` lacks Unicode 15.1 Indic conjuncts (keep `unicode-segmenter` dependency for initials).
  - `Intl.Locale.textInfo` is a property rather than `getTextInfo()`; read `tizen.time.getTimeFormat()` before falling back to region 12/24h cycle; Foundation duration/weekday tables are generated on macOS (`scripts/duration-patterns.swift`, `scripts/weekday-names.swift`).
  - DOM `<img>` `onerror` hides HTTP status (trickplay sheets run one blind manifest renewal on error) and decodable JPEG error bodies fire `load`.
  - Browser `fetch` cannot strip `Authorization`/`X-Profile-*` across redirects (refuse redirects and cross-origin bandwidth probes); `navigator.connection.type` is often unknown on Tizen.
  - Packaged `.wgt` WebSockets send `Origin: file://` (accepted by Silo server).
  - Companion LAN Cast (`_silocast._tcp` mDNS + inbound TLS-PSK) is platform-blocked under Auger's `.wgt` privilege ceiling.
  - Tizen has no OS per-app language setting; bundling all catalogs into `main.js` added 277 ms to S95C first paint (#595).
  - `navSampling` stays off by default: S95C p95 noise (top-bar dropdown swing ~22 ms) exceeded the 4.2 ms overhead ceiling (#876).

## Tizen 4.0 to 7.0

One `.wgt` holds two builds of the same source. Both use the existing `AugerTv001.Auger` identity.
The TV checks `required_version` before it runs JavaScript. A widget declaring `5.0` cannot install on Tizen 4.0.
`scripts/legacy-target.ts` sets the minimum version, esbuild target and syntax check. The build fails if `app/config.xml` disagrees.
`app/boot.js` asks for three features Chromium 108 has (`Object.hasOwn`, `AbortSignal.prototype.throwIfAborted`, `:has()`) and loads `main.css` and `main.js` when all are there, or `main-legacy.css`, `legacy-dom.js` and `main-legacy.js` when any is missing.
Tizen 8.0 and later load only the modern bundle. Either bundle can come from the package or, from Tizen 5.0, from a saved [in-app update](releasing.md#in-app-updates).

| Tizen | 4.0 | 5.0 | 5.5 | 6.0 | 6.5 | 7.0 |
|---|---|---|---|---|---|---|
| Desktop Chromium tested on Linux | 56 | 63 | 69 | 76 | 85 | 94 |

Each browser loaded the signed widget’s web files with fake Silo and AVPlay. Sign-in, profile selection, Home and Browse passed.
Browse loaded 260 titles in three requests. Focus stayed on the last title while the second page loaded. Down and Up then revealed the whole selected card.
Chromium 56 passed both with its native observer, which lacks `isIntersecting`, and with `IntersectionObserver` removed.
The automated suite also simulates missing APIs in newer Chromium.

An [in-app update](releasing.md#in-app-updates) of the built files passed in real Chromium 63, 69, 76, 85 and 94 on Linux, with a stand-in for the TV's file writing: update, relaunch, and return from a broken update.

Earlier desktop checks covered Settings, Search, Details and simulated playback in Chromium 63 to 94. **Installation, launch and AVPlay on Tizen 4.0 to 7.0 hardware remain unverified.**

- **Missing web APIs:** `src/compat/tizen5.ts`, imported first by `src/mainLegacy.ts`. The shared compatibility code covers string padding, promise cleanup, query parameters, count and date formatting, focus geometry and visibility tracking. It also ends stalled downloads and corrects scrolling on older engines.
- **Regular expressions and syntax:** esbuild targets `chrome56`. `scripts/lower-regex.ts` turns Unicode property escapes into plain ranges, rejects lookbehind and checks the output against ES2017. The legacy audio label formatter checks the preceding characters in JavaScript.
- **CSS:** `scripts/lower-css.ts` rewrites the finished stylesheet, and stops the build at an `:is()` or `:where()` it cannot expand, an `aspect-ratio` that is not square, a container or new viewport unit, or a `min()`, `max()` or `clamp()` it has no rule for. Anything else it does not know passes through unchecked, such as a newer pseudo-class, `conic-gradient`, `backdrop-filter` or `color-mix()`, so check each new use on the oldest engine.
  - Without CSS Grid, flex rows keep the column counts used for remote navigation. The build rejects unknown column templates. The PIN pad and Profile picker use fixed button sizes. The player statistics pane uses two equal columns.
  - `legacy-dom.js` tracks focused ancestors for `:focus-within`, including inside `:has()`. The stylesheet uses prefixed placeholders and clip paths, and converts hex alpha colors to RGBA.
  - Flex `gap` (Chromium 84) becomes margins worked out from `--tz-*` custom properties, inside `@supports not (appearance: none)`, so 6.5 and 7.0 keep real gaps.
  - `legacy-dom.js` adds `tz-*` classes where a selector is not enough: `:has()`, `:where()`, and text or `auto` margins beside a gap.
  - Children of a scrolling column get `flex-shrink: 0`, because a flex box there has no smallest height before Chromium 72.
  - `src/compat/tizen5.css` holds the few styles written for these versions only.
- **Font:** Inter has a shape for each text size, which Chromium picks itself from 79. `scripts/lower-font.ts` writes a copy of Inter whose size axis answers to `font-stretch`, and `lower-css.ts` sets that beside each size. Do not use `font-variation-settings` for it: below 79 that makes a new font for every element, and 146 Home cards took 3 seconds to lay out on Chromium 63 instead of 14 ms.
- **Checking a change:** `test/ui/legacyBundle.test.ts` boots the package both ways and compares where the two stylesheets put everything, in both directions.
- **Known differences:** Chromium 56 uses the default font shape or a system fallback, whole formatted dates and zone IDs when date parts are unavailable. Language names are codes below Chromium 81; Chromium 56 and 63 have no `scroll-margin` and no audiobook progress ring; panels have no background blur below 76; posters load all at once instead of as they come near below 77; Performance Mode also stills the player's own motion below 74 (`prefers-reduced-motion`); focus in Settings and Accounts changes size at once below 85 (`@property`); Settings category icons grow from a corner and scrolling lists have no `scroll-padding` on 4.0 and 5.0; watch party and player info outlines and the Requests rating chip have square corners below 94; the glow on missing artwork is an ellipse.
- **Unproven:** playback. The Tizen 4.0 codec profile needs hardware checks. Samsung's [2019](https://developer.samsung.com/smarttv/develop/specifications/media-specifications/2019-tv-video-specifications.html) and [2020](https://developer.samsung.com/smarttv/develop/specifications/media-specifications/2020-tv-video-specifications.html) tables list every format `src/player/capabilities.ts` declares, but nothing has been played on one of those TVs.
- **Size, 19 Dec 2026:** `main.js` 3.31 MB, `main.css` 0.38 MB, `main-legacy.js` 4.20 MB, `main-legacy.css` 0.55 MB, `legacy-dom.js` 19 KB, the second Inter 0.40 MB. Zipped, the package goes from 1.93 MB to 3.30 MB.

## Hardware validation status

- **Proven on S95C (Tizen 9):** HTTPS discovery, device-code sign-in, profile/catalog reads, relaunch restore, Direct Play with 60 s resume/seek/progress, one audio-track replan, mp3 theme music release before AVPlay, sign-out revocation.
- **Still open on hardware:** every version from Tizen 4.0 to 7.0, Tizen 8.0 physical TV (#14), TV IME keyboard, full Remux/Transcode acceptance, audible track switches, suspend/restore, Watch Party S95C mixed-client gate (#54), live Subtitle Sync / AI subtitles, `2×` audio speed.

### Live TV on the S95C (#1215)

**Passed on 27 December 2026** with a shortened run: about 5 minutes instead of 30, accepted by the owner. A longer run is untested.

- **Played:** one live Freeview channel, H.264 1920×1080 and AAC, with 0 rebuffers. The owner confirmed a good picture with sound in step. AVPlay took the Server's live HLS playlist without freezing the page.
- **Pause and resume:** paused for 20 seconds, then resumed from the same position without rebuffering.
- **Exit:** Back released AVPlay (`NONE`), and the Server reported nobody watching.
- **Channels that ended early:** two other channels played for 20 to 45 seconds, then the Server ended them with its repeating-clip reason. Their source segments overlap, so the program clock steps back about 1.8 seconds at every join. The Server allows 0.5 seconds, restarts its packager each time and then gives up. This is not an AVPlay limit. Expect it on some channels.
- **Virtual channels** (`mode=scheduled`) were not tested. The hidden test asks for `mode=live` only.

### Live TV buffer on the S95C (#1434)

Settings › Playback › Live TV buffer saves the choice for this Profile on this TV. [Silo applies it when the next live session starts](https://github.com/Silo-Server/silo-server/blob/6df18e8a37ebd5e79bb9f5f9d55dd62e530da6b7/docs/tv-api.md#L1399-L1412). Auger checks the media playlist at the address in the master, including the `behind` query. It passes the original master URL to AVPlay and leaves the starting position to the playlist.

Auger makes no extra buffering call. It would risk applying the delay twice, and the S95C did not reliably honour the requested size. On 2 January 2027 a signed build on a QA77S95CAWXXY played live HLS with the Server stream already running. Each run called `setBufferingParam` in IDLE just before `prepareAsync`, once for `PLAYER_BUFFER_FOR_PLAY` and once for `PLAYER_BUFFER_FOR_RESUME`, with `PLAYER_BUFFER_SIZE_IN_SECOND`. Both calls returned `"success"` in every run.

| Requested | Select to PLAYING | Select to moving position |
| --- | ---: | ---: |
| 5 seconds | 561 ms | 952 ms |
| 10 seconds | 659 ms | 1,435 ms |
| 30 seconds | 649 ms | 1,424 ms |

There was one run per size. At 30 seconds, the position was already moving when `GET_LIVE_DURATION` reported `0|15360`. The entire live window held only 15.4 seconds. AVPlay started before it could have filled the requested buffer. The resume buffer after a stall remains untested. Runs without the call included Server startup, so their times cannot be compared.

This test covered AVPlay's local start buffer. The delay Silo sets in the playlist still needs a TV check.

### 4K live channels on the S95C (#1346)

**Passed on 30 December 2026** on `QA77S95CAWXXY` (`23_PTM_QD_T09`, Tizen 9.0). The channels were made up: 12-second test patterns with a beep, looped by a temporary Silo 0.24.0 server. No real broadcast was tested.

- **HEVC over HLS:** AVPlay played the Server's untouched 3840×2160, 50 fps stream (`hvc1` in fragmented MP4, with AAC in its own playlist) as 8-bit SDR and as 10-bit HDR10. AVPlay reported `video/x-h265` at 3840×2160, and its clock kept real time. The longest run was HDR10 for 2 minutes 15 seconds without a stall.
- **Picture and sound:** a person watched about 50 seconds of SDR and 60 seconds of HDR10. The picture was sharp and smooth on both, the TV showed its HDR sign on the HDR10 channel, and the beep matched the flash.
- **Start:** a channel nobody was watching took 6 to 10 seconds from AVPlay's `play` to a moving clock. AVPlay reports a play time of 0 until then, for H.264 too, so a time of 0 does not prove a picture. When it joins a running channel it reports the join position just as early.
- **Pause, resume and exit:** paused for about 20 seconds, resumed from the same position without rebuffering, and Back released AVPlay and the Server session.
- **Fallback:** with one AVPlay failure injected, Auger released the session, started once more without HEVC and played the Server's 1280×720 H.264.
- **Apple TV:** the Apple TV simulator showed the same channels in the same playing and paused states, but it does not declare HEVC, so the Server sent it 720p H.264. No physical Apple TV was compared.
- **Support rule:** Auger asks for HEVC on Tizen 8.0 or later. Tizen 4.0 to 7.0 keep the converted stream until one is tested.

**`live_direct` works in AVPlay, but Auger does not use it.** AVPlay played the source's own transport stream from `stream_url` for HEVC 4K SDR with AAC, HEVC 4K HDR10 with AC-3, H.264 1080p with AAC, and MPEG-2 1080i with MP2. A 20-second pause resumed from the same position. The clock started 3 to 10 seconds after `play`, and 4K HEVC was no quicker than over HLS. Runs lasted 15 to 40 seconds.

To repeat the live test, use a Profile with an available live channel and stop any background audiobook first.

1. Open **Profile → Settings**. From **General**, press **Down** five times to **Support & About**, then **Right** (**Left** in right-to-left layouts) to highlight **Send Diagnostics Report**. Press **Play/Pause** to tune the first playable live channel. **Select** opens the report dialog instead.
2. Watch for at least 30 minutes with picture and sound. Pause briefly with **Play/Pause**, then press it again to resume. Press **Down** to show or hide the test stats.
3. Press **Back** to stop. Record pass or fail, picture and sound, pause and resume, clean exit, the Server’s output video codec and resolution, audio codec, time played, rebuffer count and end reason here. Leave out stream addresses. Press **Back** again to return to Support & About.
