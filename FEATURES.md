# Auger: Feature List

Auger is a third-party Samsung TV client for Silo. This list inventories what it does today and tracks compatibility and parity with Silo's Apple TV (tvOS) and Android TV apps.
Auger ships through Apps2Samsung and GitHub Releases ([Releasing](docs/releasing.md)).

Checked against the code on 3 Nov 2026 (Tizen rows reconciled against `src/` and open GitHub issues on 2 Dec 2026); update a row in the pull request that changes it.
Upstream changes reviewed on 28 Dec 2026 came from [Apple TV `14e9931d`](https://github.com/Silo-Server/silo-apple/tree/14e9931dfc634829ee73b77fce7d988e5544db44) and [Android TV `c8a01559`](https://github.com/Silo-Server/silo-android/tree/c8a015598d87e0ee3199b54ec549032a60578a1d).

Tizen status legend:

- ✅ implemented and covered by tests; a gap still to prove on a physical TV is named in the row
- 🟡 partial ("bones-level")
- 🚧 planned (open issue, not built)
- 🧪 experimental
- ➖ not present or not supported on this platform

Apple TV and Android TV columns: ✅ present in the app's source, 🟡 present but opt-in, experimental or limited, ➖ not found in the app's source, ? not established.
Android TV status comes from the TV column of [silo-android `FEATURES.md`](https://github.com/Silo-Server/silo-android/blob/main/FEATURES.md), its `AGENTS.md` (Current Product Exposure) and the `androidTvApp` source.
Issue numbers refer to open issues in this repository; a gap without its own issue is part of the Apple TV parity umbrella, #107.
Apple names (`TVServerSetupView` and so on) are types or paths in [silo-apple](https://github.com/Silo-Server/silo-apple).
Android names (`TvServerSetupScreen` and so on) are types or paths in [silo-android](https://github.com/Silo-Server/silo-android).
File pointers are repository-relative.

> **Validation note:** Almost every row is verified by native tests and desktop Chromium with fake Silo and AVPlay implementations, plus signed-package checks in Samsung's TV simulator.
> The composed app has run on one physical TV, an S95C on Tizen 9: device-code sign-in, profile selection, catalog reads, relaunch restore, direct play, seek, one audio-track replan, and sign-out.
> Tizen 8.0 hardware, the TV keyboard, remux/transcode and audible track changes are still open (#14; see [Hardware validation status](docs/tizen-platform.md#hardware-validation-status)).
> Tizen 4.0 to 7.0 support is experimental. Sign-in, profile selection, Home and Browse pagination passed in the [corresponding desktop Chromium versions](docs/tizen-platform.md#tizen-40-to-70). Installation and playback on these TVs remain unverified.
> Rows say "not yet validated on a TV" only where the docs call out a specific gap.

---

## Sign-in & server

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Manual server entry (HTTPS; HTTP and port under Advanced) | ✅ | ✅ | ✅ | `src/ui/signIn.ts`. A bare address tries HTTPS, then asks before using HTTP. TV keyboard not yet validated. Apple: `TVServerSetupView`. Android: `TvServerSetupScreen` |
| LAN server discovery | ➖ | ✅ | ✅ | No raw UDP or mDNS sockets in a web app ([Tizen platform constraints](docs/tizen-platform.md#current-web-app-limits)). Android: `LanServerDiscovery`. Apple: `ServerDiscovery`, used by `TVServerSetupView` |
| Device-code sign-in with QR | ✅ | ✅ | ✅ | Eight-digit code approved on Silo's web page. Proven on the S95C. Android: `TvPairDeviceScreen` |
| Password sign-in | ✅ | ✅ | ✅ | "Sign in with a password"; hidden when the server turns passwords off |
| Phone-assisted pairing (a nearby phone approves the TV) | ➖ | ✅ | ✅ | No plain JavaScript way to listen for a phone ([Tizen platform constraints](docs/tizen-platform.md#current-web-app-limits)). Apple: `Pairing/Receiver`, `Pairing/Companion`. Android: `TvPairingAdvertiser`, `PairingReceiver` |
| First-run onboarding tour | ➖ | ➖ | ➖ | Apple: tour compiled out on tvOS (`OnboardingTourPresentation+tvOS.swift` is a no-op). Android: phone only (`OnboardingTourScreen`) |
| Switch Server | ✅ | ✅ | ✅ | Change account's server rail lists the active server first and the rest by last use (`src/session/accounts.ts`), with Add server under it; moving along the rail shows that server's accounts. Apple: `TVChangeAccountView`. Android: `TvChangeAccountScreen` |
| Change Account (several accounts per server) | ✅ | ✅ | ✅ | `src/ui/accounts.ts`. Account cards ordered by last use with initial tile, profile count, CURRENT or warning SIGN IN AGAIN lock badge, dimmed expired tile, opening spinner, overflow fades and chevrons, and Add an account; an expired account opens sign-in with its username and Back returns here. Apple: `TVChangeAccountView`. Android: `TvChangeAccountScreen` |
| Settings › Account & Server › Accounts (sign out of an account, add an account, remove a server) | ✅ | ✅ | ✅ | `src/ui/accounts.ts` in management mode. Each server's accounts ordered by last use with non-zero profile counts, Add an account, Remove Server, Add a server, and a line on what signing out keeps. Choosing an account asks to sign out, or offers Sign in again when it has expired. This TV keeps no downloads. Apple: `TVAccountsSettingsView`. Android: Accounts in `TvSettingsScreen` |
| Sign out with confirmation | ✅ | ✅ | ✅ | Cancel and Back keep the session. Android: `TvSignOutDialog` |
| Sign Out & Remove Server | ✅ | ✅ | ✅ | Signing out of a server's only account removes the server, and the confirmation says so. Remove Server in Settings › Account & Server › Accounts signs out every account on it first. Apple: `confirmRemoveServer`. Android: `TvSignOut` |
| "Server isn't ready" screen for a server that still needs setup | ✅ | ✅ | ✅ | Server entry reads `GET /system/setup` and shows Apple TV's recovery screen. Account creation stays off the TV. Apple: `TVServerNeedsSetupView`. Android: first-run setup in `TvServerSetupViewModel` |

## Profiles

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Household profile picker (avatars, account line, Change account) | ✅ | ✅ | ✅ | `src/ui/profilePicker.ts`. Simulator-calibrated only. Apple: `ProfileSelectionView` renders the shared `ProfileTile`. Android: `TvProfileSelectionScreen` |
| PIN-protected profiles, lockout handling | ✅ | ✅ | ✅ | PIN never stored; proof kept only if the viewer opts in |
| Create, edit and delete Household Profiles | ✅ | ✅ | ✅ | In Who's Watching, Manage Profiles verifies the Primary Profile before editing a name, picture, PIN or supported limits. Deletion requires confirmation and excludes the Primary Profile. Comparison of the picker, Manage mode, editor and confirmation on Apple TV and a signed build on a physical Samsung TV remains open. Apple: `ProfileSelectionView`, `ProfileEditorView`. Android: `TvProfileSelectionScreen`, `TvCreateProfileScreen`, `TvEditProfileScreen` |
| Profile menu: Switch Profile, or Add Profile while the account has one profile | ✅ | ✅ | ✅ | `src/ui/skyline.ts`, `src/ui/profiles.ts`, `src/ui/browse.ts`. Order matches Apple: Settings, the profile row, Change Account, Sign Out. The row is Add Profile when the open account's cached list holds one profile, hidden when `max_profiles` is 1 or less, and Switch Profile otherwise. Apple: `ProfileMenuRow`. Android: shared `profileMenuRow` |
| Remember profile at launch | ✅ | ✅ | ✅ | Four choices in Settings › General › Startup: Automatic, Every Time, After 1 Hour, After 12 Hours (`src/session/profileLaunch.ts`, `src/ui/settings.ts`). Live server, KeyManager hardware, and emulator acceptance remain open. Apple: `ProfileLaunchPreferences`. Android: Automatic, Every Time, After 1 Hour, After 12 Hours |
| Separate Profile pairing for each Apple TV user | ➖ | ✅ | ➖ | In General › Startup, Apple’s `TVSettingsView` checks `TVUserManager` to explain whether the pairing is separate or shared. Tizen remembers a Profile on this TV without distinguishing system users (`src/ui/pairedProfile.ts`). |
| Per-profile settings applied (hidden libraries, audio, quality, bitrate, seek, subtitles, title art, poster size, badges) | ✅ | ✅ | ✅ | Read from the server settings contract on each use |

## Navigation & Home

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Skyline top bar (fixed `visibleRoots` order, centred roots, anchored menus, profile avatar) | ✅ | ✅ | ✅ | `src/ui/navigation.ts`. Android: `TvTopMenuBar` |
| TV guide | ✅ | ✅ | ? | Live opens Guide first and remembers Guide or On Now on this TV. Programme cells show text only. Channel logos stay beside the rows and the focused programme’s picture appears above the grid. Up and Down keep the same time across channels. Search groups channels, current programmes and later matches. Choose a later match to jump to its slot. Filter by group, channel collection or favourites, and hide channel collections. Programme details show Watch while on air, favourites and a link for accessible library titles. [Tests and simulator comparisons](docs/parity-decisions.md#live-tv) cover 320 channels and Arabic on desktop and the programme preview on Samsung and Apple TV. Held-arrow timing on a slower TV remains unverified. Apple uses `TVLiveTVGuideView`, `TVLiveTVGuideGrid` and `TVLiveTVSearch`. |
| Live tab and On Now | ✅ | ✅ | ? | Live appears after the Server allows this Profile. On Now shows channel logos, current and next programmes and refreshes at visible schedule changes. Tested with 250 channels at 4× CPU throttling and with Arabic in the lowered bundle. Times follow the TV clock unless the Profile chose a zone. The [signed Samsung comparison](docs/parity-decisions.md#live-tv) covered the grid, focus and programme times. Tizen still lacks On Now rows on Home and live rewind (#1218). Apple uses `TVTopMenuBar`, `TVLiveTVGuideView` and `LiveTVOnNowTile`. |
| Home rows in server order, Continue Watching resume, Explore all, 20-card cap | ✅ | ✅ | ✅ | Resume goes straight to the player. Continue Watching and Next Up use wide cards, all-audiobook rows are square, and every other row uses posters (`homeRowLayout` in `src/ui/browseViews.ts`). Apple: `SectionRow`. Android: `TvHomeScreen` |
| Home marquee (logo, meta chips, scores, aired date, cast) | ✅ | ✅ | ✅ | Home and Details share the hero backdrop hint. At 2× it uses the Server's 2560px large rendition when advertised, while lower scales keep the smaller fill width. Apple: `TVFocusMarquee`. Android: `TvFocusMarquee` |
| Poster badges, watched checks, poster size (Compact/Standard/Large) | ✅ | ✅ | ✅ | Automatic text on Vibrant badges, rating chips and solid custom fills uses black or white for higher contrast. Labels and wordmarks on see-through badges use a shadow unless the viewer turns it off. The TV reads badge preferences from the Server. Set size in Settings › Appearance. Apple TV uses `CardOverlays`. Android uses `TvMediaCard` and the Poster Size setting. |
| Card actions on Select-hold (watched, favourites, watchlist) | ✅ | ✅ | ✅ | Apple’s `TVActionMenuPresenter` gives the menu focus on release and returns focus to the card on dismissal. Desktop tests cover Tizen’s menu (`src/ui/cardActions.ts`). Select repeat and release on a Samsung remote remain unverified. Android TV uses `TvMediaCardActions`. |
| Live home refresh (events socket) | ✅ | ➖ | ✅ | Subscribes to `/api/v2/events/ws` (`user_state`, `catalog`) with single-use `/api/v2/events/ws-ticket` subprotocol auth (`src/contracts/v2/events.ts`, `src/api/eventsOperations.ts`, `src/ui/homeRealtime.ts`, `src/ui/browse.ts`) and quietly refreshes Home rows and library tabs in place without moving focus. Live-server and Samsung TV verification pending. Android: `HomeRealtimeCoordinator`. Apple: draft spec only (`docs/realtime-updates-spec.md`); no events subscriber |
| Row headings non-focusable | ✅ | ✅ | ✅ | Tizen and Apple end a row with an Explore all tile. Apple: `MediaRow` header is plain text on tvOS. Android: `TvSectionHeader` title is plain text; only its See all link takes focus |
| Customise Home and library rows (reorder, hide, add rows and Collections, Home options, reset) | ✅ | ✅ | ✅ | In Settings › Appearance, edit Home or a visible Library. Move rows to either end, hide or show them, delete Profile-created rows and add recipes or Collections. Tizen saves rows to `/api/v2/profile/sections` and Home options (Next Up Mode, New Releases First, Hide Watched Items) to Profile settings. Reset restores Server defaults. Samsung TV verification remains open. Apple’s `TVAppearanceSettingsPane` opens `TVHomeCustomizeOverlay`. Android TV uses `TvHomeSectionsEditor` and `TvAddRowPicker`. |

## Browse & libraries

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Movies and Series tabs, per-type library scope | ✅ | ✅ | ✅ | Scope remembered per server, profile and type. Android: `TvLibraryTabType`, `TvLibraryScopeStore` |
| Library modes: Recommended, Browse, Collections | ✅ | 🟡 | 🟡 | Apple: `TVLibraryTypeTabView`. Recommended shares Home's Skyline scene. Android: Recommended, Browse (with A–Z rail) and Collections in `TvLibraryDetailScreen`; Genres and Recently Added not found as separate modes. Apple: three modes (`TVLibraryPill`); Genres is a filter, Recently Added a Date Added sort, A–Z the rail in Browse |
| Browse grid: sort, filters, A–Z rail, remembered choices | ✅ | ✅ | ✅ | 100 cards per read. Apple: `TVLibraryGridView`, `TVBrowseFilterUI`. Android: `TvFilterSheet`, `TvAlphabetRail` |
| Expanded section grid (60-card reads) | ✅ | ✅ | ✅ | Explore all opens on the first poster. A single personal or server Collection offers Shuffle when the Server supports its scope. Movies and Series tabs that narrow a mixed Library omit it. Apple TV uses `SectionCatalogView`. On the signed Samsung and Apple TV simulators, Up from the first poster reached Shuffle on an expanded personal Collection. Android TV uses `TvSectionBrowseScreen`. |
| Collections (fan-card grid, personal collections) | ✅ | ✅ | ✅ | Personal Collections load more titles as you reach the end. Back from Details restores your poster and scroll position. On Samsung TV, you can retry a failed load without losing the titles you already have. Apple TV uses `CollectionDetailView`. Android TV uses `TvCollectionsScreen`. |
| Collection pages | ✅ | ✅ | ✅ | Personal and curated Collections show the title, item count, description and Shuffle when available. If the Collection has no backdrop, Samsung TV uses the first available title backdrop. The signed Samsung and Apple TV simulator builds showed matching personal and curated Collection actions. Android TV uses `TvCollectionDetailScreen` and `TvLibraryCollectionDetailScreen`. |
| Pin a Collection from its page | ✅ | ✅ | ✅ | On Samsung TV and Apple TV, open More to pin a Collection to Home or an eligible Library. On supported Servers, creators can share personal Collections with other Household Profiles. Apple TV uses `CollectionPlacementModel`. Android TV offers Pin to Home and Where It Shows (`TvCollectionPlacementControls.kt`). The signed Samsung and Apple TV simulators both confirmed Library pinning and sharing for a personal Collection. |
| Rows of collections on Home and library pages | ✅ | ✅ | ? | `collection_posters` sections decoded into `SectionCollectionCard`s and drawn as rows on Home and library pages (`src/ui/browse.ts`). Apple: `TVCollectionsRow`. Android TV not checked |
| Library Shuffle | ✅ | ✅ | ✅ | Server-owned; hidden in mixed-library scope. Apple: `ShuffleFeatureStore`. Android: no mixed-library screen on TV |
| Music | 🚧 | ✅ | 🟡 | Blocked on the server parity contract (#56). Android: Music tab browses the library (`TvLibraryTabType.Music`); no music player found in `androidTvApp` |
| Audiobooks | ➖ | ✅ | ✅ | Not supported on Samsung TV (opt-in legacy code exists in `src/`, no further work or hardware validation planned). Apple: `TVAudiobookDetailView`, `AudioFullPlayerView`. Android: `TvAudiobookPlayerScreen`; top-bar tab is opt-in (Settings → Show Audiobooks) |

## Search

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Text search (debounced, continuous grid, episodes when the server supports it) | ✅ | ✅ | ✅ | Uses the TV keyboard, not yet validated. Android: `TvSearchScreen` |
| Voice search | 🚧 | ✅ | ➖ | #1070. Apple: Siri search request into `SearchView`. Android: voice is the system keyboard's mic only |

## Details & people

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Movie and series details (artwork, facts, ratings, cast and crew, versions) | ✅ | ✅ | ✅ | Android: `TvItemDetailScreen` |
| Manage video metadata and choose artwork | ➖ | ➖ | ➖ | Apple and Android expose these tools on mobile only (`MetadataCurationPresenter.swift`, `MetadataManagement.kt`). Android’s mobile editor accepts delegated metadata permission. Choosing or uploading artwork requires an administrator using the Primary Profile. Android TV still has no admin screen. |
| Series → seasons → episodes | ✅ | ✅ | ✅ | Select plays a library episode. On supported Servers the row also shows missing episodes and upcoming air dates. Select opens a stack of four or more missing episodes. Fold at either end closes it. Select on a missing episode requests the season when the Profile has an offer. Upcoming episodes count down to their air date. Card actions include Episode information. Season information remains in More. Multi-episode files show a range, count and tabs for distinct descriptions. Date-labeled series use air dates on Details, cards and the player. Missing and upcoming seasons and the same-state comparison of Apple TV with a signed build on a physical Samsung TV remain open in #1204. Apple TV uses `EpisodeRange`, `EpisodeLabel`, `TVEpisodeGapCard` and `TVDetailPageScroller`. |
| Follow another Profile’s season Request from a missing episode | ➖ | ✅ | ✅ | #107. Where the Server allows it, select a missing episode or hold a folded stack to follow or stop following the Request (`TVEpisodeGapCard`, `TvEpisodeGapCard`). Tizen can submit a season Request from the episode row. Notify Me is available separately in Requests. |
| Series Play follows next-up or the focused episode | ✅ | ✅ | ✅ | Tizen loads the playback episode on season acceptance and missing focused episode details after a 120 ms dwell, reuses retained owners, and refreshes progress at activation. The focus-read rule exception remains pending. Apple: `TVSeriesDetailView`. Android: `TvItemDetailScreen` |
| Resume button shaded by the watched share (movies and series) | ✅ | ✅ | ✅ | Drawn from the saved position and the duration of the file Resume plays (`shadeResume` in `src/ui/detailsActions.ts`). Apple: `PlaybackButtonBackground`. Android: `TvItemDetailScreen` |
| Related titles | ✅ | ✅ | ✅ | `src/ui/browseDetails.ts`. Apple: `TVSimilarRail` |
| Collections a title is in (single-collection row, or Also in) | ✅ | ✅ | ✅ | `src/ui/itemCollectionsRow.ts`, `listCatalogItemCollections` in `src/api/operations.ts`. The movie box set row is separate (`src/ui/boxSetRow.ts`; Apple: `TVBoxSetRow`). Apple: `TVItemCollectionsRow` on `TVMovieDetailView` and `TVSeriesDetailView`. Android: `TvItemCollectionsRow` on `TvItemDetailScreen` |
| Edit personal Collection membership from movie or series Details | ➖ | ✅ | ✅ | #107. More › Add to Collection changes membership in the active Profile’s own manual Collections on Apple TV (`TVAddToCollectionMenu`) and Android TV (`TvAddToCollectionDialog`). On older Servers that cannot report membership, Apple TV can only add. Tizen shows membership in the row above. |
| Person page (bio, age, photo, filmography preview) | ✅ | ✅ | ✅ | Android: `TvPersonDetailScreen` |
| Full filmography (All, Movies, Series) | ✅ | ✅ | ✅ | Server-filtered, paged. Android: filter chips on `TvPersonDetailScreen`. Apple: `TVPersonDetailContent` with `PersonFilterBar`, paged |
| Trailers | 🟡 | ✅ | ✅ | #1072. Local trailers/extras play in AVPlay and Find Trailers runs from More, but remote YouTube cards are hidden in `src/ui/browseDetails.ts` (`allowRemote = false`) and `src/ui/trailerFetch.ts` reports unplayable when only YouTube trailers are found until a Samsung YouTube handoff is built. Apple: `TVTrailersRail`. Android: `TvDetailTrailersSection` |
| Local extras | ✅ | ✅ | ✅ | Tizen's Trailers & More plays local extras from zero; absent embedded file IDs resolve through catalog versions, with Retry, cancellation and Back restoration. Fake-server/AVPlay tests pass; native playback and comparison remain pending. Apple: `TVTrailersRail`. Android: `TvDetailTrailersSection`, played from `TvItemDetailScreen` |
| Synopsis dialog | ✅ | ✅ | ✅ | Open clipped movie, series and episode descriptions. Up and Down scroll. Back returns to the description. The same-state Apple TV and signed Samsung `.wgt` comparison and physical TV remote checks remain open. Apple supports this in `TVHeroSynopsis` and `TVDescriptionView`. Android uses `TvExpandableSynopsis`. |

## Personal lists & ratings

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Watchlist, Favorites, History pages | ✅ | ✅ | ✅ | Tizen and Apple TV put Watchlist and Favorites under For You and History in the profile menu (`src/ui/skyline.ts`). Watchlist defaults to Recently Saved and offers Browse’s Sort and Filter controls. Tizen focuses the first title when available, with controls one press Up. Apple TV starts on Sort (`TVSavedListModel` and `FavoritesView`). Both filter Favorites by media type. Both simulators showed centred Sort and Filter panels on Watchlist. The Samsung comparison used a signed build. Physical TV verification remains open. Android TV uses `TvPersonalScreens`. |
| Not Interested list | ✅ | ✅ | ➖ | On supported Servers, Settings → General lists the active Profile’s marked movies and series, newest first. Open Details or choose Show in Recommendations to restore a title. Apple TV uses `TVNotInterestedView`. Same-state comparison of Apple TV and the signed Samsung package, and physical-TV verification, remain open. |
| Watched / favourite / watchlist actions on details | ✅ | ✅ | ✅ | Server-confirmed readback, never auto-replayed. Android: `TvHeroToggleIconButton`. Apple: hero Watchlist button (`TVDetailActions`), Favorite/Watched in the More menu |
| Personal star rating (half stars, movies and series) | ✅ | ✅ | ✅ | Star button between Watchlist and More on movie and series Details; Left and Right change it by half a star, Select saves (`PUT /ratings/{id}`, stars × 2) or removes (`DELETE`), Back cancels. A refused write reverts with `Couldn't Update Item`; an unanswered one is held, never re-sent (`src/ui/ratingEditor.ts`). Apple: `TVRatingActionButton`, `TVRatingEditor` |
| External scores (IMDb, TMDB) | ✅ | ✅ | ✅ | TMDB logo and notice in Acknowledgements. Android: `TvDetailMetadata` and `TvFocusMarqueeModel` |
| Title art switch (this TV or all devices) | ✅ | ✅ | ✅ | Settings › Appearance includes Show Title Art and Apply to All Devices on all three TVs (`src/ui/settings.ts`, `TVAppearanceSettingsPane`, `TvSettingsScreen`). Read and save errors appear in the app language with a retry action. |

## Recommendations / For You

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| For You hub (discover rows) | ✅ | ✅ | ✅ | Reuses Home renderers. Apple: `RecommendationsView`. Android: `TvRecommendationsScreen` |
| Watchlist and Favorites shortcuts from the For You menu | ✅ | ✅ | ✅ | Tizen: For You dropdown opens Watchlist and Favorites (`src/ui/skyline.ts`). Android: dropdown under the For You tab in `TvTopMenuBar` |

## Calendar

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Weekly calendar, Following / Trending / All | ✅ | ✅ | ✅ | Top-bar root. Posters align at the top. Episode and release details sit directly under the title when present. Samsung TV allows up to two title lines. Apple TV truncated some long titles on one line in Following (`19669c80`). Android: `TvCalendarScreen` |

## Requests

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Requests hub, discover rows, search, detail, My Requests, cancel, remove a failed request | ✅ | ✅ | ✅ | Shown only when the server enables it. The preview shows Movie or Series in the app language alongside the year and the original title. Remove Request needs `remove_failed_supported` and a failed request with nothing delivered. Tizen: a profile-menu item (`src/ui/skyline.ts`) that opens a root page with the top bar. Apple: in the profile menu (`TVMainTabView`). Android: `TvRequestsPage`, in the profile menu |
| Follow / unfollow a requested title | ✅ | ✅ | ✅ | Android: "Notify me when available" when the server reports `follow_supported`. Apple: "Notify Me" in `RequestDetailView`, gated on `followSupported` |
| Request administration | ➖ | ➖ | ➖ | Stays in web admin |

## Playback

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| AVPlay engine, server-planned direct play | ✅ | ✅ | ✅ | `src/player/`. Direct play proven on the S95C (Tizen 9); Tizen 8.0 open (#14). Apple uses its own engine ([silo-apple `docs/tvos-player`](https://github.com/Silo-Server/silo-apple/tree/main/docs/tvos-player)). Android: Media3/ExoPlayer via `SiloPlaybackService` |
| Scheduled and live channels | ✅ | ✅ | ? | Scheduled channels join at the Server’s position, advance automatically and offer Go to live, Audio, Subtitles and Playback without changing library resume points. When a different title follows without a gap, Auger prepares its details eight seconds early and waits for the Server to confirm the programme before switching. The red line marks the live point. Pause holds across programmes. The sleep timer keeps counting through programme and channel changes. Live streams show programme progress, pause and available embedded captions. The Channels list beside the picture updates titles, progress and time remaining without moving focus. When leaving a scheduled programme, Auger waits up to 15 seconds for the previous session to close before starting another stream. Channel keys work through gaps and stream limits. The S95C played both channel types and passed pause, resume and channel switching. The signed Samsung and Apple TV simulators refreshed four channel titles without moving focus. The Samsung simulator could not play the video, so release timing still needs a TV check. See [player differences and test limits](docs/parity-decisions.md#live-tv). Apple uses `ChannelTuner`, `LiveChannelSession` and `LiveTVStreamController`. |
| Remux / HLS transcode fallback | ✅ | ✅ | ✅ | Server-planned. Progressive class not advertised. Not yet validated on a TV |
| Resume, progress every 10 s, final stop | ✅ | ✅ | ✅ | Resume reads fresh progress for up to 3 s |
| Recovery after suspend or connection loss | ✅ | ✅ | ✅ | Bounded backoff; real suspend/restore unverified on a TV. Android: runtime recovery replan (`PlaybackSessionManager.replanActiveVideoSession`). Apple: `PlaybackReconnectPolicy` (bounded backoff) |
| In-player quality picker | ✅ | ✅ | ✅ | When the server offers a choice, Quality opens a scrolling picker above the timeline. A choice closes the menu. If the server refuses the switch, Playback shows the error under Quality. Apple: `HUDVideoPane` |
| Seek preview, Rewind/Fast Forward keys, profile seek intervals | ✅ | ✅ | ✅ | During playback, Select reveals hidden controls without pausing or starting a seek. Verification with AVPlay on a physical Samsung TV remains open. Android: `TvPlayerScrubber`, `TvHoldSeekIndicator` |
| Seek thumbnails | ✅ | ✅ | ✅ | Needs server trickplay. Apple: `ServerTrickplay`. Android: `TrickplayPreviews` |
| Skip intro, recap, credits | ✅ | ✅ | ✅ | Watch Intro shares Skip Intro's timer. Opening a player menu hides Skip without pausing its timer. Skip stays available during a seek preview. Scrubbing disables it. Android: `TvIntroAutoSkipBanner` |
| Autoplay next episode (10 s countdown, Cancel) | ✅ | ✅ | ✅ | Auto-play starts the next episode after the countdown. Ask waits for the viewer to choose. An unconfirmed settings read cannot start playback unattended. |
| Up Next panel before the episode ends (Play Next Up, Keep Watching) | ✅ | ✅ | ✅ | The round Up Next button has an icon and a screen reader label. The saved prompt time still applies (10, 30, 60 or 120 seconds before the end, default 30). Zero waits until the end. Changing Next episode leaves that time alone. After a movie or a series finale it names the finished title and points to On Deck instead of offering On Deck as Up Next. Apple: `PlayerView`. Android: `TvPlayerScreen` |
| Turn off automatic Up Next prompts before and at the end | ✅ | ✅ | ➖ | On Servers with settings revision 33 or later, Next episode › Off skips automatic prompts and returns to the previous screen at the end. Viewers can still open Up Next by hand without a countdown. Early stops still offer recovery. Shuffle follows Auto-play and Watch Party follows the room. The same-state Apple TV comparison with a signed Samsung build and natural completion on a physical Samsung TV are still open. |
| Retry after playback fails to start | ✅ | ✅ | ✅ | A retryable first start (network, server, retryable terminal, or a route recovery that ran out of attempts) focuses Retry and replays that request at the same position. Go Back stays available. Apple: `PlayerViewModel.retry()`. Android: `TvPlayerScreen` |
| Playback error card (centred card, warning mark, "Can't play this title", icon pills) | ✅ | ✅ | ? | `src/player/playerScreen.ts` (`.player-error-card`). Apple: `TVPlayerErrorCard`, from `PlayerView.errorView(_:)`. Android TV not checked |
| Playback speed | 🟡 | ✅ | ✅ | Limited by AVPlay ([Tizen platform constraints](docs/tizen-platform.md#avplay-and-hls-quirks-s95c-tizen-90-empirical-findings)). The Speed row under Playback offers 1× and 2× on `http_progressive` plans only (`videoOptions` in `src/player/playerHUD.ts`). Apple's `HUDVideoPane` offers video presets from 0.5× up to the playback engine's 2× video cap. AVPlay `setSpeed` takes only whole-number rates (±1, 2, 4, 8, 16×), so Apple's range cannot be matched under AVPlay. Both apps hide Speed during Watch Party |
| Sleep timer | ✅ | ✅ | ✅ | The Sleep Timer row under Playback (Off, 5 to 45 minutes, 1 or 2 hours) counts down and pauses playback when it runs out, stopping Up Next, autoplay and a Shuffle advance; an item still loading starts paused (`src/player/hudPanes.ts`, `src/player/controller.ts`). Apple: `HUDSleepTimerRow` in `HUDVideoPane`, backed by `SleepTimer`. In a Watch Party the timer stays available and leaves the room when it expires on both platforms |
| Chapters | ✅ | ✅ | ✅ | Playback shows Chapters only when the file has chapters. A horizontal strip of numbered cards shows each start time and marks the current chapter (`src/player/hudPanes.ts`, `watchChapters` in `src/api/chapterOperations.ts`). Apple: `HUDChaptersPane` seeks to the selected chapter and closes the panel. Android: scrubber markers |
| Info / stats HUD | 🟡 | ✅ | ✅ | Info opens at the top centre and hides the title, timeline and playback buttons. Stats opens above the playback buttons and leaves them visible. Back returns to the parent row, then to the button that opened the menu. The same-state Apple TV and signed Samsung build comparison remains open. Tizen Stats shows the playback plan and network throughput when AVPlay reports it. Measured buffer and frame figures remain unavailable ([Tizen platform constraints](docs/tizen-platform.md#avplay-and-hls-quirks-s95c-tizen-90-empirical-findings)). Apple's `HUDInfoPane` scrolls through long overviews a page at a time, while Tizen's Info scrolls between the top and bottom (#107). Apple Stats: `HUDStatsPane`. Android: `TvPlayerHud` |
| In-player aspect mode, auto-play switch, subtitle appearance, brightness and delay | 🟡 | ✅ | ✅ | Limited by AVPlay ([Tizen platform constraints](docs/tizen-platform.md#avplay-and-hls-quirks-s95c-tizen-90-empirical-findings)). Playback and Subtitles open above the timeline on the right, or on the left in right-to-left languages. Playback offers Fit and Stretch, and AVPlay has no crop mode for Fill. Apple's `HUDVideoPane` offers Fit, Fill and Stretch. Both apps hide Auto-play next during Watch Party. Outside a party, the switch appears during Shuffle or when automatic prompts are confirmed on. It switches between Auto-play and Ask when prompts are on. The Subtitles button appears when tracks, search or AI subtitles are available. Subtitles and Secondary each open a track list on the current choice. Choosing an audio or subtitle track, Off, Delay, Quality, Aspect, Speed or Sleep Timer closes the menu. Appearance and Brightness choices return to their dialog. Brightness explains how the setting affects subtitles and includes Only on this TV when available. Apple's `HUDSubtitlesPane` offers manual Delay when playback supports it and opens `TVSubtitleAppearanceDialog`, which can follow the device's caption settings. Tizen web cannot read system caption settings. Android: `TvPlayerHud` |
| HDR, Dolby Vision, 4K, audio passthrough | 🟡 | ✅ | ✅ | Limited by AVPlay ([Tizen platform constraints](docs/tizen-platform.md#avplay-and-hls-quirks-s95c-tizen-90-empirical-findings)). HDR10 is claimed when `webapis.avinfo.isHdrTvSupport()` is true and the HDR setting is on. HDR10+ and HLG stay unclaimed: the probe is one boolean, and Samsung does not document those formats for every Tizen 8.0 TV. Dolby Vision is excluded because Samsung TV hardware does not support it. Resolution is 2160p when `webapis.productinfo.isUdPanelSupported()` returns true, and 1080p otherwise. No passthrough and no DTS (`src/player/capabilities.ts`). Android: `MediaCodecCapabilitiesProbe`, `DisplayHdrProbe`, `AudioCapabilityManager`; Dolby Vision profiles are 🟡 in silo-android |
| Watch Party | 🟡 | 🟡 | 🟡 | #54. Watch Party is under Settings › General › Features. It defaults off on Tizen and on for Apple TV and Android TV (`ExperimentalFeatures.swift`, `AndroidTvModule.kt`). Server support is required. Android TV still marks it experimental. Tizen’s synchronized AVPlay playback, status capsule, permission checks and room panel [await mixed-client testing on a physical S95C](docs/parity-decisions.md#owner-layout-and-product-decisions). |
| Watch Party episode choice and shared resume | 🟡 | 🟡 | 🟡 | #54. Tizen lets viewers choose a season and episode or use Continue Together and the group’s next episode when available (`src/ui/watchPartyPicker.ts`). Apple TV and Android TV also offer personal Continue Watching, Hide for me, Undo and a choice to resume or restart (`WatchPartyMediaPicker`, `TvWatchPartyPicker`). |
| Watch Party guest controls and activity | 🟡 | 🟡 | 🟡 | #54. Tizen lets the host allow guest play and pause. Only the host can seek or skip (`src/ui/watchPartyPlayback.ts`). On supported Servers, Apple TV and Android TV show who joined, left or controlled playback. Everyone allows guest seeking and manual intro and recap skips. Earlier play and pause grants stay limited. |
| Watch Party next episode countdown | ➖ | 🟡 | 🟡 | #54. Tizen waits at the end (`src/player/watchPartyPlayer.ts`). Apple TV and Android TV can wait for the host or load the next episode paused while the room counts down. The host can choose Play now, Cancel or Change title (`WatchPartyCountdownView`, `WatchPartyOverlay.kt`). |
| Phone "Play on TV" / remote control | 🟡 | ✅ | ✅ | Active video sessions connect to `/api/v2` `silo.playback-control.v2` (`src/player/playbackControlSocket.ts`) for remote `pause`, `unpause`, `play_pause`, `seek`, `stop`, `terminate`, `display_message`, `server_restarting`, and `server_shutting_down` commands (omitting `set_volume`, rejecting transport commands during Watch Party). Companion phone LAN "Play on TV" (`_silocast._tcp` mDNS + inbound TLS-PSK TCP server) is platform-blocked on Tizen `.wgt` under Auger's privilege ceiling. Apple: `TVControlReceiver`. Android: `TvSiloCastReceiver` |
| Smart Hub / Top Shelf row | ➖ | ✅ | ✅ | Needs a web background service, which Auger does not use ([Tizen platform constraints](docs/tizen-platform.md#current-web-app-limits)). Apple: [`iosApp/TopShelf`](https://github.com/Silo-Server/silo-apple/tree/main/iosApp/TopShelf). Android: Watch Next row (`WatchNextRepository`) |

## Subtitles & audio

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| In-player audio track switch | ✅ | ✅ | ✅ | With two or more tracks, Audio opens a compact list above the timeline. Long lists scroll. Server replans. On direct play the server keeps the original file and AVPlay switches the track (`client_selected_audio_track_v1`). Audible change not confirmed on a TV. Apple: `HUDAudioPane` |
| Preplay audio and file-version picker | ✅ | ✅ | ✅ | Tizen persists explicit audio picks per title or series (`PUT`/`DELETE /audio-prefs/{key}`); version picks stay visit-only. Apple: `TVPlaybackSelectorRow`. Android: `TvPlaybackSelectorRow` |
| Preplay subtitle picker (including Off) | ✅ | ✅ | ✅ | Tizen offers catalog tracks, Auto and Off, resolved against the authoritative playback inventory. Saved series preferences gate every cached episode until confirmed; sidecars without a stream index remain visit-only. Downloaded choices use the in-player menu. Native comparison remains pending. Apple: `TVPlaybackSelectorRow`. Android: `TvPlaybackSelectorRow`; Auto policy not rechecked here |
| Text subtitles (VTT/SRT, ASS dialogue) in an app overlay | ✅ | ✅ | ✅ | Auger moves both lines clear of the player menus. Android: Media3 `SubtitleManager` |
| Embedded subtitle burn-in | ✅ | ✅ | ✅ | Server burns in when transcoding is allowed. Android: server plans render, convert or burn-in. Apple: server burn-in (`needsBurnIn`) |
| ASS styling, bitmap subtitles | ➖ | ✅ | ✅ | No renderer proven on a TV. ASS shows as plain text or is burned in by the server, and bitmap subtitles are always burned in ([Tizen platform constraints](docs/tizen-platform.md#current-web-app-limits)). Apple: ASS renderer ([`docs/tvos-player/ass-subtitles.md`](https://github.com/Silo-Server/silo-apple/blob/main/docs/tvos-player/ass-subtitles.md)). Android: libass in the TV player (`AndroidTvModule`) and PGS bitmap cues (`PgsSupExtractor`) |
| Profile subtitle appearance and sync offset applied | ✅ | ✅ | ✅ | Appearance and sync offset follow the Profile, with one optional `Only on This TV` scope that also covers the offered brightness setting |
| Subtitle brightness by dynamic range | ✅ | ✅ | ✅ | Settings and the player save separate SDR and HDR levels for the Profile or the unified `Only on This TV` scope on Servers that offer the setting at revision 32 or later. Auger dims its own text, outlines and boxes using the output range. HDR converted to SDR uses the SDR level. Samsung TVs have no Dolby Vision control. Settings compared with Apple TV on the signed build. The owner confirmed HDR dimming on an S95C on 27 December 2026. The player rows are not yet compared beside Apple TV, because the simulators cannot play video. Apple: `SubtitleBrightnessDialog`. Android: `TvPlayerScreen` and `TvSettingsScreen` |
| Subtitle Sync to Audio and Reset Timing | ✅ | ✅ | ✅ | Per track, gated on `getSubtitleSyncStatus`. Progress follows by polling every 3 s for 5 min; Apple also follows realtime updates and shows a sync card over the video, which are not built. Not run against a live server. Apple: `SubtitleSyncModel`, `HUDSubtitlesPane`. Android: `TvPlayerHud` shows actions based on the selected track's timing state |
| Secondary subtitles | 🟡 | ✅ | ? | #1077. Secondary sidecars align independently to their own timing origin (`timingOriginSeconds ?? 0`). AVPlay-rendered primary support is wired behind a capability gate pending S95C clock/position verification. Apple: `HUDSubtitlesPane`, `AetherSubtitleOverlay`. Android not checked |
| Series subtitle choice (keep or Off) | ✅ | ✅ | ✅ | Apple: `TrackSelectionPersistence` saves per-series picks, including Off. Android: `SeriesTrackChoiceWriter` saves manual picks automatically; Tizen saves from a menu action |
| Subtitle labels by language | ✅ | ✅ | ✅ | `src/player/trackLabels.ts`. Android: `subtitleChoiceLabel`. Apple: `TrackLabels`, used by `TVPlaybackSelectorRow` |
| AI subtitle translate / transcribe (quota-aware) | ✅ | ✅ | ✅ | Android: `TvAiTranslateDialog` |
| Subtitle search and download | ✅ | ✅ | ✅ | `src/player/subtitleSearch.ts`, `src/api/subtitleSearchOperations.ts`, `src/player/subtitleTools.ts`. Apple: `SubtitleSearchMenu`. Android: `TvSubtitleSearchDialog` |

## Settings

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Settings categories | ✅ | ✅ | ✅ | All three TV apps group settings under General, Appearance, Playback, Subtitles, Account & Server, and Support & About. On Samsung TV and Apple TV, the selected category opens beside the list. Help follows focus and the pane scrolls to show the next controls. Pickers open on the saved choice. The signed Samsung and Apple TV simulators showed the same help for Show Advisory Age. Apple’s `tvFocusCover` returns focus to the control that opened a picker or confirmation. Android TV defines the categories in `TvSettingsCategory`. |
| Hidden libraries | ✅ | ✅ | ✅ | Apple: `HiddenLibraryPreference` applied in `TVMainTabView`; no tvOS editor. Android: `TvMainShell` leaves hidden libraries out |
| Preferred audio, quality, maximum bitrate, seek intervals | ✅ | ✅ | ✅ | Connection speed ends Video Quality when available. Changes require server confirmation. |
| Next episode, Skip Intros, Auto-skip recaps, Skip Credits | ✅ | ✅ | ✅ | In Settings › Playback, Select cycles Next episode through Auto-play, Ask and Off. Servers below settings revision 33 offer only Auto-play and Ask. Custom marks a TV override. Reset playback for this device appears in Advanced after HDR, only for custom playback choices. After confirmation, it clears those choices, including the saved prompt time, and keeps HDR and subtitle settings. Skip Intros, Auto-skip recaps and Skip Credits appear when the Server supports them. Auto-skip recaps follows the Profile or a TV override, and solo playback seeks once to the end of each detected recap. Watch Party keeps the manual Skip Recap button. Apple: `TVPlaybackSettingsView`. Android: `TvSettingsScreen` |
| Episode spoiler protection (hide unwatched stills and descriptions) | ✅ | ✅ | ✅ | Both switches are in Settings › Appearance. Apple: `TVAppearanceSettingsPane`. Android: `TvSettingsScreen` |
| Subtitle settings (language, behaviour, appearance, brightness) | 🟡 | ✅ | ✅ | Subtitles includes Profile language and behaviour and one TV override for the offered appearance, timing and brightness values. The preview and readability warning stay beside the list. Color swatches appear on the rows and the pickers list color names. The preview follows SDR or HDR focus. Text Outline reveals Outline Color. Tizen web has no OS subtitle accessibility settings API |
| HDR, Dolby Vision, buffering, lossless audio, deinterlacing | 🟡 | ✅ | 🟡 | Playback › Advanced shows the HDR switch when the server offers it for this TV. Dolby Vision is excluded because Samsung TV hardware does not support it. Lower quality when buffering works on playback (Apple's decision, pill and replans; default Automatically), with the Settings row and the learned-limit Reset. Seek Cache, Buffer Ahead, Lossless Multichannel Audio, TrueHD Atmos and DTS:X, Deinterlacing and its Field Rate are hidden because AVPlay has no control for them ([Tizen platform constraints](docs/tizen-platform.md#avplay-and-hls-quirks-s95c-tizen-90-empirical-findings)). Android has Dolby Vision, Force HDR Passthrough, buffering quality and frame-rate matching; lossless audio and deinterlacing settings not found |
| Poster size, advisory age | ✅ | ✅ | ✅ | Settings › Appearance offers Poster Size (Compact, Standard, Large) and Show Advisory Age where supported. Tizen shows each control only when the Server defines its key. Focus Show Advisory Age to see that suggested ages do not restrict playback. If a save fails, the translated message names Show Advisory Age and offers a retry. Apple TV uses `TVAppearanceSettingsPane` and Android TV uses `TvSettingsScreen`. |
| Theme music on title pages | ✅ | ✅ | ✅ | In Appearance, Select cycles Theme music through Off, Once and Loop. Save errors appear in the app language. Retry repeats the selected mode on this TV. Music plays through an HTML5 `<audio>` element because AVPlay belongs to video, and stops before playback opens. Checked on an S95C (22 Nov 2026, main `2ccaadf3`): an mp3 theme plays at volume 0.35, loops when asked, fades out over about 350 ms on leaving Details, resumes on return, and is paused and released (`pause()`, then `load()`) before AVPlay opens, after which AVPlay plays with its audio stream. Not proven: sound by ear (the TV stayed muted) and the other formats (flac, ogg, wav, converted AAC), since the themes checked were mp3 |
| App language and Metadata Language (General › Languages) | 🟡 | ✅ | ? | #592. Tizen stores the Profile's `ui.app_language` choice across Apple's 22 languages with RTL mirroring. Metadata Language selects existing titles, descriptions and artwork when the Server offers that preference, even without metadata AI. Tizen has no system per-app language. Android has the group on phone (`AppLanguageSettings.kt`); TV not checked |
| Acknowledgements (TMDB and open source) | ✅ | ✅ | ✅ | Settings › Support & About lists the credits. Apple TV and Android TV also link to their source code by QR code (`TVSupportAboutSettingsPane`, `TvDiagnosticsSettingsPane.kt`). |
| Privacy policy | ✅ | ✅ | ✅ | Settings › Support & About › Privacy Policy opens a QR code (`src/ui/settings.ts`, `TVSettingsView`, `TvDiagnosticsSettingsPane.kt`). |

## Diagnostics & support

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Diagnostics reports | ✅ | ✅ | ✅ | In Auger’s Support & About, Send Diagnostics Report sends a redacted report to a public GitHub issue through a Cloudflare Worker. Share via QR Code works without that relay. Auger also shows device information, the session log and Automatic Error Reports. [Auger does not use first-party uploads](docs/parity-decisions.md#samsung-tv-settings). Apple TV and Android TV offer separate crash report settings to eligible viewers. |
| Live TV diagnostic | 🧪 | ✅ | ? | The hidden test on Send Diagnostics Report in Support & About plays one live channel. It [played on an S95C](docs/tizen-platform.md#live-tv-on-the-s95c-1215) in a 5-minute run on 27 December 2026. Some channels end early on the Server. Apple: `LiveTVStreamController` |
| Notifications inbox | ✅ | ➖ | ✅ | Profile menu inbox with unread count, mark-read actions and title or library navigation. |

## Platform & release

| Feature | Tizen | Apple TV | Android TV | Notes |
|---|:---:|:---:|:---:|---|
| Tizen 8.0+ web app (`.wgt`), AVPlay, `internet` / `tv.inputdevice` / `productinfo` privileges | ✅ | ➖ | ➖ | The same `.wgt` targets Tizen 4.0 to 7.0 ([experimental](docs/tizen-platform.md#tizen-40-to-70)). Apple ships a native tvOS app. Android ships a native APK (`androidTvApp`) |
| Signed builds on GitHub Releases | ✅ | ✅ | ✅ | Tizen: the Release workflow publishes signed `.wgt` builds with checksums ([Releasing](docs/releasing.md)). Apple: TestFlight. Android: Release workflow publishes Play beta and GitHub prerelease APKs |
| Samsung TV hardware beta | 🟡 | ✅ | ✅ | One S95C (Tizen 9) checked; Tizen 8.0 hardware open (#14). Android: Play beta track and sideload beta APKs |
| Apps2Samsung distribution | ✅ | ➖ | ➖ | Apps2Samsung installs from this repository and signs with the viewer's own Samsung certificate ([Releasing](docs/releasing.md)) |
| Remote keys (arrows, Enter, Back, media keys), Reduced Motion | ✅ | ✅ | 🟡 | Focus rules in [Tizen platform constraints](docs/tizen-platform.md#remote-focus-and-chromium-108-quirks). Android: D-pad and media keys handled (`TvPlayerRemoteKeyBridge`); Reduced Motion not found |

---

## Platform summary

**Tizen** is a Skyline-style 10-foot client for sign-in, profiles, Movies and Series browsing, details, search, lists, calendar, requests, and AVPlay playback with audio, text subtitles, subtitle search, and AI subtitles.
Audiobooks are not supported on Samsung TV, and Music (#56), voice search (#1070), and remote YouTube trailers (#1072) are tracked as open issues.
Features left out because of current web app limits are listed in [Tizen platform constraints](docs/tizen-platform.md#current-web-app-limits), and a native `.tpk` client is [out of scope](.out-of-scope/native-tpk-client.md).
Its playback speed is currently limited to 1× and 2× on direct-file plans.
Watch Party is built and kept off by default under Settings › General › Features. Lobby/vote rooms, synchronized playback, in-player status capsule, permission controls, and room panel await mixed-client validation on a physical S95C (#54, [Parity decisions](docs/parity-decisions.md#owner-layout-and-product-decisions)).

**Android TV** is a 10-foot D-pad client built on Media3/ExoPlayer, with the same top-bar layout as tvOS: Home, library-type tabs, For You and Calendar, with Requests in the profile menu.
It covers audiobooks, trailers, the subtitle suite, player extras, diagnostics, the notifications inbox and a Watch Next row.
It has no ebooks, downloads, onboarding tour, voice search, admin screens or session management, and Watch Party is experimental.

**Parity work** is tracked by the umbrella issue #107 alongside open feature and gap issues (#14, #54, #56, #468, #592, #1070, #1072, #1077).
