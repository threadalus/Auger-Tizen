// The one owner of native playback: capability read, server planning (start, replan), the AVPlay
// transport, progress, stop, timers and cancellation. The server chooses every route; this client
// reports failures and positions and replays opaque plan identities unchanged.
//
// Identities (protocol v3 §6, §9): one playback_attempt_id per session for its start and every
// replan; one plan_attempt_id per adopted plan; a fresh replan_request_id per replan, kept on its
// resends; a fresh stop_id per stop, kept on its resends. Every AVPlay callback and every answer
// is checked against the attempt and transport it was made for, because the platform cannot
// cancel them: a late one is dropped, never played or reported.
//
// Authority: every request carries the authority signal from when the attempt began, so a
// sign-out or profile switch aborts it and nothing more is sent for the old profile.
//
// Tracks (#11): a choice is a server track_change replan naming the server's own identity: a
// subtitle inventory track_id, or `file:{effective file}:audio:{n}` for the version's nth
// audio_tracks entry. The server request never carries an AVPlay index. When the open stream
// already lists the embedded text row, AVPlay setSelectTrack switches it without a new open.
// A direct-play sidecar or Off on the same stream path stays on that open picture too: this
// overlay draws the VTT, so the plan does not need a new AVPlay open. A renewed `st` on that
// path is the same media. A different path, an audio change, a native embedded selection, or
// a burn-in still reopens. A refused change leaves the current plan playing.
// On an original file, AVPlay then plays the plan's audio ordinal (client_selected_audio_track_v1, #507).

import { type MessageKey, translate } from "../i18n/translate.ts";
import { type Clock, sleep } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { abortedError } from "../api/http.ts";
import { liveTV, type PreparedChannelFile } from "../api/liveTVOperations.ts";
import { operations } from "../api/operations.ts";
import { CONNECTION_SPEED_FEATURE } from "../contracts/v2/connectionSpeed.ts";
import { channelVersion, only4K } from "../contracts/v2/versions.ts";
import type { PlaybackCapabilities, PlaybackDecision, PlaybackDefaults, PlaybackMutation, PlaybackPlan, ReplanOperation, ReplanPlaybackBody, SelectedTracks, StartPlaybackBody } from "../contracts/v2/playback.ts";
import type { PublicStorage, RandomBytes } from "../session/deviceIdentity.ts";
import type { NativeSession } from "../session/session.ts";
import { type Attempt, changeHoldsBusy, PlaybackSession, restorePending } from "./attempt.ts";
import type { AVPlay, AVPlayListener, AVPlayTrackInfo } from "./avplay.ts";
import { episodeSeriesId, sameEpisodeTrack, waitForEpisodeTrackSaves, saveEpisodeTrack, selectedAudio } from "./episodeTracks.ts";
import { UpNext } from "./upNext.ts";
import { refused } from "./upNextItem.ts";
import { AVPlayTransport } from "./avplayTransport.ts";
import { bandwidthReadings, FALLBACK_MAX_AGE_SECONDS, readingsKey } from "./bandwidthReadings.ts";
import { BUFFERING_QUALITY_FEATURE, clientCapabilities, clientFeatures, hdrPanelFor, playbackContext, probeHdr, probeUhd, resolutionFor } from "./capabilities.ts";
import { BufferingBridge, type BufferingNoticeView, type BufferingPillView } from "./bufferingBridge.ts";
import { storedSpeed, type BufferingEvidenceTrace, type SpeedEvidence } from "./bufferingEvidence.ts";
import { AUTO_QUALITY, DEFAULT_BUFFERING_QUALITY_MODE, type BufferingQualityMode, type ReplanRequest } from "./bufferingQuality.ts";
import type { BufferingSnapshot } from "./bufferingSignals.ts";
import { SeekThumbnails, type ThumbnailSheetLoader } from "./seekThumbnails.ts";
import { AUTO_NEXT_KEY, type SettingValue } from "../contracts/v2/settings.ts";
import type { SeekThumbnail } from "../contracts/v2/trickplay.ts";
import { markerAt, type SkipMarker, type TimelineMarker } from "../contracts/v2/markers.ts";
import { currentNetwork } from "../ui/connectionSpeed.ts";
import { type EpisodeSpoilerSettings } from "../ui/episodeSpoilers.ts";
import type { ResolutionCap } from "../ui/resolutionCap.ts";
import type { SubtitleAIView } from "./subtitleAI.ts";
import type { AIMenu } from "./subtitleAIRoute.ts";
import type { SyncTimingView } from "./subtitleSync.ts";
import type { SubtitleDisplayView } from "./subtitleDisplay.ts";
import type { SubtitleSearchView } from "./subtitleSearch.ts";
import type { CaptionsOverlayView } from "./subtitleCaptions.ts";
import type { CatalogSubtitleTrack, SubtitleIntent, SubtitlePreferences } from "../contracts/v2/preplaySubtitles.ts";
import { type AttemptTrace, beginReconnectAttempt, captionLoadFailed, enterStage, httpCode, mediaFailed, newTrace, nextChain, noteApiError, noteAvplay, reachedStage, recordReconnectError, REPLAN_STAGES, requestSwitch, traceFailure, tracePlaying, traceStep } from "./playbackTrace.ts";
import { PlaybackRecovery, recoveryVerdict, type RecoveryStep, type RecoveryVerdict, sessionEndReason, type SessionEndReason, unanswered } from "./playbackRecovery.ts";
import { audioRow, canonicalLanguageKey, isBitmapFormat, qualityMenuLabel } from "./trackLabels.ts";
import { HUDState, type ChannelInfo } from "./hudState.ts";
import { AudiobookSleepTimer } from "./audiobookSleepTimer.ts";
import { RemoteAim, RemoteHold, type RemoteScreen } from "./remoteTiming.ts";
import { speedRetest } from "./speedRetest.ts";
import type { GroupTransport } from "./groupTransport.ts";
import { readStartupSettings, type StartupSettings, type StartupSettingsCache } from "./startupSettings.ts";
import { seekableAt, streamUrl, withMediaToken } from "./streamUrl.ts";
import { sameDirectTransport } from "./subtitleTransportRules.ts";
import { textIsRightToLeft } from "../i18n/direction.ts";
import { UP_NEXT_PREVIEW, upNextPreviewLeft } from "./upNextPreview.ts";
import { type LiveStats, type PlaybackStatus, planStats, videoOptions, type PlayerAspect, type PlayerHUD } from "./playerHUD.ts";
import { PlayerSettingsFlusher, sessionPlayerSettingsTransport } from "./playerSettingsFlusher.ts";
import { DEFAULT_STILL_WATCHING_THRESHOLD, PlayerStillWatchingGuard } from "./stillWatchingGuard.ts";
import type { DiagnosticsPlanDetails } from "../diagnostics.ts";
import {
    cleanIncidentCode, type MediaEvidence, type MediaFailure, type MediaSwitchResult, type PlaybackAttemptTrace,
} from "../diagnosticsIncident.ts";
import { readAvplayAudio } from "./mediaEvidence.ts";
import {
    orderedInventory,
    parseAVPlayTextTracks,
    SubtitleSession,
    subtitleStart,
    unsupportedFormat,
} from "./subtitleSession.ts";
import type {
    NativeTextPort,
    SubtitleHost,
    SubtitlePostSettle,
    SubtitleToolAction,
    TrackChange,
    TrackChoice,
} from "./subtitleTypes.ts";
import { type PlaybackControlCommand, readNoticePayload, readSeekPosition } from "../contracts/v2/playbackControl.ts";
import type { RoomSocketFactory } from "../ui/watchPartySocket.ts";
import { PlaybackControlSocket, type PlaybackControlCommandResult } from "./playbackControlSocket.ts";
import type { WatchPartyPlaybackAdapter } from "./watchPartyAdapter.ts";
import { WatchPartyPlayer } from "./watchPartyPlayer.ts";
import type { WatchCompanionPlayback } from "./watchCompanion.ts";
import { EMPTY_WATCH_PARTY_SNAPSHOT, isBeforeNaturalEnd, type WatchPartyPlaybackContext } from "./watchPartySync.ts";

export { AUTOPLAY_COUNTDOWN_SECONDS, endCreditsStart } from "./upNextItem.ts";
export { orderedInventory, unsupportedFormat, type SubtitleToolAction, type TrackChange, type TrackChoice };

/** LiveTVChannelsLayout puts the picture 96 from the top. The list stands 780 wide on its left. */
export const CHANNEL_LIST_RECT = [780, 96, 1140, 641] as const;

/** What browse hands over: one file of one catalog item. */
export interface PlayRequest {
    readonly overview?: string | undefined;
    /** Up Next's metadata line: the season row's air date and runtime in minutes (PlayerView.episodeMetadataLine). */
    readonly airDate?: string | undefined;
    readonly runtimeMinutes?: number | undefined;
    readonly backdropUrl?: string | undefined;
    readonly backdropThumbhash?: string;
    /** False for series key art. Absent or true is an episode still. */
    readonly backdropIsEpisodeStill?: boolean | undefined;
    /** The show's own art, for Up Next's page background. Never an episode still. */
    readonly seriesBackdropUrl?: string | undefined;
    /** Title logo art for Up Next, shown only where the profile's title-art setting allows. */
    readonly logoUrl?: string | undefined;
    /** A movie's year, under its On Deck card. */
    readonly year?: number | undefined;
    /** On Deck blurs this still. Series art stays sharp. */
    readonly hideBackdrop?: true;
    readonly seriesId?: string;
    readonly seriesTitle?: string | undefined;
    readonly seasonNumber?: number | undefined;
    readonly episodeNumber?: number | undefined;
    /** The last episode a multi-episode video plays (S01E04-E05 gives 5), for Up Next's code (silo-apple 45978a13). */
    readonly episodeNumberEnd?: number | undefined;
    /** The series' `episode_labels`: "air_date" names the episode by `airDate` instead of its numbers (silo-apple 5495cdfc). */
    readonly episodeLabels?: string | undefined;
    readonly shuffleId?: string;
    readonly shuffleScopeLabel?: string | undefined;
    readonly episode?: true;
    /** A local trailer or other extra. Nothing follows it, so its natural end closes the player (silo-apple ef63b056). */
    readonly extra?: true;
    /** Watch progress for the Up Next synopsis and On Deck progress bar. Absent means the item has not started. */
    readonly watch?: { readonly played: boolean; readonly isInProgress?: boolean; readonly positionSeconds?: number };
    /** Cosmetic card fallback position for On Deck progress bars when watch detail carries none, kept separate from spoiler watch state. */
    readonly thumbnailPositionSeconds?: number | undefined;
    /** Media duration in seconds for On Deck thumbnail progress bars. */
    readonly durationSeconds?: number | undefined;
    readonly audioTrackId?: string;
    readonly subtitle?: SubtitleIntent;
    /** Catalog rows used to name a subtitle before start. Absent when the version published none. */
    readonly subtitleTracks?: readonly CatalogSubtitleTrack[];
    /** Effective subtitle preferences already on the version, so Auto can be named before start. */
    readonly subtitlePreferences?: SubtitlePreferences;
    readonly allowAlternateVersions?: false;
    /** The server's own id for the subtitle to start with, on this exact file. */
    readonly subtitleTrackId?: string;
    /** Remote start identity supplied by the server. It must be echoed byte-for-byte. */
    readonly remotePlaybackAttemptId?: string;
    /** Remote start can present the first frame paused. */
    readonly remoteStartPaused?: boolean;
    /** This start joins others. It opens where they will be (`line` is their position minus this TV's clock) and holds its first frame for them. */
    readonly remoteAim?: { readonly line: number; readonly setup: number; readonly bitrateKbps: number | undefined };
    /** Synchronized Watch Party playback keeps normal seek/EOF behavior for Skip Credits (#795). */
    readonly watchParty?: true;
    readonly watchPartyContext?: WatchPartyPlaybackContext | undefined;
    readonly contentId: string;
    readonly fileId: string;
    readonly title: string;
    /** Source seconds; undefined lets the server resume from the profile's saved position. */
    readonly startSeconds: number | undefined;
    /** Device clock when a scheduled TV tune answered. TV never saves a library resume point. */
    readonly tvReceivedAt?: number;
    /** The same airing can receive a corrected live point without a new playback start. */
    readonly tvPosition?: { readonly seconds: number; readonly receivedAt: number };
    readonly tvWatch?: () => PreparedChannelFile | undefined;
    /** Restore a torn-down airing without moving the live point from the new tune. */
    readonly tvResume?: {
        readonly fileId: string;
        readonly offset: number;
        readonly position: number;
        readonly subtitle: string | undefined;
        readonly info: ChannelInfo | undefined;
    };
}

function scheduledPosition(request: PlayRequest, now: number): number {
    const point = request.tvPosition;
    return (point?.seconds ?? request.startSeconds ?? 0) + Math.max(0, now - (point?.receivedAt ?? request.tvReceivedAt ?? now)) / 1000;
}

export type EndReason = "completed" | "ended_by_server" | "authority_changed";

export type PlaybackError =
    | { readonly kind: "settings" }
    /** The server has no native playback for this client (not configured, not allowed, no protocol 3). */
    | { readonly kind: "unavailable" }
    /** The server decided this file cannot play here. */
    | { readonly kind: "terminal"; readonly reason: string; readonly heading?: string; readonly message: string; readonly retryable: boolean; readonly only4K?: true }
    /** Every route the server offered failed on this TV. */
    | { readonly kind: "playback_failed" }
    /** Media or API unreachable. Reconnecting belongs to recovery (#13). */
    | { readonly kind: "network"; readonly noResponse?: true }
    /** The server no longer knows the session (expired or restarted). Recovery belongs to #13. */
    | { readonly kind: "session_expired" }
    | { readonly kind: "installation_changed" }
    | { readonly kind: "revoked" }
    | { readonly kind: "backgrounded" }
    | { readonly kind: "server"; readonly reason?: ServerReason };

/**
 * Why the server refused, kept as data so the error page words it in the shown language: the HTTP status with the
 * problem's type and first field code, or the update prompt for client_upgrade_required. A problem's detail and title
 * are left out: they are server free text, which can carry URLs, addresses or credentials onto a shared screen.
 */
export type ServerReason =
    | { readonly status: number; readonly problemId?: string; readonly fieldCode?: string }
    | { readonly update: true };

export interface PlaybackExits {
    onBack(): void;
    /** A channel can also finish when Go to live passes the end of a short file. */
    onEnd(reason: EndReason, early?: boolean): void;
    /** After the viewer dismissed the error the player showed. */
    onError(error: PlaybackError): void;
    /** An abandoned start never takes ownership of an earlier save. */
    onMovieSession?(): void;
    /** Only a confirmed library movie position may invalidate cached Details. */
    onStopAccepted?(contentId: string): void;
}

export type AudioTracks = { readonly state: "loading" } | { readonly state: "failed" } | { readonly state: "ready"; readonly choices: readonly TrackChoice[] };

export interface RemotePlaybackState {
    readonly sessionId: string | undefined;
    readonly playbackAttemptId: string | undefined;
    readonly contentId: string;
    readonly fileId: string;
    readonly positionSeconds: number;
    readonly durationSeconds: number | undefined;
    readonly paused: boolean;
    /** It stands on a frame until the group's leader gets there. */
    readonly held?: true;
    readonly audioTrackId: string | undefined;
    readonly subtitleTrackId: string | undefined;
    readonly subtitlesOff: boolean;
    readonly presented: boolean;
    readonly busy: boolean;
    readonly hidden: boolean;
    readonly watchParty: boolean;
    readonly live: boolean;
    readonly extra: boolean;
}

export type RemoteControlName = "pause" | "unpause" | "play_pause" | "seek";
export type RemoteControlOutcome = { readonly status: "completed" } | { readonly status: "rejected"; readonly error?: string };
export interface RemoteStopOutcome {
    readonly accepted: boolean;
    readonly sessionId: string | undefined;
    readonly positionSeconds: number | undefined;
}
/** What a start that joined others took, in seconds. */
export interface RemoteAimed {
    readonly loadTime: number;
    /** Apart from loading the film. Undefined when nobody can tell. */
    readonly setup: number | undefined;
}
export interface RemotePlaybackPort {
    setGroupTransport(group: GroupTransport | undefined, failed?: boolean): void;
    remoteState(): RemotePlaybackState | undefined;
    subscribeRemote(listener: (state: RemotePlaybackState | undefined) => void): () => void;
    remoteControl(name: RemoteControlName, position?: number): Promise<RemoteControlOutcome>;
    remoteStop(): Promise<RemoteStopOutcome>;
    /** Where this screen is this instant, and whether a start would be on time. Undefined while nobody can tell. */
    remoteScreen(): RemoteScreen | undefined;
    remoteAimed(): RemoteAimed | undefined;
    /** Stands on its frame until `startRemote`. Without `keepHold` it plays on after a second. */
    holdRemote(): void;
    keepHold(): void;
    /** Holds, on another frame. */
    parkRemote(position: number): void;
    /** Starts the frame it stands on in so many seconds. */
    startRemote(delaySeconds: number): void;
    /** Closes the player a remote start opened. Resolves true once the server is known to hold no stream for it. */
    remoteAbandon(playbackAttemptId: string): Promise<boolean>;
}

export interface TrackView {
    readonly ai?: SubtitleAIView | undefined;
    /** The AI Subtitles… menu, present only when the server and this file offer something to run. */
    readonly aiMenu?: { readonly menu: AIMenu; /** Shown while a language relies on transcription. */ readonly quota: string | undefined; readonly quotaExhausted: boolean } | undefined;
    readonly quality?: { readonly choices: readonly TrackChoice[]; readonly selectedId: string | undefined };
    readonly audio: AudioTracks;
    readonly selectedAudioId: string | undefined;
    readonly subtitles: readonly TrackChoice[];
    /** Undefined: subtitles off. */
    readonly selectedSubtitleId: string | undefined;
    readonly subtitleMode: string;
    readonly change: TrackChange;
    /** A subtitle report is in flight. Subtitle choices can still queue; other track actions wait. */
    readonly reporting?: boolean;
    readonly notices: readonly string[];
    readonly subtitleTools?: { readonly search: SubtitleSearchView; readonly display?: SubtitleDisplayView; readonly overlay: boolean };
    /** The selected subtitle's Sync to Audio and Reset Timing state, when the server can retime it. */
    readonly syncTiming?: SyncTimingView | undefined;
    /** SECONDARY: other text tracks the app can draw under the primary one; present only while the app draws the primary. */
    readonly secondary?: { readonly choices: readonly TrackChoice[]; readonly selectedId: string | undefined } | undefined;
}

export interface RemoteNoticeView {
    readonly title: string;
    readonly message: string;
    readonly tone: "info" | "warning";
}

/** Apple's buffering prompt, undo pill and notice, drawn over loading and playback alike. */
export interface BufferingOverlay {
    readonly bufferingPill?: BufferingPillView | undefined;
    readonly bufferingNotice?: BufferingNoticeView | undefined;
    readonly remoteNotice?: RemoteNoticeView | undefined;
}

export type PlaybackView =
    /**
     * `status` is the card's status line (Apple's statusLabel) as a catalog key, so a language change redraws it; `shuffle` words the card
     * for a Shuffle, as Apple's does; `failure: "session"` marks a failed state that came from ending the session, before any lookup.
     */
    | { readonly phase: "completion"; readonly status: MessageKey; readonly state: "finalizing" | "resolving" | "ready" | "failed"; readonly next: PlayRequest | undefined; readonly retryable: boolean; readonly countdown?: number | undefined; readonly deck?: readonly PlayRequest[]; readonly shuffle?: true; readonly shuffleScopeLabel?: string | undefined; readonly shuffleActionError?: MessageKey | undefined; readonly failure?: "session"; readonly autoNext?: boolean; readonly offersKeepWatching?: true; readonly showConnectionLost?: boolean; /** The playing item's art, when nothing is next or the next is of the same show. */ readonly finishedBackdropUrl?: string | undefined; /** What the viewer finished: the series or the movie (silo-apple 199deab1). */ readonly finishedTitle?: string; /** The item that ended is an episode. */ readonly episode?: true }
    | ({ readonly phase: "loading"; readonly title: string; readonly detail?: "reconnecting" | "restoring"; readonly seekTarget?: number; /** A different file of a Shuffle pick follows: the screen forgets the last file's skip decisions. */ readonly nextPart?: true } & BufferingOverlay)
    | ({
          readonly phase: "playing" | "paused";
          readonly seriesTitle?: string | undefined;
          readonly seasonNumber?: number | undefined;
          readonly episodeNumber?: number | undefined;
          /** The series' episode labels and the episode's air date: a date-labeled episode is named by its date. */
          readonly episodeLabels?: string | undefined;
          readonly airDate?: string | undefined;
          readonly title: string;
          /** Source time. */
          readonly positionSeconds: number;
          readonly durationSeconds: number | undefined;
          readonly buffering: boolean;
          /** Up Next may still offer On Deck or a retry without a transport button. */
          readonly episodes?: boolean;
          readonly seriesId?: string | undefined;
          readonly returnTitle?: PlayRequest;
          readonly shelf?: { readonly kind: "episodes" | "upNext" | "deck"; readonly items: readonly PlayRequest[] };
          readonly nextButton?: "episode" | "shuffle";
          readonly upNext?: { readonly next: PlayRequest | undefined; readonly deck: readonly PlayRequest[]; readonly countdown: number | undefined; /** The countdown's full length, for the ring (Apple's `nextUpCountdownTotalSeconds`). */ readonly countdownTotal?: number; readonly status: string; readonly loading?: boolean; readonly failed?: boolean; readonly shuffle?: true; readonly shuffleScopeLabel?: string; readonly shuffleActionError?: MessageKey; /** The playing item's art, when nothing is next or the next is of the same show. */ readonly finishedBackdropUrl?: string | undefined; readonly finishedTitle?: string; readonly episode?: true };
          readonly resumePending?: boolean;
          readonly joinLiveOnPlay?: true;
          readonly transportCommandCount?: number;
          readonly tracks: TrackView;
          readonly hud?: PlayerHUD;
          readonly seekIntervals: { readonly backward: number; readonly forward: number };
          readonly previewKey?: string | undefined;
          readonly groupId?: string | undefined;
          /** `status`, `cueCount` and `instant` expose why the layer is empty: no sidecar, still loading, failed, or ready at this clock reading. */
          readonly captions?: CaptionsOverlayView | undefined;
          readonly skipMarker?: SkipMarker | undefined;
          readonly markers?: readonly TimelineMarker[] | undefined;
          /** The scheduled file on screen and its width over height, for the channel's logo. */
          readonly picture?: { readonly fileId: string; readonly aspect: number | undefined };
          readonly undoSkipSeconds?: number | undefined;
          readonly watchParty?: {
              readonly canPlayPause: boolean;
              readonly canSeek: boolean;
              readonly playbackEnded: boolean;
              readonly isBuffering: boolean;
              readonly isSeeking: boolean;
          } | undefined;
      } & BufferingOverlay)
    | { readonly phase: "error"; readonly title: string; readonly error: PlaybackError; readonly retryable?: boolean }
    | { readonly phase: "closed" };

/** What the player screen drives. */
export interface PlayerControls {
    readonly watchPartyAdapter?: WatchPartyPlaybackAdapter | undefined;
    setVideo(kind: "speed" | "aspect", value: string): void;
    toggleAutoNext(): void;
    retryChapters(): void;
    renewChapterPictures(): void;
    subscribe(listener: (view: PlaybackView) => void): () => void;
    togglePause(): void;
    setPaused(paused: boolean): void;
    /** The video Watch Companion reads for; undefined before the first frame and for a channel. */
    companionPlayback(): WatchCompanionPlayback | undefined;
    /** Sends the position now and returns it once the server accepted it. */
    reportCompanionProgress(): Promise<number | undefined>;
    pauseForCompanion(): void;
    resumeAfterCompanion(): void;
    /** SleepTimer.start(minutes:) (silo-apple 8b41df2e): a duration starts the timer over, 0 (Off) cancels it. */
    setSleepTimer(minutes: number): void;
    /** Source seconds, negative to go back. */
    seekBy(seconds: number): void;
    seekToSeconds(seconds: number): void;
    /** PlayerViewModel.performCreditsSkip: opens Up Next with a fixed 10 s countdown when credits reach EOF (#795). */
    skipCredits(seconds: number): void;
    back(): void;
    /** Ends the attempt. Visibility uses suspend/restore instead. */
    background(): void;
    /** App hide: suspend AVPlay, keep the session, and do not rely on timers firing. */
    suspend(): void;
    /** App show: revalidate authority, then restore the pipeline or reconnect. */
    restore(): void;
    dismissError(): void;
    selectAudio(trackId: string): void;
    /** Undefined turns subtitles off. */
    selectSubtitle(trackId: string | undefined): void;
    selectQuality(preference: string): void;
    retryTrackInfo(): void;
    retrySettings(): void;
    retryCompletion(): void;
    loadEpisodeRow(): void;
    playNext(request?: PlayRequest): void;
    /** Opens the manual Up Next panel. Apple tvOS `showNextUpNow`. */
    showUpNext(): void;
    cancelAutoplay(): void;
    /** PlayerViewModel.stopShuffling: cancels countdown, fires DELETE /shuffles/{id} without awaiting, and closes the player (#807). */
    stopShuffling(): void;
    /** PlayerViewModel.pickAnotherShufflePick: replaces the announced shuffle pick via POST /shuffles/{id}/skip (#778). */
    pickAnother(): void;
    keepWatching(): void;
    /** AI Subtitles…: one language choice; the controller picks translate, transcribe or both. */
    startSubtitleAI(language: string): void;
    /** Open: the viewer opened AI Subtitles…. Cancel stops the running job, Dismiss clears a failure or a finished job, Discard lets a request go out after one whose outcome is unknown. */
    subtitleAIAction(action: "open" | "cancel" | "dismiss" | "discard"): void;
    selectAIResult(id: string): void;
    subtitleTool(action: SubtitleToolAction): void;
    /** Sync to Audio for the subtitle with this sync key. */
    syncSubtitle(key: string): void;
    /** Reset Timing for the subtitle with this sync key. */
    resetSubtitleTiming(key: string): void;
    /** SECONDARY: undefined turns the second line off. */
    selectSecondarySubtitle(trackId: string | undefined): void;
    seekThumbnail(seconds: number, signal: AbortSignal, loadSheet: ThumbnailSheetLoader, source?: "chapter"): Promise<SeekThumbnail | undefined>;
    /** Select on the buffering pill: Lower quality on the prompt, Restore quality on the undo. */
    selectBufferingPrimary(): void;
    /** Keep quality on the buffering prompt. */
    selectBufferingKeep(): void;
    /** Back with a buffering pill up. True when it took the pill down, so the press ends there. */
    dismissBufferingPill(): boolean;
    /** A skip pill is on screen: a buffering pill waits for it, as Apple's does. */
    setSkipPillShown(shown: boolean): void;
    /** A language landed: send the current playback view again, so the names built into it read in that language. */
    refreshView(): void;
}

/** The tuner issues one request per airing. A pause between airings has no request. */
export interface ChannelVisit {
    readonly sleepTimer: AudiobookSleepTimer;
    releasing?: Promise<void>;
    pause: { readonly at: PlayRequest | undefined } | undefined;
    aspect: PlayerAspect;
    /** The track picked while paused, until the channel plays. */
    audio?: AVPlayTrackInfo | undefined;
}

export interface PlaybackDeps {
    readonly channel?: ChannelVisit;
    readonly session: NativeSession;
    readonly avplay: AVPlay;
    readonly clock: Clock;
    readonly randomBytes: RandomBytes;
    /**
     * `webapis.productinfo.getRealModel()` and the package version, for the server's device-quirk match.
     * `probeScope` holds the `webapis` both panel probes read; absent reads the page's own.
     */
    readonly device: { readonly model: string; readonly appVersion: string; readonly probeScope?: unknown };
    readonly exits: PlaybackExits;
    /** The profile spoiler owner. Absent reads as both switches off. */
    readonly spoilers?: () => EpisodeSpoilerSettings;
    /** Public per-install storage for the once-only leftover subtitle-delay clear. Never tokens. */
    readonly publicStorage?: PublicStorage;
    /** The profile's Resolution cap. Absent reads as no cap. Next-episode, On Deck and shuffle picks rank files by it. */
    readonly resolutionCap?: Pick<ResolutionCap, "quality" | "ready">;
    /** Shared debounced, retried writer for player device settings (#810). */
    readonly settingsFlusher?: PlayerSettingsFlusher;
    /** The app's last full startup settings read (silo-apple e7a40904). Absent reads them on every start. */
    readonly startupSettings?: StartupSettingsCache;
    /** Local Still Watching threshold (0 = Off, 1..20 consecutive auto-advances; default 3) (#796). */
    readonly stillWatchingThreshold?: () => number;
    /** Outbound `silo.playback-control.v2` WebSocket factory; enabled by `startPlayback` and remote-control tests. */
    readonly controlSocket?: RoomSocketFactory;
}

const PROGRESS_INTERVAL_MS = 10000;
/**
 * How long AVPlay may take to prepare a stream before the route counts as failed: a backstop for a prepare that hangs while the page still
 * runs. It cannot catch a playlist that freezes the page's JavaScript, which is checked before `open` instead (`playlistUnreadable`, #650).
 * A failed route is replanned, and the third replan that fails ends in the error page. The server keeps a fresh plan 90 s (protocol v3 §2.5).
 */
const STARTUP_TIMEOUT_MS = 15000;
/** A channel handoff waits this long for a server release before admitting the next slot. */
const CHANNEL_RELEASE_TIMEOUT_MS = STARTUP_TIMEOUT_MS;
/** Failed routes this client replans before giving up; the protocol allows up to 8. */
const MAX_RECOVERY_REPLANS = 3;
/** Apple's typed failure for a track its engine could not select (AetherEngine PlaybackErrorKind). */
const AUDIO_TRACK_SWITCH_FAILED = "audioTrackSwitchFailed";
/** Waits before resending an identical start, replan or stop that got no usable answer. */
const RESEND_DELAYS_MS = [1000, 2000];
/** AVPlay's display coordinates are in the app's 1920x1080 space. */
const SCREEN = { width: 1920, height: 1080 };
/** What a buffering replan asks for: a lower quality, the viewer's Restore quality, or the plan of the stream still playing after a lowering it cannot play. */
type BufferingReplanRole = "lower" | "restore" | "rollback";

/** Plain-text notices for the plan's degradation warnings a viewer can notice (protocol v3 §7.2). */
const WARNING_NOTICES: Readonly<Record<string, string>> = {
    subtitle_burn_in: "Subtitles are burned into the video.",
    audio_track_unavailable: "The chosen audio track isn't in this version, so its default track is playing.",
    subtitle_track_unavailable: "The chosen subtitles aren't available in this version, so subtitles are off.",
};

function awaitWithAbort(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const abort = () => reject(abortedError());
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        void promise.then(() => resolve(), reject).finally(() => signal.removeEventListener("abort", abort));
    });
}

/**
 * AVPlay's clock runs this far ahead of the picture and sound that a viewer gets. No API reports it.
 * shortcut: set by eye and ear on one S95C with a soundbar beside a phone, make it a setting if other TVs echo.
 */
const OUTPUT_DELAY_SECONDS = 0.3;
/** A seek ends before its frame is there. AetherPlaybackController+Sync.swift:175. */
const STILL_MS = 350;
/** AVPlay's clock moves as soon as Play is called (within 70 ms on an S95C, 2 January 2027), and only the picture comes later. */
const FIRST_PLAY_DELAY_SECONDS = OUTPUT_DELAY_SECONDS;
const PLAY_DELAY_KEY = "auger.remote.playDelay";

/** Only a refusal proves that a sent start left no stream. A lost or unreadable answer does not. */
function mayHoldStream(error: unknown): boolean {
    return !(error instanceof ApiError && error.status !== undefined && !error.transient);
}

export class PlaybackController implements PlayerControls, RemotePlaybackPort {
    readonly watchPartyAdapter: WatchPartyPlaybackAdapter;
    private readonly party: WatchPartyPlayer;
    private readonly upNext: UpNext;
    private readonly deps: PlaybackDeps;
    private readonly flusher: PlayerSettingsFlusher;
    private readonly ownsFlusher: boolean;
    private readonly controlSocket: PlaybackControlSocket | undefined;
    private readonly seekOutcomes = new WeakMap<Promise<void>, boolean>();
    private remoteReanchor: { readonly attempt: Attempt; readonly resolve: (moved: boolean) => void } | undefined;
    private remoteNotice: RemoteNoticeView | undefined;
    private cancelRemoteNotice: (() => void) | undefined;
    private readonly stillWatching = new PlayerStillWatchingGuard();
    /** PlayerViewModel.sleepTimer: one per player, so it runs on across Up Next into the next item. */
    private readonly sleepTimer: AudiobookSleepTimer;
    /** The sleep timer ran out while a successor was owed: it starts paused, as a Pause press during its load would hold it. */
    private sleepPausePending = false;
    private readonly readStillWatchingThreshold: () => number;
    private readonly stopFlusherCommit: () => void;
    private readonly transport: AVPlayTransport;
    private group: GroupTransport | undefined;
    /** The pause Watch Companion made, and what must still hold for closing it to undo it. */
    private companionPause: { readonly commandCount: number; readonly sessionId: string } | undefined;
    private attempt: Attempt | undefined;
    private holdingPicture = false;
    private latestMovie: { contentId: string; session: PlaybackSession } | undefined;
    private cancelStartup: (() => void) | undefined;
    private releaseStartupSeek: (() => void) | undefined;
    private shownError: PlaybackError | undefined;
    private traceSeq = 0;
    private current: PlaybackView = { phase: "closed" };
    private readonly listeners: ((view: PlaybackView) => void)[] = [];
    private readonly stopAuthority: () => void;
    private startupDue: number | undefined;
    /** The last view as the player built it, before the buffering pill and notice are added. */
    private base: PlaybackView = { phase: "closed" };
    /** Counts show() calls that reach the buffering sync, so a nested one can supersede its caller. */
    private shown = 0;
    /** Holds off `showPlayback` while `seekAbsolute` notifies the buffering controller right before closing or seeking AVPlay. */
    private suppressBufferingPlayback = false;
    /** The last `playback.buffering_quality_mode` read, kept for a later attempt whose read fails, as Apple keeps the device's cached value. */
    private lastBufferingMode: BufferingQualityMode | undefined;
    /** The device going offline or online is transport trouble for the buffering controller. */
    private readonly onConnectivity = (): void => {
        const attempt = this.active();
        if (attempt === undefined) return;
        this.syncBuffering(attempt);
        if (this.base.phase === "playing" || this.base.phase === "paused") this.showPlayback(attempt);
    };

    constructor(deps: PlaybackDeps) {
        this.deps = deps;
        const delay = Number(deps.publicStorage?.getItem(PLAY_DELAY_KEY));
        if (delay > 0 && delay <= 1) this.playDelaySeconds = delay;
        this.ownsFlusher = deps.settingsFlusher === undefined;
        this.readStillWatchingThreshold = deps.stillWatchingThreshold ?? (() => DEFAULT_STILL_WATCHING_THRESHOLD);
        this.sleepTimer = deps.channel?.sleepTimer ?? new AudiobookSleepTimer(deps.clock, () => this.sleepTimerDidExpire(), () => {
            const attempt = this.active();
            if (attempt !== undefined && !attempt.hidden) this.showPlayback(attempt);
        });
        this.flusher = deps.settingsFlusher ?? new PlayerSettingsFlusher(sessionPlayerSettingsTransport(deps.session), deps.clock, {
            scopeId: () => deps.session.activeProfile?.id ?? "default",
            signal: () => deps.session.authoritySignal,
            ...(deps.publicStorage === undefined ? {} : { storage: deps.publicStorage }),
        });
        this.stopFlusherCommit = this.flusher.onCommit(key => {
            if (key === AUTO_NEXT_KEY && this.attempt !== undefined) this.attempt.settingsEpoch += 1;
        });
        this.controlSocket = deps.controlSocket === undefined ? undefined : new PlaybackControlSocket({
            session: deps.session,
            client: { name: "Auger-Tizen", version: deps.device.appVersion },
            clock: deps.clock,
            socket: deps.controlSocket,
            onCommand: (command) => this.handleRemoteControlCommand(command),
            onChapterPicture: ({ sessionId, fileId, index, thumbnailUrl, thumbnailThumbhash }) => {
                const attempt = this.active();
                if (!attempt || attempt.session?.id !== sessionId || attempt.plan?.effectiveMediaFileId !== fileId) return;
                const chapters = attempt.hud.chapters;
                const chapter = chapters.find(item => item.index === index);
                if (!chapter || (chapter.thumbnailUrl === thumbnailUrl && chapter.thumbnailThumbhash === thumbnailThumbhash)) return;
                attempt.hud.chapters = chapters.map(item => item === chapter ? { ...item, thumbnailUrl, thumbnailThumbhash } : item);
                this.showPlayback(attempt);
            },
            onSessionEnded: (reason, error) => this.handleRemoteSessionEnded(reason, error),
        });
        this.transport = new AVPlayTransport(deps.avplay, deps.clock);
        this.party = new WatchPartyPlayer({
            attempt: () => this.attempt,
            failed: () => this.shownError !== undefined,
            draw: attempt => this.showPlayback(attempt),
            seek: (seconds, paused) => this.seekAbsolute(seconds, paused),
            start: request => this.startPlay(request, true),
            close: () => this.closeForRoom(),
        }, deps.avplay, deps.clock, this.transport);
        this.watchPartyAdapter = this.party.adapter;
        this.upNext = new UpNext({
            attempt: () => this.attempt,
            view: () => this.current,
            show: view => this.show(view),
            draw: attempt => this.showPlayback(attempt),
            start: (request, unattended, back) => this.startPlay(request, unattended, back),
            play: request => this.play(request),
            holdNext: () => { this.sleepPausePending = true; },
            resume: () => this.setPaused(false),
            close: reason => this.closePlayback(reason),
            seek: seconds => this.seekAbsolute(seconds),
            leave: attempt => this.leave(attempt, "abandon"),
            endSession: (attempt, refusedLate) => this.endSession(attempt, refusedLate),
            applyAutoNextRead: (attempt, epoch, value) => this.applyAutoNextRead(attempt, epoch, value),
            gated: () => this.stillWatchingGated(),
            canPaint: attempt => this.canApplyDisplayRect(attempt),
            paintRect: attempt => this.paintRect(attempt),
            flushPendingRect: attempt => this.flushPendingRect(attempt),
        }, { session: deps.session, clock: deps.clock, stillWatching: this.stillWatching, spoilers: deps.spoilers, resolutionCap: deps.resolutionCap });
        globalThis.addEventListener?.("online", this.onConnectivity);
        globalThis.addEventListener?.("offline", this.onConnectivity);
        this.stopAuthority = deps.session.onAuthorityChange(() => {
            const attempt = this.attempt;
            if (attempt === undefined || (!attempt.live && !this.upNext.finishing)) {
                return;
            }
            this.party.reset();
            this.upNext.cancel();
            this.leave(attempt, "abandon");
            this.attempt = undefined;
            this.show({ phase: "closed" });
            deps.exits.onEnd("authority_changed");
        });
    }

    /**
     * Track names, flags and Up Next's words are built into each view, so a language that lands while playback is paused has to send the view again.
     * The screen asks, once no Select is held; a loading, restoring, completion or error view is left as it is. It also puts the Up Next preview rectangle where the language now reads.
     */
    refreshView(): void {
        const attempt = this.attempt;
        if (this.current.phase !== "playing" && this.current.phase !== "paused") return;
        if (attempt === undefined) {
            // Natural end can precede the next tune. Pause still controls the channel in that interval.
            const channel = this.deps.channel;
            if (channel) this.show({
                ...this.current, phase: channel.pause ? "paused" : "playing",
                ...(this.current.hud && { hud: { ...this.current.hud, sleepTimer: this.sleepTimer.active ? this.sleepTimer.remainingSeconds : undefined } }),
            });
            return;
        }
        // The Up Next preview sits on the side the language reads from, so a direction that changes moves the video with the panel.
        if (attempt.prompt !== undefined) this.paintRect(attempt);
        this.showPlayback(attempt);
    }

    /** Starts a new attempt; one already running is stopped and never plays. */
    play(request: PlayRequest): void {
        this.sleepPausePending = false;
        this.startPlay(request, false);
    }

    private stillWatchingGated(): boolean {
        return this.stillWatching.shouldGate(this.readStillWatchingThreshold());
    }

    private startPlay(request: PlayRequest, preserveGuard: boolean, returnTitle?: PlayRequest): void {
        if (this.upNext.finishing) return;
        speedRetest.playbackStarting();
        const previous = this.attempt;
        if (!preserveGuard && previous !== undefined && previous.request.contentId !== request.contentId) {
            this.stillWatching.recordViewerAction();
        }
        if (previous !== undefined) {
            this.leave(previous, "stop");
        }
        const syncedWatchParty = this.party.attemptStarts(request);
        this.shownError = undefined;
        const bufferingQuality: BufferingBridge = new BufferingBridge(this.deps.clock, {
            issueReplan: (request, restore) => this.issueBufferingReplan(bufferingQuality, request, restore),
            changed: () => this.bufferingChanged(bufferingQuality),
            stalledChanged: () => this.bufferingChanged(bufferingQuality),
        });
        const signal = this.deps.session.authoritySignal;
        const attemptRef: { current?: Attempt } = {};
        const subtitles = new SubtitleSession(
            {
                session: this.deps.session,
                clock: this.deps.clock,
                publicStorage: this.deps.publicStorage,
                host: this.createSubtitleHost(attemptRef),
            },
            request,
            signal,
        );
        // Try Again sends the same request, but the server accepts its attempt id for one start only.
        const remoteId = request.remotePlaybackAttemptId === this.remoteAttempt?.request.remotePlaybackAttemptId ? undefined : request.remotePlaybackAttemptId;
        const playbackAttemptId = remoteId ?? this.newId();
        const hud = new HUDState(this.deps.clock);
        if (this.deps.channel) hud.aspect = this.deps.channel.aspect;
        const attempt: Attempt = {
            hud,
            bufferingQuality, bufferingMode: syncedWatchParty ? "never" : (this.lastBufferingMode ?? DEFAULT_BUFFERING_QUALITY_MODE), bufferingAdvertised: false, bufferingRestore: undefined, skipPillShown: false,
            autoNextSupported: false,
            promptSeconds: 30, promptDismissed: false, promptPending: false, promptLookedUp: false, prompt: undefined,
            offer: { ...(returnTitle && { returnTitle }), started: false, manual: false, credits: false, creditsCountdown: undefined, creditsDeadline: undefined, cancelCreditsTimer: undefined, episodeLoading: false, deckLoading: false, episodeSettled: false, episodeFailed: false, episode: undefined, deckSettled: false, deckFailed: false, episodeWindowRetried: false, deckWindowRetried: false, deckRetried: false, episodeManualRetried: false, deckManualRetried: false, deck: [], presentationFor: undefined, pickingAnother: undefined, pickAnotherError: undefined },
            rectPending: false,
            appliedRect: undefined,
            transportCommandCount: 0,
            autoNext: false, settingsEpoch: 0,
            introMode: "ask", skipRecap: false, skipCredits: false, skippedMarkers: new Set(), skippedRecaps: new Set(), pendingRecapSkip: undefined, undoSkip: undefined, pendingSkipUndo: undefined,
            groupSkip: undefined, refusedGroupSkip: undefined,
            subtitles,
            request,
            signal,
            ...((this.deps.channel || request.tvReceivedAt !== undefined) && { channelLoad: { waiting: new AbortController() } }),
            live: true,
            installationId: undefined,
            profileId: undefined,
            session: undefined,
            plan: undefined,
            planAttemptId: this.newId(),
            previewKey: this.newId(),
            queuedReanchorSeconds: undefined,
            pendingChannelAction: undefined,
            attemptedKeys: [],
            recoveries: 0,
            sourceSeconds: request.startSeconds ?? 0,
            paused: syncedWatchParty || (remoteId !== undefined && request.remoteStartPaused === true) || !!this.deps.channel?.pause || this.takeSleepPause(),
            qualityPreference: "auto",
            bandwidthCapKbps: undefined,
            autoBandwidthCapKbps: undefined,
            qualityPicked: false,
            seekIntervals: { backward: 10, forward: 10 },
            hdrEnabled: true,
            hdrPanel: { hdr10: false, hlg: false, dolbyVision: false },
            panelResolution: "1080p",
            lastAvplayError: undefined,
            lastSeekOutcome: undefined,
            trace: newTrace(++this.traceSeq),
            serverFeatures: [],
            trickplayEnabled: false,
            thumbnails: undefined,
            markers: undefined,
            started: false,
            sleepPauseAfterChange: false,
            presented: false,
            hidden: false,
            suspended: false,
            suspendedReady: false,
            deferredOpen: false,
            restoring: false,
            restoreOpen: undefined,
            resuming: false,
            recovery: undefined,
            recoveryPending: false,
            recoverySpec: undefined,
            recoveryRetryAt: 0,
            cancelRecovery: undefined,
            replacementStart: undefined,
            retirePredecessor: false,
            resumeGeneration: 0,
            progressDue: undefined,
            buffering: false,
            busy: false,
            tracks: undefined,
            trackRead: 0,
            change: { state: "idle" },
            changeFailure: undefined,
            endedDuringChange: false,
            stoppedEarlyAt: undefined,
            seekFailure: undefined,
            seekReanchoring: false,
            pauseAfterSeek: undefined,
            queuedSeekSeconds: undefined,
            seekTarget: undefined,
            queuedSkips: undefined,
            cancelTimer: undefined,
        };
        attemptRef.current = attempt;
        this.attempt = attempt;
        this.show({ phase: "loading", title: request.title });
        if (remoteId !== undefined) this.remoteAttempt = attempt;
        attempt.startup = this.begin(attempt, playbackAttemptId);
    }

    private remoteAttempt: Attempt | undefined;
    /** From Play to a frame the viewer sees move. Each start together teaches it, and the next launch goes on from there. */
    private playDelaySeconds = FIRST_PLAY_DELAY_SECONDS;

    setGroupTransport(group: GroupTransport | undefined, failed = false): void {
        const previous = this.group;
        this.group = group;
        const attempt = this.active();
        if (!attempt) return;
        if (previous !== group) attempt.refusedGroupSkip = undefined;
        // No leader is left to wait for.
        if (previous && !group) this.releaseHold(attempt);
        const skip = attempt.groupSkip;
        if (skip) {
            // Only this operation can earn the skip. An unrelated AVPlay seek may land first.
            const state = group?.seekState(skip.id);
            if (state !== "pending") attempt.groupSkip = undefined;
            if (state === undefined) {
                attempt.undoSkip = undefined;
                if (skip.recapKey !== undefined) attempt.skippedRecaps.delete(skip.recapKey);
                else attempt.skippedMarkers.delete(skip.marker);
                // Don't submit on every tick. Retry on re-entry or when the group changes.
                if (previous === group) attempt.refusedGroupSkip = skip.marker;
            }
        }
        this.showPlayback(attempt);
        if (failed) this.showRemoteNotice({ title: translate("remote.devices.failed"), message: "", tone: "warning" }, 6_000);
    }

    remoteState(): RemotePlaybackState | undefined {
        const attempt = this.active();
        if (attempt === undefined) return undefined;
        const plan = attempt.plan;
        const session = attempt.session;
        // What the viewer sees, which can differ from the plan after AVPlay switched the track itself.
        const subtitleTrackId = plan === undefined ? undefined : attempt.subtitles.shownSubtitleId(plan);
        return {
            sessionId: session?.id,
            // The other device knows its start by this id, which a replacement session does not keep.
            playbackAttemptId: (this.remoteAttempt === attempt ? undefined : session?.playbackAttemptId) ?? attempt.request.remotePlaybackAttemptId,
            contentId: attempt.request.contentId,
            fileId: plan?.effectiveMediaFileId ?? attempt.request.fileId,
            positionSeconds: attempt.started ? this.positionNow(attempt) : attempt.sourceSeconds,
            durationSeconds: plan?.durationSeconds,
            paused: attempt.pauseAfterSeek ?? attempt.paused,
            audioTrackId: plan?.selectedTracks.audio?.id,
            subtitleTrackId,
            subtitlesOff: plan === undefined ? attempt.request.subtitle?.kind === "off" : subtitleTrackId === undefined,
            presented: attempt.presented,
            busy: !attempt.started || attempt.busy || attempt.restoring || attempt.suspended || attempt.suspendedReady,
            hidden: attempt.hidden,
            ...(attempt.hold === undefined ? {} : { held: true as const }),
            watchParty: attempt.request.watchParty === true || this.party.synced(attempt),
            live: attempt.request.tvReceivedAt !== undefined || this.deps.channel !== undefined,
            extra: attempt.request.extra === true,
        };
    }

    // PlayerViewModel.swift:559-683 and AetherPlaybackController+Sync.swift:155-260 (silo-apple b4e4855e): a player that can only
    // start the frame it is parked on.

    remoteScreen(): RemoteScreen | undefined {
        const attempt = this.active();
        if (attempt?.plan === undefined || !attempt.presented || attempt.hidden || this.party.synced(attempt) || this.upNext.finishing || attempt.endedDuringChange) return undefined;
        const free = attempt.started && !attempt.busy && !attempt.buffering && !attempt.suspended && !attempt.suspendedReady && !restorePending(attempt) && attempt.recovery?.active !== true;
        const isRolling = free && !attempt.paused && attempt.hold === undefined;
        const position = free && !isRolling ? this.playerClock(attempt) ?? attempt.sourceSeconds : this.positionNow(attempt);
        const now = this.deps.clock.now();
        if (!free || isRolling) attempt.still = undefined;
        else if (attempt.still?.seconds !== position) attempt.still = { seconds: position, since: now };
        return { position, isRolling, isReady: free && (attempt.still === undefined || now - attempt.still.since >= STILL_MS), lead: this.playDelaySeconds + 0.08 };
    }

    remoteAimed(): RemoteAimed | undefined {
        const attempt = this.active(), aimed = attempt?.remoteAim, plan = attempt?.plan;
        if (attempt === undefined || aimed === undefined || plan === undefined) return undefined;
        const bitrate = plan.recipe?.bitrateKbps ?? plan.sourceBitrateKbps ?? aimed.bitrateKbps;
        const frame = this.playerClock(attempt) ?? attempt.sourceSeconds;
        // The server takes time of its own to convert a film, and near the end the start is not where the aim put it.
        const tells = plan.delivery === "original_http" && frame < (plan.durationSeconds ?? 0) - 6;
        return { loadTime: aimed.aim.loadTime(bitrate), setup: tells ? aimed.aim.setupUntil(frame, bitrate, this.deps.clock.now() / 1000) : undefined };
    }

    holdRemote(): void {
        const attempt = this.active();
        if (attempt === undefined || !attempt.started || attempt.hidden || restorePending(attempt)) return;
        this.beginHold(attempt);
        // A seek under way already stands still.
        if (this.transport.seeking === undefined) {
            try {
                if (this.deps.avplay.getState() === "PLAYING") this.deps.avplay.pause();
            } catch {
                return this.dropHold(attempt);
            }
        }
        if (attempt.paused) {
            attempt.paused = false;
            this.showPlayback(attempt);
        }
    }

    private beginHold(attempt: Attempt): void {
        this.dropHold(attempt);
        const limit = new RemoteHold(this.deps.clock.now() / 1000);
        const hold: NonNullable<Attempt["hold"]> = { limit, cancel: () => undefined };
        let looked = this.deps.clock.now();
        const watch = (): void => {
            hold.cancel = this.deps.clock.schedule(() => {
                if (attempt.hold !== hold) return;
                const now = this.deps.clock.now();
                // AVPlay's own seek can freeze the page for seconds (S95C), when nobody could renew it.
                if (now - looked > 500) limit.renew(now / 1000, true);
                looked = now;
                if (limit.isOver(now / 1000)) this.releaseHold(attempt);
                else watch();
            }, 100);
        };
        attempt.hold = hold;
        watch();
    }

    keepHold(): void {
        this.active()?.hold?.limit.renew(this.deps.clock.now() / 1000, this.remoteScreen()?.isReady === false);
    }

    parkRemote(position: number): void {
        this.holdRemote();
        if (this.active()?.hold) this.seekAbsolute(position);
    }

    startRemote(delaySeconds: number): void {
        this.holdRemote();
        const attempt = this.active(), hold = attempt?.hold, position = this.remoteScreen()?.position;
        if (attempt === undefined || hold === undefined || position === undefined) return;
        const seconds = (): number => this.deps.clock.now() / 1000;
        const when = seconds() + delaySeconds, delay = this.playDelaySeconds;
        hold.cancelStart = this.deps.clock.schedule(() => {
            if (attempt.hold !== hold) return;
            this.releaseHold(attempt);
            this.deps.clock.schedule(() => {
                if (this.active() !== attempt || this.remoteScreen()?.isRolling !== true) return;
                // What Play was early by is delay it did not need.
                const early = this.positionNow(attempt) - seconds() - (position - when);
                if (Math.abs(early) >= 0.5) {
                    // Too far off to learn from. A value that caused it must not stay.
                    this.playDelaySeconds = FIRST_PLAY_DELAY_SECONDS;
                    this.deps.publicStorage?.removeItem(PLAY_DELAY_KEY);
                    return;
                }
                this.playDelaySeconds = Math.min(1, Math.max(0, delay - early));
                this.deps.publicStorage?.setItem(PLAY_DELAY_KEY, String(this.playDelaySeconds));
            }, (when - seconds() + 0.35) * 1000);
        }, Math.max(0, delaySeconds - delay) * 1000);
    }

    private dropHold(attempt: Attempt): void {
        attempt.hold?.cancel();
        attempt.hold?.cancelStart?.();
        attempt.hold = undefined;
    }

    /** Whatever took the leader away, playback goes on from this frame. */
    private releaseHold(attempt: Attempt): void {
        if (attempt.hold === undefined) return;
        this.dropHold(attempt);
        // A seek under way plays on as it lands, and a new stream as it opens.
        if (this.active() !== attempt || !attempt.started || attempt.paused || attempt.hidden || this.transport.seeking !== undefined) return;
        try {
            this.deps.avplay.play();
        } catch {
            // The next Play tries again.
            attempt.paused = true;
        }
        this.showPlayback(attempt);
    }

    subscribeRemote(listener: (state: RemotePlaybackState | undefined) => void): () => void {
        return this.subscribe(() => listener(this.remoteState()));
    }

    remoteControl(name: RemoteControlName, position?: number): Promise<RemoteControlOutcome> {
        const state = this.remoteState();
        if (state?.sessionId === undefined) return Promise.resolve({ status: "rejected", error: "no_active_session" });
        return this.handleRemoteControlCommand({
            type: "command", commandId: `remote-${this.newId()}`, sessionId: state.sessionId, name,
            reason: undefined, issuedByKind: undefined, deadlineMs: undefined,
            payload: position === undefined ? {} : { position },
        });
    }

    async remoteStop(): Promise<RemoteStopOutcome> {
        const attempt = this.active();
        const session = attempt?.session;
        if (attempt === undefined || session === undefined) return { accepted: false, sessionId: session?.id, positionSeconds: undefined };
        const positionSeconds = this.reportPosition(attempt);
        // Closing first keeps progress and recovery from touching the session while its stop is out.
        this.cancelOwnedSleepTimer();
        this.endedByServer(attempt, "stop");
        try {
            await attempt.replacing;
            await attempt.release;
            // Nothing was sent when the Profile closed first.
            return { accepted: attempt.release !== undefined, sessionId: session.id, positionSeconds };
        } catch {
            return { accepted: false, sessionId: session.id, positionSeconds };
        }
    }

    async remoteAbandon(playbackAttemptId: string): Promise<boolean> {
        const attempt = this.remoteAttempt;
        if (attempt === undefined || attempt.request.remotePlaybackAttemptId !== playbackAttemptId) return true;
        if (this.attempt === attempt) this.closePlayback("back");
        if (attempt.session === undefined) await attempt.startup;
        try {
            await attempt.replacing;
            await attempt.release;
            return true;
        } catch {
            return false;
        }
    }

    subscribe(listener: (view: PlaybackView) => void): () => void {
        this.listeners.push(listener);
        listener(this.current);
        return () => {
            const index = this.listeners.indexOf(listener);
            if (index !== -1) {
                this.listeners.splice(index, 1);
            }
        };
    }

    diagnosticsDetails(): DiagnosticsPlanDetails | undefined {
        const attempt = this.attempt;
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined) return undefined;
        const { subtitleMode, subtitleTrack } = attempt.subtitles.diagnosticsSubtitle(plan);
        return {
            source: plan.source,
            ...(plan.sourceBitrateKbps === undefined ? {} : { sourceBitrateKbps: plan.sourceBitrateKbps }),
            ...(plan.durationSeconds === undefined ? {} : { durationSeconds: plan.durationSeconds }),
            ...(plan.streamProtocol === undefined ? {} : { streamProtocol: plan.streamProtocol }),
            ...(plan.streamContainer === undefined ? {} : { streamContainer: plan.streamContainer }),
            ...(plan.activeQuality === undefined ? {} : { activeQuality: plan.activeQuality }),
            subtitleMode,
            ...(subtitleTrack === undefined ? {} : {
                subtitleSource: subtitleTrack.source,
                subtitleDelivery: subtitleTrack.delivery,
                ...(subtitleTrack.codec === undefined ? {} : { subtitleCodec: subtitleTrack.codec }),
            }),
            positionSeconds: attempt.sourceSeconds,
            hdrEnabled: attempt.hdrEnabled,
            ...(attempt.lastAvplayError === undefined ? {} : { avplayError: attempt.lastAvplayError }),
            ...(attempt.recoveries > 0 ? { routeFallbacks: attempt.recoveries } : {}),
        };
    }

    /** The current attempt's structured trace for incident reports. Plan and settings appear only once this attempt reached them. */
    incidentTrace(): PlaybackAttemptTrace | undefined {
        return this.attempt === undefined ? undefined : this.traceOf(this.attempt);
    }

    /** The current attempt's live buffering evidence; a recovered chain's frozen trace keeps its own copy. */
    bufferingTrace(): BufferingEvidenceTrace | undefined {
        return this.attempt === undefined ? undefined : this.qualityOf(this.attempt);
    }

    private qualityOf(attempt: Attempt): BufferingEvidenceTrace {
        return attempt.bufferingQuality.evidence.trace({
            mode: attempt.bufferingMode, advertised: attempt.bufferingAdvertised, preference: attempt.qualityPreference, manualCapKbps: attempt.autoBandwidthCapKbps,
        });
    }

    /** The current attempt's latest definite audio/subtitle failure, with the live trace: a frozen playback chain is older than it. */
    mediaFailure(): { readonly trace: PlaybackAttemptTrace; readonly failure: MediaFailure } | undefined {
        const attempt = this.attempt;
        const failure = attempt?.trace.media.failure;
        return attempt === undefined || failure === undefined ? undefined : { trace: this.traceOf(attempt, true), failure };
    }

    /** What the current attempt selected and delivered for audio and subtitles, without names or text. Undefined until it has a plan. */
    mediaEvidence(): MediaEvidence | undefined {
        const attempt = this.attempt;
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined) return undefined;
        const media = attempt.trace.media;
        // AVPlay answers stream info only while playing or paused, and takes no call while a seek is out. Read once per transport.
        if (attempt.started && !attempt.busy && !attempt.hidden && !attempt.restoring && !attempt.suspended && this.transport.seeking === undefined && media.observedFor !== attempt.planAttemptId) {
            media.observedFor = attempt.planAttemptId;
            media.observed = readAvplayAudio(this.deps.avplay);
        }
        // Only the plan's ordinal names the source row; without it the source stays unknown rather than guessed.
        const ordinal = plan.selectedTracks.audio?.index;
        const version = attempt.tracks?.state === "ready" ? attempt.tracks.versions.find(candidate => candidate.fileId === plan.effectiveMediaFileId) : undefined;
        const source = ordinal === undefined ? undefined : version?.audio[ordinal];
        const { subtitleMode: mode, subtitleTrack: row, drawnBy, cues, syncMs, secondary } = attempt.subtitles.diagnosticsSubtitle(plan);
        return {
            audio: {
                language: source?.language,
                source: source === undefined ? undefined : { codec: source.codec, channels: source.channels },
                planned: plan.recipe === undefined ? undefined : { codec: plan.recipe.audioCodec, channels: plan.recipe.audioChannels },
                observed: media.observed,
            },
            subtitle: {
                mode,
                track: row === undefined ? undefined : { source: row.source, delivery: row.delivery, codec: row.codec, language: row.language, forced: row.forced, hearingImpaired: row.hearingImpaired },
                drawnBy,
                // AVPlay-drawn text has no file of Auger's to load, unless it stands in for one that failed.
                load: drawnBy === "overlay" || (drawnBy === "avplay" && media.load === "fallback") ? media.load : "not_needed",
                cues,
                syncMs,
                secondary,
            },
            switch: media.switch,
        };
    }

    /** `live` skips the recovered chain's freeze, for evidence recorded after it. */
    private traceOf(attempt: Attempt, live = false): PlaybackAttemptTrace {
        const trace = attempt.trace;
        if (!live && trace.frozen !== undefined) return trace.frozen;
        // A plan the server sent but this attempt refused before adopting it still describes the failure.
        const plan = attempt.plan ?? trace.received;
        const subtitle = attempt.request.subtitle?.kind ?? "auto";
        return {
            seq: trace.seq,
            chain: trace.chain,
            stage: trace.stage,
            done: trace.done,
            first: trace.first,
            http: trace.http,
            decision: trace.decision,
            firstAvplay: trace.firstAvplay,
            lastAvplay: trace.lastAvplay,
            resends: trace.resends,
            fallbacks: trace.fallbacks,
            reconnects: trace.reconnects,
            opened: trace.opened,
            shown: trace.shown,
            recovered: trace.recovered,
            exhausted: trace.exhausted,
            timedOut: trace.timedOut,
            steps: trace.steps.slice(),
            settings: trace.settingsRead ? { quality: attempt.qualityPreference, capKbps: attempt.bandwidthCapKbps, hdr: attempt.hdrEnabled } : undefined,
            hdrPanel: trace.hdrProbe === "unavailable" ? "unavailable" : { hdr10: attempt.hdrPanel.hdr10, hlg: attempt.hdrPanel.hlg, dolbyVision: attempt.hdrPanel.dolbyVision },
            request: { startSeconds: attempt.request.startSeconds, subtitle, audio: attempt.request.audioTrackId === undefined ? "default" : "track" },
            quality: this.qualityOf(attempt),
            plan: plan === undefined ? undefined : {
                delivery: plan.delivery,
                protocol: plan.streamProtocol,
                container: plan.streamContainer,
                quality: plan.activeQuality,
                sourceKbps: plan.sourceBitrateKbps,
                videoCodec: plan.source.videoCodec,
                width: plan.source.width,
                height: plan.source.height,
                dynamicRange: plan.source.dolbyVisionProfile !== undefined ? "dolby_vision" : plan.source.dynamicRange,
                startSeconds: plan.timeline.sourceStartSeconds,
                // Before adoption the position is the received plan's own start, not the plan it would replace.
                atSeconds: attempt.plan === undefined ? plan.timeline.sourceStartSeconds : attempt.sourceSeconds,
            },
        };
    }

    setVideo(kind: "speed" | "aspect", value: string): void {
        const attempt = this.active();
        if (attempt?.plan === undefined || attempt.busy || attempt.hidden || attempt.restoring) return;
        if (kind === "speed" && (this.group || this.party.synced(attempt))) return;
        this.stillWatching.recordViewerAction();
        attempt.hud.setVideo(this.deps.avplay, attempt.plan, kind, value);
        if (this.deps.channel && kind === "aspect" && attempt.hud.aspect === value) this.deps.channel.aspect = value;
        this.showPlayback(attempt);
    }

    retryChapters(): void {
        const attempt = this.active();
        if (attempt?.plan === undefined) return;
        this.readHUD(attempt, "retry");
        this.showPlayback(attempt);
    }

    renewChapterPictures(): void {
        const attempt = this.active();
        if (attempt && !this.deps.channel) this.readHUD(attempt, "renew");
    }

    toggleAutoNext(): void {
        // The finished card's toggle (PlayerView.autoPlayToggle) acts on the ended attempt.
        const attempt = this.active() ?? this.upNext.finished;
        if (attempt === undefined || !attempt.autoNextSupported || this.party.synced(attempt)) return;
        // PlayerViewModel.setNextUpAutoPlayEnabled -> PlayerSettings.setAutoPlayNextEpisode -> PlayerSettingsFlusher:
        // the local value changes and the countdown updates at once, while the flusher debounces, retries transient
        // failures, and holds exhausted writes for Settings without showing an error in the player.
        const enabled = !attempt.autoNext;
        this.stillWatching.recordViewerAction();
        attempt.settingsEpoch += 1;
        attempt.autoNext = enabled;
        if (attempt.live) this.upNext.autoNextChanged(attempt);
        this.showPlayback(attempt);
        if (!attempt.live) this.upNext.autoNextChanged(attempt);
        this.flusher.enqueue(AUTO_NEXT_KEY, enabled, "profile_device");
    }

    /** A settings read may apply Auto-play only if no press came after it started, and never over an unsettled local write. */
    private applyAutoNextRead(attempt: Attempt, epoch: number, serverValue: boolean): void {
        if (epoch !== attempt.settingsEpoch) return;
        const unsettled = this.flusher.unsettledValue(AUTO_NEXT_KEY);
        attempt.autoNext = typeof unsettled === "boolean" ? unsettled : serverValue;
    }

    companionPlayback(): WatchCompanionPlayback | undefined {
        const attempt = this.active();
        const plan = attempt?.plan;
        const session = attempt?.session;
        if (attempt === undefined || plan === undefined || session === undefined || !attempt.started || attempt.hidden || attempt.suspended) return undefined;
        if (this.deps.channel !== undefined || attempt.request.tvReceivedAt !== undefined) return undefined;
        const language = attempt.subtitles.diagnosticsSubtitle(plan).subtitleTrack?.language;
        return {
            contentId: attempt.request.contentId,
            fileId: plan.effectiveMediaFileId,
            playbackAttemptId: session.playbackAttemptId,
            positionSeconds: this.reportPosition(attempt),
            isPaused: attempt.pauseAfterSeek ?? attempt.paused,
            isMovie: attempt.request.episode !== true && attempt.request.seriesId === undefined,
            hasTextSubtitles: plan.subtitle.inventory.some(track => !isBitmapFormat(track.codec)),
            // The server refuses a tag it cannot read; without one it goes by the profile.
            subtitleLanguage: canonicalLanguageKey(language) === undefined ? undefined : language?.replaceAll("_", "-"),
        };
    }

    async reportCompanionProgress(): Promise<number | undefined> {
        const attempt = this.active();
        const session = attempt?.session;
        if (attempt === undefined || session === undefined) return undefined;
        await session.progress;
        if (this.active() !== attempt || attempt.session !== session) return undefined;
        const position = this.reportPosition(attempt);
        const receipt = await this.sendProgress(attempt);
        // A late answer about a replaced session says nothing of this one.
        if (this.active() !== attempt || attempt.session !== session) return undefined;
        return receipt?.outcome === "applied" || receipt?.outcome === "replayed" ? position : undefined;
    }

    /** PlayerViewModel.pauseForCompanion (silo-apple ba1fe4df): reading pauses only solo playback. */
    pauseForCompanion(): void {
        this.companionPause = undefined;
        const attempt = this.active();
        if (attempt?.session === undefined || this.group || this.party.synced(attempt) || attempt.sleepPauseAfterChange || (attempt.pauseAfterSeek ?? attempt.paused)) return;
        if (!this.applyPaused(attempt, true)) attempt.sleepPauseAfterChange = true;
        this.companionPause = { commandCount: attempt.transportCommandCount, sessionId: attempt.session.id };
    }

    /** Any play or pause since, from the remote, a phone or the sleep timer, is the newer wish and stays. */
    resumeAfterCompanion(): void {
        const pause = this.companionPause;
        this.companionPause = undefined;
        const attempt = this.active();
        if (pause === undefined || attempt === undefined || this.group || this.party.synced(attempt) || attempt.session?.id !== pause.sessionId || attempt.transportCommandCount !== pause.commandCount) return;
        this.applyPaused(attempt, false);
    }

    togglePause(): void {
        const attempt = this.active();
        if (attempt !== undefined) this.setPaused(!(this.group?.pendingPaused ?? attempt.pauseAfterSeek ?? attempt.paused));
        else if (this.deps.channel) this.setPaused(!this.deps.channel.pause);
    }

    private cameUpPaused(attempt: Attempt): boolean {
        const pause = this.deps.channel?.pause;
        return pause !== undefined && pause.at !== attempt.request;
    }

    setPaused(paused: boolean): void {
        const attempt = this.active();
        if (attempt) {
            // Play or Pause keeps a seek that is still waiting, such as the timeline's, and decides how it lands.
            const waiting = attempt.pendingChannelAction;
            attempt.pendingChannelAction = typeof waiting === "object" ? { ...waiting, paused } : undefined;
        }
        const channel = this.deps.channel;
        if (channel) {
            if (paused) channel.pause ??= { at: attempt?.request };
            else if (attempt?.started && this.cameUpPaused(attempt)) return this.goLive();
            else channel.pause = undefined;
            if (!attempt) return this.refreshView();
        }
        if (attempt === undefined) return;
        if (this.party.requestPause(attempt, paused)) return;
        if (this.group) {
            this.stillWatching.recordViewerAction();
            return this.group.requestPause(this.newId(), paused);
        }
        if (this.applyPaused(attempt, paused)) {
            if (!paused) delete attempt.offer.sleepHeld;
        } else if (paused && attempt.request.tvReceivedAt !== undefined && changeHoldsBusy(attempt)) {
            attempt.pendingChannelAction ??= "pause";
        }
    }

    setSleepTimer(minutes: number): void {
        this.sleepTimer.start(minutes);
    }

    private cancelOwnedSleepTimer(): void {
        if (!this.deps.channel) this.sleepTimer.cancel();
    }

    private takeSleepPause(): boolean {
        const pending = this.sleepPausePending;
        this.sleepPausePending = false;
        return pending;
    }

    /**
     * PlayerViewModel.sleepTimerDidExpire (silo-apple 8b41df2e): a party member leaves, which closes the player. Otherwise playback
     * pauses as a Pause press does, so a load under way starts paused, and Up Next stops counting down: after the end there is nothing
     * to pause, and the countdown would start the next item while the viewer sleeps. A shuffle advance in flight is cancelled too.
     */
    private sleepTimerDidExpire(): void {
        const attempt = this.attempt;
        if (attempt !== undefined && this.party.synced(attempt)) {
            this.back();
            return;
        }
        const owed = this.upNext.sleep();
        const live = this.active();
        if (live === undefined) {
            // The ended item's successor is owed: it starts paused.
            this.sleepPausePending = owed;
            return;
        }
        if (!live.started || live.suspended || live.suspendedReady) {
            live.paused = true;
            return;
        }
        if (!this.applyPaused(live, true)) {
            live.sleepPauseAfterChange = true;
        }
        this.showPlayback(live);
    }

    /** Applies the pause a busy change held back. It is not a newer wish, so Watch Companion still owns the one it asked for. */
    private pauseAfterChange(attempt: Attempt): void {
        attempt.sleepPauseAfterChange = false;
        const owned = this.companionPause?.commandCount === attempt.transportCommandCount ? this.companionPause : undefined;
        this.applyPaused(attempt, true);
        if (owned !== undefined) this.companionPause = { ...owned, commandCount: attempt.transportCommandCount };
    }

    private applyPaused(attempt: Attempt, paused: boolean): boolean {
        if (!paused) attempt.sleepPauseAfterChange = false;
        this.stillWatching.recordViewerAction();
        attempt.transportCommandCount++;
        // The start that was to follow must not undo a pause.
        if (paused) this.dropHold(attempt);
        // A seek reanchor replaces the transport; preparation must use the latest intent.
        if (!attempt.started) {
            if (attempt.presented || this.deps.channel) {
                attempt.paused = paused;
                return true;
            }
            return false;
        }
        // AVPlay rejects play and pause while seekTo is outstanding. Keep the request and apply it when the seek ends.
        if (attempt.busy && this.transport.seeking !== undefined && !changeHoldsBusy(attempt)) {
            attempt.pauseAfterSeek = paused;
            this.showPlayback(attempt);
            return true;
        }
        // The restore applies the latest intent when it answers.
        if (attempt.hidden || restorePending(attempt)) {
            attempt.paused = paused;
            return true;
        }
        if (attempt.paused === paused) { this.showPlayback(attempt); return true; }
        if (attempt.busy && !attempt.subtitles.isReporting && !(attempt.change.state === "changing" && attempt.change.kind === "quality")) {
            return false;
        }
        try {
            if (paused) {
                this.deps.avplay.pause();
            } else {
                this.deps.avplay.play();
            }
            attempt.paused = paused;
            this.showPlayback(attempt);
            return true;
        } catch {
            // Not allowed in the player's state right now; the next key press tries again.
            this.showPlayback(attempt);
            return false;
        }
    }

    /**
     * PlayerViewModel.queueSkipDebounce (RelativeSeek.target(current:pending:delta:)): the target already asked for, the queued one first,
     * never the position from before that seek. A reanchor queued behind a subtitle switch is the newest target too (#756).
     */
    private newestPosition(attempt: Attempt): number {
        // A seek outside the stream's window reloads it, so AVPlay is not seeking while the server answers.
        const seeking = attempt.seekReanchoring || (attempt.busy && this.transport.seeking !== undefined);
        const pending = seeking ? attempt.queuedSeekSeconds ?? attempt.seekTarget : undefined;
        const waiting = attempt.pendingChannelAction;
        const channelTarget = typeof waiting === "object" ? waiting.seconds : waiting === "live" ? this.livePosition() : undefined;
        return pending ?? channelTarget ?? attempt.queuedReanchorSeconds ?? attempt.sourceSeconds;
    }

    seekBy(seconds: number): void {
        const attempt = this.active();
        if (attempt === undefined) return;
        if (this.party.requestSkip(attempt, seconds)) return;
        const target = (this.group?.pendingSeek ?? this.newestPosition(attempt)) + seconds;
        if (this.requestSharedSeek(attempt, target)) return;
        const inFlight = attempt.busy && this.transport.seeking !== undefined;
        const skips = attempt.queuedSeekSeconds === undefined ? [] : attempt.queuedSkips;
        this.applySeek(attempt, target);
        if (inFlight && attempt.queuedSeekSeconds !== undefined && skips !== undefined) attempt.queuedSkips = [...skips, seconds];
    }

    retrySettings(): void {
        const attempt = this.attempt;
        if (this.shownError?.kind === "settings" && attempt !== undefined && !attempt.signal.aborted && attempt.signal === this.deps.session.authoritySignal) this.play(attempt.request);
    }

    async seekThumbnail(seconds: number, signal: AbortSignal, loadSheet: ThumbnailSheetLoader, source?: "chapter"): Promise<SeekThumbnail | undefined> {
        // Apple keeps a file's previews through a replan of that file (PlayerViewModel.swift:349-366), so a subtitle switch,
        // which holds nothing, still previews (#757). A seek or quality change in flight is still a barrier.
        const active = this.active();
        const attempt = active !== undefined && active.started && !active.busy ? active : undefined;
        const fileId = attempt?.plan?.effectiveMediaFileId;
        if (attempt === undefined || fileId === undefined || !attempt.trickplayEnabled) return undefined;
        // Keyed by file, as Apple's contentId#fileId cache: a provider for another file is never reused, whichever path adopted the plan.
        if (attempt.thumbnails !== undefined && attempt.thumbnails.fileId !== fileId) this.clearThumbnails(attempt);
        const provider = attempt.thumbnails ?? new SeekThumbnails(this.deps.session, this.deps.clock, attempt.request.contentId, fileId);
        attempt.thumbnails = provider;
        const tile = source === "chapter" ? await provider.chapter(seconds, signal, loadSheet) : await provider.load(seconds, signal, loadSheet);
        return attempt.live && attempt.thumbnails === provider && !attempt.busy && !signal.aborted ? tile : undefined;
    }

    private clearThumbnails(attempt: Attempt): void {
        attempt.thumbnails?.destroy();
        attempt.thumbnails = undefined;
    }

    livePosition(): number {
        const attempt = this.attempt;
        return attempt ? Math.max(0, scheduledPosition(attempt.request, this.deps.clock.now()) + (attempt.channelTime?.offset ?? 0)) : 0;
    }

    channelResume(programId: string) {
        const attempt = this.active();
        if (!attempt?.presented || !attempt.plan || !attempt.channelTime) return undefined;
        const tracks = attempt.subtitles.chosenTracks(attempt.plan);
        return {
            programId, play: attempt.request, ...attempt.channelTime, position: this.newestPosition(attempt),
            info: attempt.hud.channelInfo(attempt.channelTime.fileId),
            audio: tracks.audio?.id, subtitle: tracks.subtitle?.id,
        };
    }

    goLive(): void {
        if (this.deps.channel) this.deps.channel.pause = undefined;
        const attempt = this.active();
        if (!attempt) return this.refreshView();
        if (attempt.request.tvReceivedAt === undefined) return;
        if (!attempt.started) {
            attempt.pendingChannelAction = undefined;
            attempt.paused = false;
            return;
        }
        this.seekChannel(attempt, "live");
    }

    private seekChannel(attempt: Attempt, target: "live" | { readonly seconds: number; readonly paused?: boolean | undefined }): void {
        if (changeHoldsBusy(attempt) || attempt.subtitles.subtitleSwitchOut) {
            attempt.pendingChannelAction = target;
            return;
        }
        attempt.pendingChannelAction = undefined;
        const seconds = target === "live" ? this.livePosition() : target.seconds;
        const duration = attempt.plan?.durationSeconds;
        if (target === "live" && duration && seconds >= duration) return this.closePlayback("completed");
        const paused = target === "live" ? false : target.paused;
        // A seek already on its way queues only the position, and reads whether to pause when it ends.
        if (paused !== undefined && attempt.busy && this.transport.seeking !== undefined) attempt.pauseAfterSeek = paused;
        this.seekAbsolute(seconds, paused);
    }

    private requestSharedSeek(attempt: Attempt, seconds: number): boolean {
        if (this.party.requestSeek(attempt, seconds)) return true;
        if (!this.group) return false;
        this.stillWatching.recordViewerAction();
        this.requestGroupSeek(this.group, attempt, seconds);
        return true;
    }

    private requestGroupSeek(group: GroupTransport, attempt: Attempt, seconds: number, id = this.newId()): void {
        group.requestSeek(id, Math.max(0, Math.min(seconds, attempt.plan?.durationSeconds ?? Infinity)));
    }

    seekToSeconds(seconds: number): void {
        const attempt = this.active();
        if (attempt !== undefined && this.requestSharedSeek(attempt, seconds)) return;
        this.applySeek(attempt, seconds);
    }

    private applySeek(attempt: Attempt | undefined, seconds: number): void {
        this.stillWatching.recordViewerAction();
        if (attempt?.request.tvReceivedAt !== undefined) {
            // The viewer's last Play, Pause or Go to live still counts while the track change holds AVPlay. Only replace the seek target.
            const waiting = attempt.pendingChannelAction;
            const paused = waiting === "live" ? false : waiting === "pause" ? true : waiting?.paused;
            if (paused !== false && this.deps.channel && (attempt.paused || this.deps.channel.pause)) this.deps.channel.pause = { at: attempt.request };
            return this.seekChannel(attempt, { seconds, paused });
        }
        this.seekAbsolute(seconds);
    }

    skipCredits(seconds: number): void {
        const attempt = this.active();
        if (attempt === undefined || !attempt.started || attempt.busy) return;
        if (this.party.requestSeek(attempt, seconds)) return;
        this.stillWatching.recordViewerAction();
        if (this.group && this.upNext.creditsEndTime(attempt, seconds) === undefined) return this.requestGroupSeek(this.group, attempt, seconds);
        this.upNext.performCreditsSkip(attempt, seconds, !!this.group);
    }

    private seekAbsolute(seconds: number, requestedPaused?: boolean): void {
        const attempt = this.active();
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined || (!attempt.started && !attempt.seekReanchoring)) {
            return;
        }
        const duration = plan.durationSeconds;
        const limit = attempt.request.tvReceivedAt === undefined ? Infinity : this.livePosition();
        const target = Math.max(0, Math.min(seconds, duration ?? Infinity, limit));
        if (attempt.seekReanchoring) {
            if (!attempt.hidden && !attempt.restoring) attempt.queuedSeekSeconds = target === attempt.seekTarget ? undefined : target;
            return;
        }
        if (attempt.busy) {
            if (this.transport.seeking !== undefined && !changeHoldsBusy(attempt) && !attempt.hidden && !attempt.restoring) {
                attempt.queuedSeekSeconds = target;
                attempt.queuedSkips = undefined;
                attempt.queuedReanchorSeconds = undefined;
            }
            return;
        }
        // runQueuedReanchor drains the queue before calling us. A target still there is being replaced.
        if (attempt.queuedReanchorSeconds !== undefined) {
            this.settlePendingRecapSkip(attempt, attempt.pendingRecapSkip, false);
        }
        if (attempt.undoSkip === target) attempt.undoSkip = undefined;
        // AVPlay takes no seek until the restore answers: it runs then.
        if (restorePending(attempt)) {
            attempt.queuedReanchorSeconds = target;
            return;
        }
        const local = seekableAt(plan, target);
        // A reanchor closes AVPlay and would race the switch's replan: it waits for the answer, as in-window seeks need not.
        if (!local && attempt.subtitles.subtitleSwitchOut) {
            attempt.queuedReanchorSeconds = target;
            return;
        }
        // A newer seek that runs now replaces any reanchor still queued (#756).
        attempt.queuedReanchorSeconds = undefined;
        attempt.pauseAfterSeek = requestedPaused;
        attempt.busy = true;
        this.clearThumbnails(attempt);
        // The buffering controller must see the seek begin: the buffering that follows belongs to it.
        this.suppressBufferingPlayback = true;
        try {
            this.syncBuffering(attempt);
        } finally {
            this.suppressBufferingPlayback = false;
        }
        this.party.publish(attempt);
        attempt.lastSeekOutcome = "pending";
        if (!local) {
            if (requestedPaused !== undefined) attempt.paused = requestedPaused;
            attempt.pauseAfterSeek = undefined;
            attempt.seekReanchoring = true;
            attempt.seekTarget = target;
            // An open or partial window has no bytes there yet: the server re-anchors the timeline.
            this.closeTransport();
            attempt.started = false;
            this.showLoading(attempt, undefined);
            this.party.publish(attempt);
            void this.replan(attempt, plan, "seek_reanchor", target, undefined);
            return;
        }
        const transport = this.transport.generation;
        attempt.seekTarget = target;
        const pendingRecapSkip = attempt.pendingRecapSkip;
        let syncOutcome: boolean | undefined;
        let seekPromise: Promise<void> | undefined;
        const settled = (moved: boolean): void => {
            this.settlePendingRecapSkip(attempt, pendingRecapSkip, moved);
            syncOutcome = moved;
            if (seekPromise !== undefined) this.seekOutcomes.set(seekPromise, moved);
            if (transport !== this.transport.generation || !attempt.live) {
                attempt.pauseAfterSeek = undefined;
                attempt.queuedSeekSeconds = undefined;
                attempt.queuedSkips = undefined;
                return;
            }
            attempt.busy = false;
            attempt.lastSeekOutcome = moved ? "moved" : "failed";
            this.party.publish(attempt);
            if (moved) {
                attempt.sourceSeconds = target;
            }
            const failure = attempt.seekFailure;
            attempt.seekFailure = undefined;
            const pauseAfterSeek = attempt.pauseAfterSeek;
            attempt.pauseAfterSeek = undefined;
            // Skips queued behind a seek that did not move count from where playback still is, not from the failed target, each held at
            // 0 and the end as it was when pressed, so a failed seek and a landed one end in the same place.
            const queued = !moved && attempt.queuedSkips !== undefined && attempt.queuedSeekSeconds !== undefined
                ? attempt.queuedSkips.reduce((at, skip) => Math.max(0, Math.min(at + skip, duration ?? Number.MAX_VALUE)), attempt.sourceSeconds)
                : attempt.queuedSeekSeconds;
            attempt.queuedSeekSeconds = undefined;
            attempt.queuedSkips = undefined;
            if (failure !== undefined) {
                if (pauseAfterSeek !== undefined) attempt.paused = pauseAfterSeek;
                this.routeFailed(attempt, failure);
                return;
            }
            if (queued !== undefined) {
                this.finishSkipSeek(attempt, moved);
                this.seekAbsolute(queued, pauseAfterSeek);
                this.showPlayback(attempt);
                return;
            }
            if (pauseAfterSeek !== undefined && pauseAfterSeek !== attempt.paused) {
                if (attempt.hidden || attempt.restoring) {
                    attempt.paused = pauseAfterSeek;
                } else {
                    try {
                        if (pauseAfterSeek) this.deps.avplay.pause();
                        else this.deps.avplay.play();
                        attempt.paused = pauseAfterSeek;
                    } catch {
                        // The platform still refuses play or pause; the next key tries again.
                    }
                }
            }
            // A hold that ended during this seek.
            if (!attempt.paused && attempt.hold === undefined && !attempt.hidden && !attempt.restoring && this.deps.avplay.getState() === "PAUSED") {
                try { this.deps.avplay.play(); } catch { attempt.paused = true; }
            }
            if (moved) {
                this.upNext.moved(attempt);
            }
            this.flushPendingRect(attempt);
            this.finishSkipSeek(attempt, moved);
            this.showPlayback(attempt);
            // A switch that settled while this seek held the controls left its queued subtitle choice for now (#738).
            if (!attempt.busy && attempt.change.state !== "changing") {
                attempt.subtitles.onSeekSettled();
            }
        };
        try {
            this.transport.seekTo(Math.round((target - plan.timeline.timelineOffsetSeconds) * 1000), settled);
            seekPromise = this.transport.seeking;
            if (seekPromise !== undefined && syncOutcome !== undefined) this.seekOutcomes.set(seekPromise, syncOutcome);
        } catch {
            settled(false);
        }
        if (this.attempt === attempt && attempt.live && this.transport.seeking !== undefined) {
            this.showPlayback(attempt);
        }
    }

    background(): void {
        if (this.upNext.finishing) {
            this.back();
            return;
        }
        const attempt = this.active();
        if (attempt !== undefined) {
            this.fail(attempt, { kind: "backgrounded" }, true);
        }
    }

    suspend(): void {
        if (this.upNext.finishing) {
            this.back();
            return;
        }
        this.sleepTimer.reconcile();
        const attempt = this.active();
        if (attempt === undefined || attempt.hidden) {
            return;
        }
        if (attempt.prompt !== undefined) this.upNext.cancelAutoplay();
        attempt.resumeGeneration += 1;
        attempt.restoring = false;
        attempt.hidden = true;
        this.dropHold(attempt);
        this.controlSocket?.setVisible(false);
        if (this.party.synced(attempt)) attempt.paused = true;
        attempt.queuedSeekSeconds = undefined;
        attempt.queuedSkips = undefined;
        // A backgrounded app is paused to the buffering controller: nothing waits, prompts or lowers unseen.
        this.syncBuffering(attempt);
        this.capturePosition(attempt);
        this.party.publish(attempt);
        this.holdTimers(attempt);
        // The pending restore suspends the stream itself when it answers.
        if (attempt.restoreOpen !== undefined) return;
        const seek = this.transport.seeking;
        if (seek !== undefined) {
            const transport = this.transport.generation;
            void seek.then(() => {
                if (this.attempt === attempt && attempt.live && transport === this.transport.generation && (attempt.hidden || attempt.restoring)) {
                    this.capturePosition(attempt);
                    if (!attempt.suspended && !attempt.suspendedReady) this.suspendTransport(attempt);
                }
            });
            return;
        }
        this.suspendTransport(attempt);
    }

    private suspendTransport(attempt: Attempt): void {
        const state = this.deps.avplay.getState();
        if ((state === "PLAYING" || state === "PAUSED" || state === "READY") && this.deps.avplay.suspend !== undefined) {
            try {
                this.deps.avplay.suspend();
                if (state === "READY") {
                    attempt.suspendedReady = true;
                } else {
                    attempt.suspended = true;
                }
            } catch {
                attempt.suspended = false;
                attempt.suspendedReady = false;
            }
        }
    }

    restore(): void {
        const attempt = this.attempt;
        if (attempt === undefined || !attempt.live || !attempt.hidden || attempt.restoring) {
            return;
        }
        attempt.hidden = false;
        this.sleepTimer.reconcile();
        if (this.attempt !== attempt || !attempt.live || this.shownError !== undefined) {
            return;
        }
        attempt.restoring = true;
        this.showLoading(attempt, "restoring");
        const generation = attempt.resumeGeneration + 1;
        void this.resumeVisible(attempt).finally(() => {
            if (attempt.resumeGeneration === generation) attempt.restoring = false;
        });
    }

    back(): void {
        this.closePlayback("back");
    }

    private closePlayback(reason: "back" | "completed"): void {
        this.cancelOwnedSleepTimer();
        this.upNext.close();
        if (this.shownError !== undefined) {
            this.dismissError();
            return;
        }
        const attempt = this.attempt;
        const notifyExit = this.party.synced(attempt);
        this.party.reset();
        const early = attempt?.stoppedEarlyAt !== undefined;
        if (attempt !== undefined) {
            this.leave(attempt, reason === "completed" && this.deps.channel && !early ? "hold" : "stop");
        }
        this.attempt = undefined;
        if (reason === "completed" && this.deps.channel) this.refreshView();
        else this.show({ phase: "closed" });
        if (notifyExit) this.watchPartyAdapter.playerDidExit();
        if (reason === "completed") this.deps.exits.onEnd(reason, early);
        else this.deps.exits.onBack();
    }

    selectAudio(trackId: string): void {
        const attempt = this.changeable();
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined) {
            return;
        }
        if (!audioChoices(attempt, plan).some((choice) => choice.id === trackId)) {
            return;
        }
        this.stillWatching.recordViewerAction();
        if (trackId === plan.selectedTracks.audio?.id) {
            saveEpisodeTrack(this.deps.session, attempt, { plan, kind: "audio" });
            return;
        }
        requestSwitch(attempt, "audio");
        // Omitting a subtitle from a track_change turns it off, so the shown one is named again.
        const subtitle = attempt.subtitles.chosenTracks(plan).subtitle;
        this.changeTracks(attempt, plan, { audio: { id: trackId }, ...(subtitle === undefined ? {} : { subtitle }) });
    }

    selectSubtitle(trackId: string | undefined): void {
        this.stillWatching.recordViewerAction();
        this.active()?.subtitles.selectSubtitle(trackId);
    }

    retryTrackInfo(): void {
        const attempt = this.active();
        if (attempt !== undefined && attempt.tracks?.state === "failed") {
            this.readTracks(attempt);
        }
    }

    startSubtitleAI(language: string): void {
        this.active()?.subtitles.startSubtitleAI(language);
    }

    subtitleAIAction(action: "open" | "cancel" | "dismiss" | "discard"): void {
        this.active()?.subtitles.subtitleAIAction(action);
    }

    syncSubtitle(key: string): void {
        this.active()?.subtitles.syncSubtitle(key);
    }

    resetSubtitleTiming(key: string): void {
        this.active()?.subtitles.resetSubtitleTiming(key);
    }

    selectAIResult(id: string): void {
        this.active()?.subtitles.selectAIResult(id);
    }

    subtitleTool(action: SubtitleToolAction): void {
        this.active()?.subtitles.applyTool(action);
    }

    selectSecondarySubtitle(trackId: string | undefined): void {
        const attempt = this.active();
        if (attempt === undefined || attempt.plan === undefined || attempt.hidden || attempt.restoring) return;
        this.stillWatching.recordViewerAction();
        attempt.subtitles.selectSecondarySubtitle(trackId);
    }

    selectBufferingPrimary(): void {
        this.attempt?.bufferingQuality.selectPrimary();
    }

    selectBufferingKeep(): void {
        this.attempt?.bufferingQuality.selectKeep();
    }

    dismissBufferingPill(): boolean {
        return this.active()?.bufferingQuality.back() ?? false;
    }

    setSkipPillShown(shown: boolean): void {
        const attempt = this.active();
        if (attempt === undefined || attempt.skipPillShown === shown) return;
        attempt.skipPillShown = shown;
        this.syncBuffering(attempt);
    }

    selectQuality(preference: string): void {
        const attempt = this.changeable();
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined || preference === attempt.qualityPreference || !qualityChoices(plan).some((choice) => choice.id === preference)) {
            return;
        }
        attempt.attemptedKeys.length = 0;
        attempt.recoveries = 0;
        attempt.busy = true;
        attempt.subtitles.onTransportChangeStarted();
        this.clearThumbnails(attempt);
        attempt.change = { state: "changing", kind: "quality" };
        this.showPlayback(attempt);
        const selected = attempt.subtitles.chosenTracks(plan);
        const offered = plan.availableQualities.find((quality) => quality.label === preference);
        const cap = preference === "auto" ? attempt.autoBandwidthCapKbps
            : offered !== undefined && !offered.preservesSource && offered.bitrateKbps !== undefined && offered.bitrateKbps > 0 ? offered.bitrateKbps : undefined;
        attempt.bufferingQuality.pickSent();
        void this.replan(attempt, plan, "quality_change", attempt.sourceSeconds, undefined, selected, { qualityPreference: preference, bandwidthCapKbps: cap });
    }

    get showingSessionEnd(): boolean {
        return this.shownError?.kind === "terminal" && this.shownError.reason === "playback_session_ended";
    }

    dismissError(): void {
        const error = this.shownError;
        if (error === undefined) {
            return;
        }
        this.cancelOwnedSleepTimer();
        const attempt = this.attempt;
        const ended = this.showingSessionEnd;
        const notifyExit = !ended && this.party.synced(attempt);
        this.shownError = undefined;
        this.party.reset();
        if (attempt !== undefined && attempt.live) {
            this.leave(attempt, "stop");
        }
        this.attempt = undefined;
        this.show({ phase: "closed" });
        if (ended) this.deps.exits.onEnd("ended_by_server");
        else this.deps.exits.onError(error);
        if (notifyExit) this.watchPartyAdapter.playerDidExit();
    }

    /** Stops playback without an exit callback, for a parent that is tearing the screen down. */
    destroy(): void {
        if (this.holdingPicture) {
            this.holdingPicture = false;
            this.closeTransport();
        }
        this.cancelOwnedSleepTimer();
        this.party.reset();
        this.upNext.cancel();
        const attempt = this.attempt;
        if (attempt !== undefined) {
            this.leave(attempt, "stop");
        }
        this.attempt = undefined;
        this.settleRemoteReanchor(false);
        this.controlSocket?.stop();
        this.clearRemoteNotice();
        this.stopFlusherCommit();
        if (this.ownsFlusher) this.flusher.destroy();
        this.stopAuthority();
        globalThis.removeEventListener?.("online", this.onConnectivity);
        globalThis.removeEventListener?.("offline", this.onConnectivity);
        this.listeners.length = 0;
    }

    // --- planning ---

    /** The Info pane's catalog detail and the file's chapters, read once the plan shows its first frame. HUDState skips what it holds. */
    private readHUD(attempt: Attempt, action?: "retry" | "renew"): void {
        const fileId = attempt.plan?.effectiveMediaFileId;
        if (fileId !== undefined) attempt.hud.read(this.deps.session, attempt.request.contentId, fileId, attempt.signal, () => this.showPlayback(attempt), action);
    }

    /** `epoch` and `unsettled` are Auto-play's presses and unsent local write from before the read. */
    private adoptStartupSettings(attempt: Attempt, settings: StartupSettings, epoch: number, unsettled: SettingValue | undefined): void {
        const nextUpEnabled = attempt.request.shuffleId !== undefined || settings.nextUpEnabled;
        attempt.promptSeconds = nextUpEnabled === false || attempt.request.extra === true ? undefined : settings.promptSeconds;
        attempt.introMode = settings.introMode;
        attempt.skipRecap = settings.skipRecap;
        attempt.skipCredits = settings.skipCredits;
        // A Watch Party's buffering mode is the room's.
        if (!this.party.synced(attempt)) {
            attempt.bufferingMode = settings.bufferingMode;
            this.lastBufferingMode = settings.bufferingMode;
        }
        attempt.autoNextSupported = settings.autoNextSupported && nextUpEnabled === true;
        if (attempt.autoNextSupported && typeof unsettled === "boolean") attempt.autoNext = unsettled;
        if (attempt.autoNextSupported && settings.autoNext !== undefined) this.applyAutoNextRead(attempt, epoch, settings.autoNext);
        attempt.hdrEnabled = settings.hdrEnabled;
        attempt.seekIntervals = settings.seekIntervals;
        attempt.qualityPreference = settings.qualityPreference ?? AUTO_QUALITY;
        attempt.bandwidthCapKbps = settings.bandwidthCapKbps;
        attempt.autoBandwidthCapKbps = settings.bandwidthCapKbps;
    }

    private features(attempt: Attempt): readonly string[] {
        return clientFeatures(attempt.bufferingAdvertised);
    }

    /** `ignore` keeps a limit another profile on this TV learned from lowering plans while the viewer has the feature off. */
    private learnedLimit(attempt: Attempt): { readonly learned_limit: "ignore" } | Record<string, never> {
        return attempt.bufferingAdvertised && attempt.bufferingMode === "never" ? { learned_limit: "ignore" } : {};
    }

    /** As Apple's start: the probe estimate names its source, and only to a server that takes sources. */
    private startBufferingMembers(attempt: Attempt, hasEstimate: boolean): Pick<StartPlaybackBody, "bandwidth_estimate_source" | "learned_limit"> {
        return { ...(attempt.bufferingAdvertised && hasEstimate ? { bandwidth_estimate_source: "probe" as const } : {}), ...this.learnedLimit(attempt) };
    }

    /**
     * The buffering members of a replan. The controller's own replan carries its estimate, source,
     * learned limit and observed throughput; the player's other replans repeat a kept estimate so a
     * lowering holds. Source and limit go only to a server that advertises the feature.
     */
    private replanBufferingMembers(attempt: Attempt, operation: ReplanOperation, request: ReplanRequest | undefined): Pick<ReplanPlaybackBody, "bandwidth_estimate_kbps" | "bandwidth_estimate_source" | "learned_limit" | "observed_throughput_kbps"> {
        const estimate = request !== undefined ? request.bandwidthEstimateKbps : operation === "quality_change" ? undefined : attempt.bufferingQuality.clientReplan(operation)?.bandwidthEstimateKbps;
        const limit = request?.learnedLimit ?? this.learnedLimit(attempt).learned_limit;
        const advertised = attempt.bufferingAdvertised;
        const source = advertised && estimate !== undefined ? request?.bandwidthEstimateSource : undefined;
        return {
            ...(estimate === undefined ? {} : { bandwidth_estimate_kbps: estimate }),
            ...(source === undefined ? {} : { bandwidth_estimate_source: source }),
            ...(advertised && limit !== undefined ? { learned_limit: limit } : {}),
            ...(source !== undefined && request?.observedThroughputKbps !== undefined ? { observed_throughput_kbps: request.observedThroughputKbps } : {}),
        };
    }

    /** The buffering controller's `quality_change`, sent like the viewer's switch but recorded as nobody's pick. */
    private issueBufferingReplan(bridge: BufferingBridge, request: ReplanRequest, restore: boolean): boolean {
        const live = this.active();
        if (live === undefined || live.bufferingQuality !== bridge) return false;
        const attempt = this.changeable();
        const plan = attempt?.plan;
        if (attempt === undefined || plan === undefined || attempt.recovery?.active === true || attempt.hidden || attempt.restoring) {
            // Restore quality is the viewer's answer: it goes out once the replan or reload in flight settles.
            if (restore) {
                live.bufferingRestore = request;
                return true;
            }
            return false;
        }
        const offered = plan.availableQualities.find((quality) => quality.label === request.qualityPreference);
        const cap = request.qualityPreference === AUTO_QUALITY ? attempt.autoBandwidthCapKbps
            : offered !== undefined && !offered.preservesSource && offered.bitrateKbps !== undefined && offered.bitrateKbps > 0 ? offered.bitrateKbps : undefined;
        attempt.attemptedKeys.length = 0;
        attempt.recoveries = 0;
        attempt.busy = true;
        this.clearThumbnails(attempt);
        attempt.change = { state: "changing", kind: "quality" };
        this.showPlayback(attempt);
        attempt.subtitles.onTransportChangeStarted();
        void this.replan(attempt, plan, "quality_change", attempt.sourceSeconds, undefined, attempt.subtitles.chosenTracks(plan), { qualityPreference: request.qualityPreference, bandwidthCapKbps: cap }, request, restore ? "restore" : "lower");
        return true;
    }

    private bufferingChanged(bridge: BufferingBridge): void {
        const attempt = this.attempt;
        if (attempt === undefined || !attempt.live || attempt.bufferingQuality !== bridge) return;
        if (this.base.phase === "loading") this.show(this.base);
        else if ((this.base.phase === "playing" || this.base.phase === "paused") && !attempt.hidden && !attempt.restoring && !this.suppressBufferingPlayback) {
            this.showPlayback(attempt);
        }
    }

    /** Hands the buffering controller whatever the playback facts changed. */
    private syncBuffering(attempt: Attempt): void {
        const online = currentNetwork().online;
        const snapshot: BufferingSnapshot = {
            hasActiveLoad: attempt.plan !== undefined,
            wantsToPlay: !attempt.paused,
            // A suspended transport that has not been resumed is a reload, whatever AVPlay reports meanwhile.
            started: attempt.started && !attempt.suspended && !attempt.suspendedReady,
            buffering: attempt.buffering,
            // A replan that reloads the stream is a reload; any other busy time is a seek, local or re-anchored.
            seekInFlight: attempt.busy && !changeHoldsBusy(attempt),
            reloadInProgress: attempt.restoring || attempt.suspended || attempt.suspendedReady || attempt.resuming || attempt.recovery?.active === true || (attempt.busy && changeHoldsBusy(attempt)),
            reachedEnd: this.upNext.finishing || attempt.endedDuringChange,
            playheadMs: Math.round(attempt.sourceSeconds * 1000),
            suspended: attempt.hidden,
            connectionTrouble: !online || attempt.recovery?.active === true,
        };
        attempt.bufferingQuality.setCompetingPill(attempt.prompt !== undefined || attempt.hidden || attempt.skipPillShown);
        attempt.bufferingQuality.sync(snapshot);
        const restore = attempt.bufferingRestore;
        if (restore !== undefined && this.changeable() === attempt && attempt.recovery?.active !== true) {
            attempt.bufferingRestore = undefined;
            this.issueBufferingReplan(attempt.bufferingQuality, restore, true);
        }
    }

    /**
     * The estimate a start may send, and the newest stored reading as diagnostics evidence. The estimate is the highest stored reading
     * still current on this server and network, as Apple's start sends it. Never a probe or a read: with no reading, on a metered link
     * or on a server without a speed test it is absent.
     */
    private storedEstimate(capabilities: PlaybackCapabilities): { readonly kbps: number | undefined; readonly speed: SpeedEvidence } {
        if (!capabilities.features.includes(CONNECTION_SPEED_FEATURE) || capabilities.bandwidthProbeUrl === undefined) return { kbps: undefined, speed: "unsupported" };
        const network = currentNetwork();
        if (!network.online || network.metered) return { kbps: undefined, speed: network.online ? "metered" : "offline" };
        const key = readingsKey(this.deps.session.http.base.baseUrl, this.deps.session.account?.id, network.transport);
        const now = this.deps.clock.now();
        const maxAgeSeconds = capabilities.bandwidthProbeMaxAgeSeconds ?? FALLBACK_MAX_AGE_SECONDS;
        return { kbps: bandwidthReadings.freshEstimateKbps(key, now, maxAgeSeconds), speed: storedSpeed(bandwidthReadings.newest(key), now, maxAgeSeconds) };
    }

    private reportedPlayback(attempt: Attempt): Pick<StartPlaybackBody, "client_capabilities" | "client_playback_context"> {
        const report = { panel: attempt.hdrPanel, preference: { hdrEnabled: attempt.hdrEnabled } };
        return {
            client_capabilities: clientCapabilities(report, attempt.panelResolution),
            client_playback_context: playbackContext(this.deps.device.model, this.deps.device.appVersion, report),
        };
    }

    private async begin(attempt: Attempt, playbackAttemptId: string): Promise<void> {
        attempt.trace.hdrProbe = probeHdr(this.deps.device.probeScope);
        attempt.hdrPanel = hdrPanelFor(attempt.trace.hdrProbe);
        attempt.panelResolution = resolutionFor(probeUhd(this.deps.device.probeScope));
        const session = this.deps.session;
        const readSignal = attempt.channelLoad?.waiting.signal ?? attempt.signal;
        let watch: PreparedChannelFile | undefined;
        let requestedFile: string | undefined;
        let decision: PlaybackDecision;
        let startSent = false;
        let startAnswer: unknown;
        const trace = attempt.trace;
        try {
            enterStage(trace, "capabilities");
            const capabilities = await session.call({ ...operations.playbackCapabilities(), profileScoped: true, signal: readSignal });
            speedRetest.capabilitiesRead(session, capabilities);
            const profile = session.activeProfile;
            if (!attempt.live) {
                return;
            }
            const installationId = capabilities.installationId;
            if (
                capabilities.state !== "available" ||
                !capabilities.allowed ||
                capabilities.protocolVersions.indexOf(3) === -1 ||
                installationId === undefined ||
                profile === undefined
            ) {
                this.fail(attempt, { kind: "unavailable" }, false);
                return;
            }
            attempt.installationId = installationId;
            attempt.profileId = profile.id;
            attempt.trickplayEnabled = capabilities.features.includes("trickplay_v1");
            attempt.bufferingAdvertised = capabilities.features.includes(BUFFERING_QUALITY_FEATURE);
            reachedStage(trace, "capabilities");
            enterStage(trace, "settings");
            // PlayerViewModel.refreshSettingsFromServerIfStale (silo-apple e7a40904): a repeat Play reuses a fresh full read instead of
            // waiting on a dozen settings requests. A Watch Party's buffering mode is the room's, so it always reads.
            const cache = this.party.synced(attempt) ? undefined : this.deps.startupSettings;
            const epoch = attempt.settingsEpoch;
            const unsettled = this.flusher.unsettledValue(AUTO_NEXT_KEY);
            let settings = cache?.fresh();
            if (settings === undefined) {
                const token = cache?.begin();
                const read = await readStartupSettings(spec => {
                    if (!attempt.live) throw abortedError();
                    return session.call({ ...spec, profileScoped: true, signal: readSignal });
                }, attempt.bufferingMode, attempt.request.tvReceivedAt !== undefined);
                if (!attempt.live) return;
                if (read === undefined) {
                    this.fail(attempt, { kind: "settings" }, false);
                    return;
                }
                settings = read.settings;
                if (token !== undefined && read.complete) cache?.store(token, settings);
            }
            this.adoptStartupSettings(attempt, settings, epoch, unsettled);
            trace.settingsRead = true;
            reachedStage(trace, "settings");
            const request = attempt.request;
            const seriesId = episodeSeriesId(attempt);
            if (seriesId) {
                await Promise.race([
                    waitForEpisodeTrackSaves(session, seriesId),
                    sleep(this.deps.clock, STARTUP_TIMEOUT_MS, this.deps.session.authoritySignal, abortedError).catch(() => undefined),
                ]);
                if (!attempt.live) return;
            }
            let version: { fileId: string; offset: number } | undefined = request.tvResume;
            watch = request.tvWatch?.();
            if (!watch && request.tvReceivedAt !== undefined && !request.tvResume && settings.qualityPreference !== undefined) {
                requestedFile = request.fileId;
                watch = await session.call({ ...liveTV.prepareChannelFile(request.contentId, requestedFile), profileScoped: true, signal: readSignal }).catch(() => undefined);
                if (!attempt.live) return;
            }
            if (watch?.detail) {
                if (!watch.detail.versions.some(file => file.fileId === request.fileId)) {
                    return this.fail(attempt, { kind: "playback_failed" }, false);
                }
                if (!request.tvResume && settings.qualityPreference !== undefined) version = channelVersion(watch.detail, request.fileId, settings.qualityPreference);
            }
            const channel = this.deps.channel;
            const load = attempt.channelLoad;
            if (channel?.releasing && load) {
                await awaitWithAbort(channel.releasing, load.waiting.signal);
                if (!attempt.live) return;
            }
            enterStage(trace, "start");
            const stored = this.storedEstimate(capabilities);
            const estimateKbps = stored.kbps;
            attempt.bufferingQuality.evidence.startRead(stored.speed, estimateKbps);
            // The Server maps the position sent with this start. The programme clock keeps running while we wait.
            let scheduledAtStart = request.tvReceivedAt === undefined ? undefined : scheduledPosition(request, this.deps.clock.now());
            const aimed = playbackAttemptId === request.remotePlaybackAttemptId ? request.remoteAim : undefined;
            if (aimed) {
                // PlaybackSessionBridge.startPosition (silo-apple b4e4855e): on Auto the server converts what takes more than 80% of the line.
                const limit = Math.min(attempt.bandwidthCapKbps ?? Infinity, attempt.qualityPreference === "auto" && estimateKbps !== undefined ? estimateKbps * 0.8 : Infinity);
                const bitrateKbps = aimed.bitrateKbps === undefined ? undefined : Math.min(aimed.bitrateKbps, limit);
                const aim = new RemoteAim(aimed.line, aimed.setup, estimateKbps);
                attempt.remoteAim = { aim, bitrateKbps };
                const position = aim.position(bitrateKbps, this.deps.clock.now() / 1000);
                // It has to have something left to start.
                attempt.sourceSeconds = Math.max(0, request.durationSeconds ? Math.min(position, request.durationSeconds - 5) : position);
            }
            const body: StartPlaybackBody = {
                installation_id: installationId,
                protocol_version: 3,
                client_features: this.features(attempt),
                file_id: version?.fileId ?? request.fileId,
                profile_id: profile.id,
                playback_attempt_id: playbackAttemptId,
                quality_preference: attempt.qualityPreference,
                ...(attempt.bandwidthCapKbps === undefined ? {} : { bandwidth_cap_kbps: attempt.bandwidthCapKbps }),
                ...(estimateKbps === undefined ? {} : { bandwidth_estimate_kbps: estimateKbps }),
                ...this.startBufferingMembers(attempt, estimateKbps !== undefined),
                subtitle_fidelity_preference: "compatible",
                ...(scheduledAtStart !== undefined ? {
                    origin: "tv", progress_persistence: "client",
                    start_position: Math.max(0, Math.min(request.tvResume?.position ?? Infinity, scheduledAtStart + (version?.offset ?? 0))),
                } : aimed ? { start_position: attempt.sourceSeconds } : request.startSeconds === undefined ? {} : { start_position: request.startSeconds }),
                ...(request.audioTrackId === undefined ? {} : { audio_track_id: request.audioTrackId }),
                ...(request.tvResume?.subtitle ? { subtitle_track_id: request.tvResume.subtitle } : request.subtitleTrackId ? { subtitle_track_id: request.subtitleTrackId } : subtitleStart(request)),
                ...(request.allowAlternateVersions === undefined ? {} : { allow_alternate_versions: request.allowAlternateVersions }),
                ...this.reportedPlayback(attempt),
            };
            // A sent start can still allocate a session after the viewer leaves.
            const send = (start: StartPlaybackBody) => {
                startSent = true;
                // Once the player closed, resend() reports every refusal as an abort. The server's own answer says whether a stream may exist.
                const pending = this.resend(attempt, () => session.call({
                    ...operations.startPlayback(start), profileScoped: true, signal: attempt.signal,
                }).catch((error: unknown) => { startAnswer = error; throw error; }));
                if (load) load.start = { decision: pending, id: start.playback_attempt_id };
                return pending;
            };
            let resume = request.tvResume;
            try {
                decision = await send(body);
            } catch (error) {
                if (!attempt.live || body.origin !== "tv" || body.file_id === request.fileId || !(error instanceof ApiError && error.status === 404)) throw error;
                // The chosen file vanished. The scheduled file has its own tracks, position and start identity.
                const { audio_track_id, subtitle_track_id, ...fallback } = body;
                playbackAttemptId = this.newId();
                resume = undefined;
                scheduledAtStart = scheduledPosition(request, this.deps.clock.now());
                decision = await send({ ...fallback, file_id: request.fileId, playback_attempt_id: playbackAttemptId,
                    start_position: scheduledAtStart });
            }
            if (!attempt.live) {
                if (!channel && decision.outcome === "playable") {
                    this.release(attempt, new PlaybackSession(decision.sessionId, playbackAttemptId));
                }
                return;
            }
            if (scheduledAtStart !== undefined && decision.outcome === "playable") {
                const plan = decision.plan;
                // A fresh start joins live. A resume starts behind live, so only a file switch moves the live point.
                const offset = resume
                    ? resume.offset + (plan.effectiveMediaFileId === body.file_id ? 0 : plan.timeline.sourceStartSeconds - body.start_position!)
                    : plan.timeline.sourceStartSeconds - scheduledAtStart;
                attempt.channelTime = { fileId: plan.effectiveMediaFileId, offset };
            }
        } catch (error) {
            noteApiError(trace, error);
            if (startSent && mayHoldStream(startAnswer ?? error)) this.awaitRelease(attempt, Promise.reject(error));
            if (attempt.live) {
                this.fail(attempt, startFailure(error), false);
            }
            return;
        } finally {
            if (attempt.channelLoad) delete attempt.channelLoad.start;
        }
        if (decision.outcome !== "playable") {
            if (attempt.live) {
                const failure = traceDecision(attempt.trace, decision);
                this.fail(attempt, failure.kind === "terminal" && failure.reason === "no_alternate_version" && watch?.detail && only4K(watch.detail)
                    ? { ...failure, only4K: true } : failure, false);
            }
            return;
        }
        this.adoptSession(attempt, new PlaybackSession(decision.sessionId, playbackAttemptId));
        this.syncControlSocket(attempt);
        this.party.publish(attempt);
        this.scheduleProgress(attempt);
        reachedStage(trace, "start");
        enterStage(trace, "subtitles");
        attempt.trace.received = decision.plan;
        attempt.sourceSeconds = decision.plan.timeline.sourceStartSeconds;
        if (this.party.synced(attempt) && decision.plan.effectiveMediaFileId !== attempt.request.fileId) {
            this.fail(attempt, { kind: "terminal", reason: "room_source_unavailable", message: translate("watchParty.player.versionUnavailable"), retryable: false }, true);
            return;
        }
        if (attempt.request.allowAlternateVersions === false && decision.plan.effectiveMediaFileId !== attempt.request.fileId) {
            this.fail(attempt, { kind: "terminal", reason: "version_unavailable", message: "The selected version is no longer available. Choose another version in Details.", retryable: false }, true);
            return;
        }
        const restored = attempt.request.tvResume;
        if (restored?.fileId === decision.plan.effectiveMediaFileId) {
            if (restored.info) attempt.hud.seedChannelFile(restored.fileId, restored.info);
            return this.adopt(attempt, decision.plan, decision.serverFeatures);
        }
        if (attempt.request.tvReceivedAt !== undefined) {
            const plan = decision.plan;
            const audioId = plan.selectedTracks.audio?.id;
            let file = watch?.file(plan.effectiveMediaFileId, audioId);
            if (!file && requestedFile !== plan.effectiveMediaFileId) {
                file = await session.call({
                    ...liveTV.channelFile(attempt.request.contentId, plan.effectiveMediaFileId, audioId),
                    profileScoped: true, signal: readSignal,
                }).catch(() => undefined);
            }
            if (!attempt.live) return;
            attempt.hud.seedChannelFile(plan.effectiveMediaFileId, file);
            // A missing optional watch detail leaves the server's selection intact.
            if (!file) return this.adopt(attempt, plan, decision.serverFeatures);
            return attempt.subtitles.resolveInitialSubtitles(plan, decision.serverFeatures, file);
        }
        // The server already chose the track the start named.
        if (attempt.request.subtitleTrackId !== undefined && attempt.request.subtitleTrackId === decision.plan.subtitle.trackId) return this.adopt(attempt, decision.plan, decision.serverFeatures);
        await attempt.subtitles.resolveInitialSubtitles(decision.plan, decision.serverFeatures);
    }

    private createSubtitleHost(attemptRef: { current?: Attempt }): SubtitleHost {
        const avplay = this.deps.avplay;
        const nativeText: NativeTextPort = {
            get canSelectInStream(): boolean {
                return avplay.getTotalTrackInfo !== undefined && avplay.setSelectTrack !== undefined && avplay.setSilentSubtitle !== undefined;
            },
            listTextTracks: () => {
                if (avplay.getTotalTrackInfo === undefined) return undefined;
                try { return parseAVPlayTextTracks(avplay.getTotalTrackInfo()); }
                catch { return undefined; }
            },
            selectTextTrack: (index) => {
                if (avplay.setSelectTrack === undefined) return false;
                try { avplay.setSelectTrack("TEXT", index); return true; }
                catch { return false; }
            },
            setSilentSubtitle: (hidden) => {
                if (avplay.setSilentSubtitle === undefined) return false;
                try { avplay.setSilentSubtitle(hidden); return true; }
                catch { return false; }
            },
        };

        const currentAttempt = (): Attempt | undefined => {
            const attempt = attemptRef.current;
            return attempt !== undefined && attempt.live && this.attempt === attempt ? attempt : undefined;
        };

        return {
            nativeText,
            snapshot: () => {
                const attempt = attemptRef.current;
                if (attempt === undefined) {
                    return { live: false, plan: undefined, started: false, presented: false, busy: false, hidden: false, restoring: false, recoveryActive: false, sourceSeconds: 0, audioVersions: undefined };
                }
                return {
                    live: attempt.live && this.attempt === attempt,
                    plan: attempt.plan,
                    started: attempt.started,
                    presented: attempt.presented,
                    busy: attempt.busy,
                    hidden: attempt.hidden,
                    restoring: attempt.restoring,
                    recoveryActive: attempt.recovery?.active === true,
                    sourceSeconds: attempt.sourceSeconds,
                    audioVersions: attempt.tracks,
                };
            },
            readPlayerTimeMs: () => {
                const attempt = currentAttempt();
                if (attempt === undefined || !attempt.started) return undefined;
                try {
                    const milliseconds = this.deps.avplay.getCurrentTime();
                    return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : undefined;
                } catch {
                    return undefined;
                }
            },
            prepareTrackReplan: (plan, selected, positionSeconds) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return undefined;
                const session = attempt.session;
                const installationId = attempt.installationId;
                if (session === undefined || installationId === undefined) return undefined;
                const transport = this.transport.generation;
                enterStage(attempt.trace, REPLAN_STAGES.track_change);
                attempt.trace.buffering = false;
                const spec = this.buildReplanSpec(attempt, session, installationId, plan, "track_change", positionSeconds, selected);
                const isCurrent = (): boolean => attempt.live && this.attempt === attempt && attempt.session === session && this.transport.generation === transport;
                return {
                    sessionId: session.id,
                    isCurrent,
                    send: async () => {
                        if (!isCurrent()) throw abortedError();
                        const decision = await this.deps.session.call({ ...spec, profileScoped: true, signal: attempt.signal });
                        if (isCurrent() && decision.outcome === "playable" && decision.sessionId === session.id) {
                            attempt.trace.received = decision.plan;
                        }
                        return decision;
                    },
                };
            },
            waitForPendingSeeks: async (bounded) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                const transport = this.transport.generation;
                const giveUp = bounded ? this.deps.clock.now() + STARTUP_TIMEOUT_MS : Number.POSITIVE_INFINITY;
                for (let seek = this.transport.seeking; seek !== undefined; seek = this.transport.seeking) {
                    if (!bounded) {
                        await seek.catch(() => undefined);
                    } else {
                        const left = giveUp - this.deps.clock.now();
                        if (left <= 0) { this.transport.abandonSeek(); break; }
                        await Promise.race([seek.catch(() => undefined), sleep(this.deps.clock, left, attempt.signal, abortedError).catch(() => undefined)]);
                    }
                    if (!attempt.live || this.transport.generation !== transport) return;
                }
            },
            changed: () => {
                const attempt = currentAttempt();
                if (attempt !== undefined) this.showPlayback(attempt);
            },
            beginSwitch: (mode) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                attempt.change = { state: "idle" };
                if (mode !== "reporting") this.clearThumbnails(attempt);
                if (mode !== "non_blocking") attempt.busy = true;
                this.showPlayback(attempt);
            },
            saveSubtitlePick: plan => {
                const attempt = currentAttempt();
                if (attempt) {
                    const subtitleId = attempt.subtitles.shownSubtitleId(plan);
                    saveEpisodeTrack(this.deps.session, attempt, { plan, kind: "subtitle", ...(subtitleId === undefined ? {} : { subtitleId }) });
                }
            },
            keepPlan: (plan, serverFeatures) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                if (attempt.subtitles.confirmsViewerPick(plan)) saveEpisodeTrack(this.deps.session, attempt, { plan, kind: "subtitle" });
                const seconds = attempt.sourceSeconds;
                const started = attempt.started;
                const presented = attempt.presented;
                attempt.trace.received = plan;
                attempt.plan = plan;
                attempt.hud.read(this.deps.session, attempt.request.contentId, plan.effectiveMediaFileId, attempt.signal, () => this.showPlayback(attempt));
                attempt.serverFeatures = serverFeatures;
                attempt.planAttemptId = this.newId();
                attempt.sourceSeconds = seconds;
                attempt.started = started;
                attempt.presented = presented;
            },
            adoptPlan: (plan, serverFeatures, alignToPlayhead, requestedPosition) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                attempt.trace.received = plan;
                const picked = attempt.subtitles.confirmsViewerPick(plan);
                if (alignToPlayhead) {
                    const target = attempt.queuedReanchorSeconds ?? attempt.sourceSeconds;
                    const start = startAt(plan, target);
                    if (picked) attempt.pendingTrackSave = { plan: start ?? plan, kind: "subtitle" };
                    this.adopt(attempt, start ?? plan, serverFeatures);
                    if (start === undefined && plan.delivery === "original_http" && target !== plan.timeline.sourceStartSeconds) {
                        attempt.queuedReanchorSeconds = target;
                    }
                    return;
                }
                const pending = attempt.pendingTrackSave;
                if (picked) {
                    if (pending?.kind === "audio") saveEpisodeTrack(this.deps.session, attempt, pending);
                    attempt.pendingTrackSave = { plan, kind: "subtitle" };
                }
                else if (attempt.subtitles.replacingNativeSubtitle && pending && pending.plan === attempt.plan && sameEpisodeTrack(pending, plan)) {
                    attempt.pendingTrackSave = { plan, kind: pending.kind };
                }
                this.adopt(attempt, plan, serverFeatures, undefined, undefined, requestedPosition);
            },
            recordSwitch: (result, code, error) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                if (result === "pending") requestSwitch(attempt, "subtitle");
                else {
                    const failureCode = cleanIncidentCode(code) ?? httpCode(error) ?? (code === undefined && result !== "refused" ? undefined : "adaptation_unavailable");
                    this.settleSwitch(attempt, result, failureCode, error, code === "no_answer");
                }
            },
            recordCaption: (load, cause) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                if (load === "failed" || load === "fallback") {
                    captionLoadFailed(attempt, load, { http: cause?.http, network: cause?.network ?? false });
                } else attempt.trace.media.load = load;
            },
            settleSwitch: (keepBusyIfSeeking, postSettle: SubtitlePostSettle) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                if (!keepBusyIfSeeking || this.transport.seeking === undefined) attempt.busy = false;
                if (postSettle.kind === "complete_stream") {
                    this.upNext.finish(attempt);
                    return;
                }
                if (attempt.started && (attempt.trace.stage === "track_change" || attempt.trace.stage === "quality_change")) {
                    enterStage(attempt.trace, "playing");
                }
                this.showPlayback(attempt);
                if (postSettle.kind === "recover_route") {
                    this.routeFailed(attempt, postSettle.classification);
                }
            },
            releaseBusyForReselect: () => {
                const attempt = currentAttempt();
                if (attempt !== undefined) attempt.busy = false;
            },
            flushQueuedReanchor: () => {
                const attempt = currentAttempt();
                if (attempt !== undefined) this.runQueuedReanchor(attempt);
            },
            closeForReplan: () => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                this.closeTransport();
                attempt.started = false;
                this.showLoading(attempt, undefined);
                this.party.publish(attempt);
            },
            recoverConnection: () => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                attempt.busy = false;
                this.recoverConnection(attempt);
            },
            fail: (error, stopSession) => {
                const attempt = currentAttempt();
                if (attempt !== undefined) this.fail(attempt, error, stopSession);
            },
            failFromStartError: (error, stopSession) => {
                const attempt = currentAttempt();
                if (attempt === undefined) return;
                noteApiError(attempt.trace, error);
                this.fail(attempt, startFailure(error), stopSession);
            },
            failFromDecision: (decision, stopSession) => {
                const attempt = currentAttempt();
                if (attempt !== undefined) this.fail(attempt, traceDecision(attempt.trace, decision), stopSession);
            },
            sessionFailure: (error) => {
                const attempt = currentAttempt();
                if (attempt !== undefined) this.sessionFailure(attempt, error);
            },
        };
    }

    private buildReplanSpec(
        attempt: Attempt,
        session: PlaybackSession,
        installationId: string,
        plan: PlaybackPlan,
        operation: ReplanOperation,
        positionSeconds: number,
        selected: SelectedTracks,
        quality: PlaybackDefaults = attempt,
        classification?: string,
        buffering?: ReplanRequest,
    ) {
        const body: ReplanPlaybackBody = {
            installation_id: installationId,
            protocol_version: 3,
            client_features: this.features(attempt),
            operation,
            playback_attempt_id: session.playbackAttemptId,
            replan_request_id: this.newId(),
            failed_plan_id: plan.planId,
            plan_attempt_id: attempt.planAttemptId,
            plan_attempt_key: plan.planAttemptKey,
            attempted_plan_keys: attempt.attemptedKeys.slice(),
            attempt_count: Math.max(1, attempt.recoveries),
            quality_preference: quality.qualityPreference,
            ...(quality.bandwidthCapKbps === undefined ? {} : { bandwidth_cap_kbps: quality.bandwidthCapKbps }),
            ...this.replanBufferingMembers(attempt, operation, buffering),
            position_seconds: positionSeconds,
            selected_tracks: selected,
            ...(classification === undefined ? {} : { failure: { classification } }),
            ...this.reportedPlayback(attempt),
        };
        return operations.replanPlayback(session.id, body);
    }

    private async replan(
        attempt: Attempt,
        plan: PlaybackPlan,
        operation: ReplanOperation,
        positionSeconds: number,
        classification: string | undefined,
        selected: SelectedTracks = attempt.subtitles.chosenTracks(plan),
        quality: PlaybackDefaults = attempt,
        buffering?: ReplanRequest,
        bufferingRole?: BufferingReplanRole,
    ): Promise<void> {
        const session = attempt.session;
        const installationId = attempt.installationId;
        if (session === undefined || installationId === undefined) {
            return;
        }
        const transport = this.transport.generation;
        const current = (): boolean => attempt.live && attempt.session === session && this.transport.generation === transport;
        // The server holds a lowered plan this TV cannot play while the stream before it plays on: this replan asks for that stream's plan back (#1112).
        const restoresStream = bufferingRole === "rollback";
        enterStage(attempt.trace, REPLAN_STAGES[operation]);
        attempt.trace.buffering = buffering !== undefined;
        const replan = this.buildReplanSpec(attempt, session, installationId, plan, operation, positionSeconds, selected, quality, classification, buffering);
        let decision: PlaybackDecision;
        try {
            const send = (): Promise<PlaybackDecision> => {
                if (!current()) throw abortedError();
                return this.deps.session.call({ ...replan, profileScoped: true, signal: attempt.signal });
            };
            decision = await this.resend(attempt, send);
        } catch (error) {
            this.qualityUnsettled(attempt, buffering);
            if (!current()) {
                return;
            }
            if (buffering !== undefined && !sessionGone(error)) {
                // Apple keeps the current plan only when the server answered with a refusal.
                if (rejectedReplan(error) && !restoresStream) {
                    traceStep(attempt.trace, "refused", httpCode(error));
                    this.keepPlaying(attempt);
                    return;
                }
                noteApiError(attempt.trace, error);
                traceFailure(attempt.trace, "fail", httpCode(error) ?? "no_answer");
                // A lost or unusable answer cannot prove the server kept the old plan, so reconnect and play the one it holds, as Apple does.
                if (attempt.presented) {
                    if (restoresStream) this.holdPlan(attempt, plan);
                    attempt.change = { state: "idle" };
                    this.recoverConnection(attempt);
                    return;
                }
            }
            if ((operation === "track_change" || operation === "quality_change") && unanswered(error) && attempt.presented
                && (attempt.recovery?.active === true || (error instanceof ApiError && error.transient))) {
                if (operation === "track_change") this.settleSwitch(attempt, "failed", "no_answer", error, true);
                attempt.change = { state: "failed" };
                attempt.busy = false;
                this.recoverConnection(attempt);
                return;
            }
            // A missing or unusable answer cannot prove that the server rolled the change back.
            if (operation === "track_change" && error instanceof ApiError && !error.transient && error.failure.kind !== "invalid_response" && !sessionGone(error)) {
                this.settleSwitch(attempt, "failed", httpCode(error), error);
                this.changeSettled(attempt, { state: "failed" });
                return;
            }
            if (operation === "failure_recovery" && unanswered(error) && attempt.presented && this.shownError === undefined) {
                this.releaseFailedRoute(attempt);
                if (attempt.recovery?.active === true) this.noteTransportUnanswered(attempt, error);
                else this.recoverConnection(attempt);
                return;
            }
            if (operation === "seek_reanchor") this.settleRemoteReanchor(false, attempt);
            this.sessionFailure(attempt, error, operation);
            return;
        }
        if (!current()) {
            if (operation === "seek_reanchor") {
                this.settleRemoteReanchor(false, attempt);
                this.settlePendingRecapSkip(attempt, attempt.pendingRecapSkip, false);
            }
            return;
        }
        if (restoresStream && decision.outcome !== "playable") {
            this.holdPlan(attempt, plan);
            attempt.change = { state: "idle" };
            this.recoverConnection(attempt, decision.outcome === "adaptation_unavailable" ? "adaptation_unavailable" : "server_error");
            return;
        }
        if ((operation === "track_change" || operation === "quality_change") && decision.outcome === "adaptation_unavailable") {
            this.qualityUnsettled(attempt, buffering);
            if (buffering !== undefined) {
                this.keepPlaying(attempt);
                return;
            }
            if (operation === "track_change") this.settleSwitch(attempt, "refused", cleanIncidentCode(decision.terminal.reason) ?? "adaptation_unavailable");
            this.changeSettled(attempt, { state: "refused", message: decision.terminal.message });
            return;
        }
        let checkedUrl: string | undefined;
        if (decision.outcome === "playable" && decision.sessionId === session.id) {
            if (bufferingRole === "lower" && buffering !== undefined) {
                // The stream that plays is closed only for a plan AVPlay can open. The attempt stays busy meanwhile: another replan would name a plan the server no longer holds.
                const checked = await this.checkPlaylist(attempt, decision.plan, current);
                if (!current()) return;
                if (checked.unreadable) {
                    await this.replan(attempt, decision.plan, "quality_change", attempt.sourceSeconds, undefined, selected, attempt, attempt.bufferingQuality.replanUnplayable(buffering), "rollback");
                    return;
                }
                checkedUrl = checked.url;
            } else if (restoresStream && attempt.plan !== undefined && sameDirectTransport(attempt.plan, decision.plan, selected)) {
                this.holdPlan(attempt, decision.plan);
                this.keepPlaying(attempt);
                return;
            }
        }
        if (operation === "seek_reanchor" && (decision.outcome !== "playable" || decision.sessionId !== session.id)) {
            this.settlePendingRecapSkip(attempt, attempt.pendingRecapSkip, false);
        }
        attempt.busy = false;
        if (!attempt.hidden) this.syncControlSocket(attempt);
        this.party.publish(attempt);
        if (decision.outcome === "playable") {
            if (decision.sessionId !== session.id) {
                this.fail(attempt, { kind: "server" }, true);
                return;
            }
            attempt.trace.received = decision.plan;
            if (operation === "quality_change") {
                attempt.qualityPreference = quality.qualityPreference;
                attempt.bandwidthCapKbps = quality.bandwidthCapKbps;
                // The buffering controller's lowering is nobody's pick; a viewer's pick resets what it decided.
                if (buffering === undefined) {
                    attempt.qualityPicked = true;
                    attempt.bufferingQuality.qualityChanged();
                }
            }
            if (attempt.sleepPauseAfterChange) {
                attempt.sleepPauseAfterChange = false;
                attempt.paused = true;
            }
            if (operation === "track_change" && selected.audio?.id !== undefined && selected.audio?.id !== attempt.plan?.selectedTracks.audio?.id) {
                attempt.pendingTrackSave = { plan: decision.plan, kind: "audio" };
            }
            this.adopt(attempt, decision.plan, decision.serverFeatures, buffering, checkedUrl, positionSeconds);
        } else {
            this.qualityUnsettled(attempt, buffering);
            if (buffering !== undefined) {
                this.keepPlaying(attempt);
                return;
            }
            this.fail(attempt, traceDecision(attempt.trace, decision), true);
        }
    }

    /** The buffering controller's replan did not become a plan: the transport that was playing keeps playing. */
    private keepPlaying(attempt: Attempt): void {
        // The kept transport is playing again, so a later failure is not this replan's.
        enterStage(attempt.trace, "playing");
        attempt.trace.buffering = false;
        attempt.busy = false;
        attempt.change = { state: "idle" };
        if (attempt.endedDuringChange) {
            this.upNext.finish(attempt);
            return;
        }
        if (attempt.sleepPauseAfterChange) {
            this.pauseAfterChange(attempt);
        }
        this.showPlayback(attempt);
        const failure = attempt.changeFailure;
        attempt.changeFailure = undefined;
        if (failure !== undefined) this.routeFailed(attempt, failure);
        else if (attempt.pendingChannelAction !== undefined) this.runQueuedReanchor(attempt);
    }

    /** The server holds `held` while the stream of the attempt's own plan plays on, so the next replan must name `held`. */
    private holdPlan(attempt: Attempt, held: PlaybackPlan): void {
        if (attempt.plan !== undefined) attempt.plan = { ...attempt.plan, planId: held.planId, planAttemptKey: held.planAttemptKey };
        attempt.planAttemptId = this.newId();
    }

    /**
     * Checks an HLS plan as `open` does, while the stream it would replace still plays. `open` then takes `url` and reads nothing twice.
     * Without a `url` there is no verdict, and `open` reports what is wrong.
     */
    private async checkPlaylist(attempt: Attempt, plan: PlaybackPlan, current: () => boolean): Promise<{ readonly unreadable: boolean; readonly url?: string }> {
        if (!servesHls(plan)) return { unreadable: false };
        const stream = streamUrl(plan, this.deps.session.http.base);
        if (stream === undefined) return { unreadable: false };
        let url = stream.published;
        if (stream.needsToken) {
            try {
                url = withMediaToken(url, await this.deps.session.mediaToken(attempt.signal));
            } catch {
                return { unreadable: false };
            }
            if (!current()) return { unreadable: false };
        }
        return { unreadable: await this.playlistUnreadable(attempt, plan, url), url };
    }

    /** A quality change did not become a plan: the controller hears that its own replan failed, or that the viewer's pick did. */
    private qualityUnsettled(attempt: Attempt, buffering: ReplanRequest | undefined): void {
        if (buffering === undefined) attempt.bufferingQuality.pickRefused();
        else attempt.bufferingQuality.replanFailed(buffering);
    }

    /** A seek's reload failed: recovery opens where the viewer's last skip was going. */
    private dropSeekReload(attempt: Attempt): void {
        if (!attempt.seekReanchoring) return;
        attempt.seekReanchoring = false;
        if (attempt.queuedSeekSeconds !== undefined) attempt.sourceSeconds = attempt.queuedSeekSeconds;
        attempt.queuedSeekSeconds = undefined;
    }

    /** A codec or route failure on this TV: the server picks the next route, a bounded number of times. */
    private routeFailed(attempt: Attempt, classification: string): void {
        this.settleRemoteReanchor(false, attempt);
        this.dropSeekReload(attempt);
        attempt.queuedSeekSeconds = undefined;
        attempt.queuedSkips = undefined;
        attempt.pendingSkipUndo = undefined;
        const plan = attempt.plan;
        if (!attempt.live || plan === undefined) {
            return;
        }
        if (attempt.busy) {
            if (attempt.subtitles.onRouteFailed(classification, true) === "absorbed_by_blocking_change") {
                return;
            }
            if (attempt.change.state === "changing") {
                attempt.changeFailure = attempt.changeFailure ?? classification;
            } else if (this.transport.seeking !== undefined && attempt.seekFailure === undefined) {
                attempt.seekFailure = classification;
                this.show({ phase: "loading", title: attempt.request.title });
            }
            return;
        }
        // An unresolved switch may have replaced the plan this recovery would name: resolve it now, and recover from its answer (#750).
        // The failed transport stays open until then, as the switch's replay belongs to it; the recovery closes it.
        if (attempt.subtitles.onRouteFailed(classification, false) === "absorbed_by_direct_switch") {
            attempt.busy = true;
            this.show({ phase: "loading", title: attempt.request.title });
            this.party.publish(attempt);
            return;
        }
        this.closeTransport();
        attempt.started = false;
        traceFailure(attempt.trace, attempt.recoveries >= MAX_RECOVERY_REPLANS ? "fail" : "fallback", attempt.trace.lastAvplay ?? classification);
        if (attempt.recoveries >= MAX_RECOVERY_REPLANS) {
            attempt.trace.exhausted = true;
            this.fail(attempt, { kind: "playback_failed" }, true);
            return;
        }
        attempt.recoveries++;
        attempt.trace.fallbacks++;
        if (attempt.attemptedKeys.indexOf(plan.planAttemptKey) === -1) {
            attempt.attemptedKeys.push(plan.planAttemptKey);
        }
        attempt.busy = true;
        this.show({ phase: "loading", title: attempt.request.title });
        this.party.publish(attempt);
        this.clearThumbnails(attempt);
        void this.replan(attempt, plan, "failure_recovery", attempt.sourceSeconds, classification);
    }

    // --- tracks ---

    /** The attempt, when nothing else is in flight: a pending seek or change makes a choice wait. */
    private changeable(): Attempt | undefined {
        const attempt = this.active();
        // A subtitle switch whose answer is unknown leaves the plan uncertain, so no other change is sent over it until it is answered.
        return attempt !== undefined && attempt.started && !attempt.busy && !attempt.subtitles.subtitleSwitchOut ? attempt : undefined;
    }

    /**
     * client_selected_audio_track_v1: the plan's audio index is an ordinal in the server's audio_tracks,
     * the source's probed order, so it is the nth AUDIO row of the original file. Call right after play():
     * AVPlay switches AUDIO only in PLAYING. False, a failed route, whenever the stream cannot show
     * or play that row: the claim promises the ordinal, so the server must be told to package instead.
     */
    private selectPlanAudio(plan: PlaybackPlan): boolean {
        const ordinal = plan.selectedTracks.audio?.index;
        const avplay = this.deps.avplay;
        if (plan.delivery !== "original_http" || plan.selectedTracks.audio === undefined) return true;
        // The id alone is opaque: without the ordinal this client cannot honor the selection.
        if (ordinal === undefined || avplay.getTotalTrackInfo === undefined || avplay.setSelectTrack === undefined) return false;
        try {
            const target = avplay.getTotalTrackInfo().filter((track) => track.type === "AUDIO")[ordinal];
            if (target === undefined) return false;
            const playing = avplay.getCurrentStreamInfo?.().find((track) => track.type === "AUDIO");
            if (playing?.index !== target.index) avplay.setSelectTrack("AUDIO", target.index);
            return true;
        } catch {
            return false;
        }
    }

    private changeTracks(attempt: Attempt, plan: PlaybackPlan, selected: SelectedTracks): void {
        this.clearThumbnails(attempt);
        attempt.subtitles.onTransportChangeStarted();
        attempt.busy = true;
        attempt.change = { state: "changing" };
        this.showPlayback(attempt);
        void this.replan(attempt, plan, "track_change", attempt.sourceSeconds, undefined, selected);
    }

    /** Settles the viewer's pending switch once; anything but success also becomes the attempt's media failure. */
    private settleSwitch(attempt: Attempt, result: Exclude<MediaSwitchResult, "pending">, code?: string, error?: unknown, network = false): void {
        const pending = attempt.trace.media.switch;
        if (pending?.result !== "pending") return;
        const failureCode = result === "ok" ? undefined : code ?? (pending.kind === "audio" ? "audio_track_switch_failed" : "subtitle_track_switch_failed");
        attempt.trace.media.switch = { kind: pending.kind, result, ...(failureCode === undefined ? {} : { code: failureCode }) };
        if (result !== "ok") mediaFailed(attempt, pending.kind === "audio" ? "audio_switch" : "subtitle_switch", result, failureCode, error instanceof ApiError ? error.status : undefined, network);
    }

    private changeSettled(attempt: Attempt, change: TrackChange): void {
        // Paths with a known cause settle the switch first; this records the rest.
        if (change.state === "idle") this.settleSwitch(attempt, "ok");
        else if (change.state === "failed" || change.state === "refused") this.settleSwitch(attempt, change.state);
        attempt.busy = false;
        attempt.change = change;
        if (attempt.endedDuringChange) {
            this.upNext.finish(attempt);
            return;
        }
        if (attempt.started && (attempt.trace.stage === "track_change" || attempt.trace.stage === "quality_change")) {
            enterStage(attempt.trace, "playing");
        }
        if (attempt.sleepPauseAfterChange) {
            this.pauseAfterChange(attempt);
        }
        this.showPlayback(attempt);
        const failure = attempt.changeFailure;
        attempt.changeFailure = undefined;
        if (failure !== undefined) {
            this.routeFailed(attempt, failure);
        } else if (attempt.pendingChannelAction !== undefined) this.runQueuedReanchor(attempt);
    }

    private readTracks(attempt: Attempt): void {
        const read = ++attempt.trackRead;
        attempt.tracks = { state: "loading" };
        const spec = operations.catalogItemVersions(attempt.request.contentId);
        this.deps.session.call({ ...spec, profileScoped: true, signal: attempt.signal }).then(
            (versions) => {
                if (attempt.trackRead === read) {
                    attempt.tracks = { state: "ready", versions };
                    this.showPlayback(attempt);
                }
            },
            () => {
                if (attempt.trackRead === read) {
                    attempt.tracks = { state: "failed" };
                    this.showPlayback(attempt);
                }
            },
        );
    }

    // --- transport ---

    private adopt(attempt: Attempt, plan: PlaybackPlan, serverFeatures: readonly string[], bufferingReplan?: ReplanRequest, checkedUrl?: string, requestedPosition = attempt.sourceSeconds): void {
        // A programme that reached its end is over. A stream lost earlier continues on the plan the viewer just picked.
        if (attempt.request.tvReceivedAt !== undefined && attempt.endedDuringChange && attempt.stoppedEarlyAt === undefined) return this.upNext.finish(attempt);
        reachedStage(attempt.trace, attempt.trace.stage);
        this.clearThumbnails(attempt);
        const waiting = attempt.pendingChannelAction;
        if (attempt.channelTime && attempt.channelTime.fileId !== plan.effectiveMediaFileId) {
            const delta = plan.timeline.sourceStartSeconds - requestedPosition;
            attempt.channelTime = { fileId: plan.effectiveMediaFileId, offset: attempt.channelTime.offset + delta };
            // Seeks waiting on a track change or restore still refer to the previous file. Go to live reads the new clock when it runs.
            if (typeof waiting === "object") attempt.pendingChannelAction = { ...waiting, seconds: Math.max(0, waiting.seconds + delta) };
            if (attempt.queuedReanchorSeconds !== undefined) attempt.queuedReanchorSeconds = Math.max(0, attempt.queuedReanchorSeconds + delta);
        }
        attempt.plan = plan;
        if (waiting === "pause") attempt.pendingChannelAction = undefined;
        if (waiting === "pause" || (typeof waiting === "object" && waiting.paused)) attempt.paused = true;
        // The new stream has not started: what the old one reported must not reach the buffering controller while this adoption redraws.
        attempt.started = false;
        attempt.buffering = false;
        // The Info pane's catalog detail and chapters wait for this plan's first frame (silo-apple e7a40904 defers startup metadata), so
        // they do not compete with the stream's first segments; a plan replaced before then never reads them.
        attempt.subtitles.onPlanAdopted(plan, attempt.profileId);
        if (attempt.request.tvReceivedAt === undefined) this.readMarkers(attempt, plan.effectiveMediaFileId);
        attempt.serverFeatures = serverFeatures;
        attempt.recoverySpec = undefined;
        attempt.recoveryRetryAt = 0;
        attempt.change = { state: "idle" };
        attempt.busy = false;
        if (!attempt.hidden) this.syncControlSocket(attempt);
        attempt.seekFailure = undefined;
        attempt.changeFailure = undefined;
        attempt.endedDuringChange = false;
        attempt.stoppedEarlyAt = undefined;
        this.party.publish(attempt);
        if (attempt.tracks === undefined) {
            this.readTracks(attempt);
        }
        attempt.planAttemptId = this.newId();
        attempt.previewKey = this.newId();
        attempt.sourceSeconds = plan.timeline.sourceStartSeconds;
        attempt.started = false;
        attempt.bufferingAdvertised = serverFeatures.includes(BUFFERING_QUALITY_FEATURE);
        attempt.bufferingQuality.advertised = attempt.bufferingAdvertised;
        attempt.bufferingQuality.mode = attempt.bufferingMode;
        attempt.bufferingQuality.planAdopted(plan, serverFeatures, attempt.qualityPreference, bufferingReplan);
        this.showLoading(attempt, attempt.resuming ? "reconnecting" : undefined);
        void this.open(attempt, plan, checkedUrl);
    }

    /** `checkedUrl`: the address `checkPlaylist` already read for this plan. */
    private async open(attempt: Attempt, plan: PlaybackPlan, checkedUrl?: string): Promise<void> {
        this.closeTransport();
        const transport = this.transport.generation;
        while (this.transport.pending !== undefined) await this.transport.pending;
        if (transport !== this.transport.generation || !attempt.live) {
            return;
        }
        if (attempt.hidden || attempt.restoring) {
            attempt.deferredOpen = true;
            return;
        }
        const stream = streamUrl(plan, this.deps.session.http.base);
        if (stream === undefined) {
            this.fail(attempt, { kind: "server" }, true);
            return;
        }
        let url = checkedUrl ?? stream.published;
        if (stream.needsToken && checkedUrl === undefined) {
            // Gate C candidate (playback-api.md, Delivery): the signed `st` the plan carries plus the
            // account bearer as `token`, because AVPlay cannot send headers. Never sent to another origin.
            let token: string;
            enterStage(attempt.trace, "media_token");
            try {
                token = await this.deps.session.mediaToken(attempt.signal);
            } catch (error) {
                if (transport === this.transport.generation && attempt.live) {
                    noteApiError(attempt.trace, error);
                    this.fail(attempt, startFailure(error), true);
                }
                return;
            }
            if (transport !== this.transport.generation || !attempt.live) return;
            reachedStage(attempt.trace, "media_token");
            url = withMediaToken(stream.published, token);
        }
        if (attempt.hidden || attempt.restoring) {
            attempt.deferredOpen = true;
            return;
        }
        enterStage(attempt.trace, "playlist_check");
        const unreadable = checkedUrl === undefined && await this.playlistUnreadable(attempt, plan, url);
        if (transport !== this.transport.generation || !attempt.live) return;
        if (unreadable) {
            traceFailure(attempt.trace, "fail", "hls_playlist_unreadable");
            this.fail(attempt, { kind: "playback_failed" }, true);
            return;
        }
        reachedStage(attempt.trace, "playlist_check");
        if (attempt.hidden || attempt.restoring) {
            attempt.deferredOpen = true;
            return;
        }
        const avplay = this.deps.avplay;
        try {
            enterStage(attempt.trace, "avplay_open");
            this.transport.open(url);
            attempt.trace.opened = true;
            reachedStage(attempt.trace, "avplay_open");
            enterStage(attempt.trace, "avplay_prepare");
            avplay.setListener(this.listen(attempt, transport));
            attempt.appliedRect = undefined;
            this.paintRect(attempt);
            this.armStartup(attempt, transport);
            avplay.prepareAsync(
                () => {
                    if (transport === this.transport.generation && attempt.live) {
                        this.prepared(attempt, plan, transport);
                    }
                },
                (error) => {
                    if (transport !== this.transport.generation || !attempt.live) {
                        return;
                    }
                    noteAvplay(attempt, `prepareAsync:${error.name || "error"}`);
                    if (error.name === "InvalidAccessError") {
                        // An unplayed replacement may be unreachable even when the previous transport played.
                        if (attempt.presented) this.routeFailed(attempt, "avplay_prepare_failed");
                        else this.fail(attempt, { kind: "network" }, true);
                    } else {
                        this.routeFailed(attempt, "avplay_prepare_failed");
                    }
                },
            );
        } catch (error) {
            const name = error instanceof Error && error.name ? error.name : "error";
            noteAvplay(attempt, `open:${name}`);
            this.routeFailed(attempt, "avplay_open_failed");
        }
    }

    private prepared(attempt: Attempt, plan: PlaybackPlan, transport: number): void {
        reachedStage(attempt.trace, "avplay_prepare");
        const play = (): void => {
            if (transport !== this.transport.generation || !attempt.live) {
                return;
            }
            this.cancelStartup?.();
            this.cancelStartup = undefined;
            this.startupDue = undefined;
            if (attempt.hidden || attempt.restoring) {
                try {
                    this.deps.avplay.suspend?.();
                    attempt.suspendedReady = true;
                } catch {
                    attempt.suspendedReady = false;
                }
                return;
            }
            if (!this.startPlaying(attempt, plan, false)) this.routeFailed(attempt, "avplay_play_failed");
        };
        const startMs = Math.round(plan.timeline.playerStartSeconds * 1000);
        if (startMs <= 0) {
            play();
            return;
        }
        this.startResumeSeek(attempt, transport, startMs, play);
    }

    /**
     * Plays a prepared stream, at once or (`resumed`) when the app returns after it was prepared while hidden.
     * False when AVPlay refused to play; the caller decides how that recovers.
     */
    private startPlaying(attempt: Attempt, plan: PlaybackPlan, resumed: boolean): boolean {
        let audioSelected: boolean;
        if (attempt.trace.stage === "avplay_seek") reachedStage(attempt.trace, "avplay_seek");
        enterStage(attempt.trace, "avplay_play");
        try {
            this.deps.avplay.play();
            audioSelected = this.selectPlanAudio(plan);
            attempt.hud.restore(this.deps.avplay, plan, !this.group && attempt.request.watchParty !== true, this.group !== undefined);
            if (attempt.remoteAim && !attempt.presented && !attempt.paused) this.beginHold(attempt);
            if (attempt.paused || attempt.hold) this.deps.avplay.pause();
            if (!resumed && attempt.rectPending) {
                this.setDisplayRect(attempt);
                attempt.rectPending = false;
            }
        } catch (error) {
            const name = error instanceof Error && error.name ? error.name : "error";
            noteAvplay(attempt, `play:${name}`);
            return false;
        }
        if (!audioSelected) {
            this.routeFailed(attempt, AUDIO_TRACK_SWITCH_FAILED);
            return true;
        }
        // The plan carrying the viewer's track plays; a route failure before this belongs to playback recovery.
        // A subtitle switch still out over this stream is settled by its own answer.
        if (!attempt.subtitles.subtitleSwitchOut) this.settleSwitch(attempt, "ok");
        attempt.started = true;
        attempt.presented = true;
        // A skip can arrive while the server replans or while AVPlay opens its answer.
        if (attempt.seekReanchoring) {
            attempt.seekReanchoring = false;
            attempt.queuedReanchorSeconds = attempt.queuedSeekSeconds;
            attempt.queuedSeekSeconds = undefined;
        }
        this.readHUD(attempt);
        attempt.resuming = false;
        this.settleRemoteReanchor(true, attempt);
        reachedStage(attempt.trace, "avplay_play");
        enterStage(attempt.trace, "playing");
        attempt.trace.buffering = false;
        this.finishSkipSeek(attempt, true);
        if (attempt.recovery?.active === true) attempt.recovery.recovered(this.deps.clock.now());
        if (resumed) this.restartProgress(attempt);
        else if (attempt.cancelTimer === undefined) this.scheduleProgress(attempt);
        if (attempt.queuedReanchorSeconds === undefined && attempt.pendingChannelAction === undefined) {
            this.settlePendingRecapSkip(attempt, attempt.pendingRecapSkip, true);
        }
        if (attempt.subtitles.alignOpenStream(plan) !== "aligned") return true;
        const pendingTrackSave = attempt.pendingTrackSave;
        if (pendingTrackSave !== undefined) {
            if (pendingTrackSave.plan === plan) saveEpisodeTrack(this.deps.session, attempt, pendingTrackSave);
            else if (sameEpisodeTrack(pendingTrackSave, plan)) {
                saveEpisodeTrack(this.deps.session, attempt, { plan, kind: pendingTrackSave.kind });
            }
            delete attempt.pendingTrackSave;
        }
        // Apple reads the next episode and On Deck once the item loads (PlayerViewModel.swift:6604-6607), so Show Up Next is offered from the start.
        this.upNext.beginDiscovery(attempt);
        this.upNext.startReturnTimer(attempt);
        this.upNext.updatePrompt(attempt);
        // Hiding dropped the picture rectangle. One AVPlay refuses here is retried on the next tick.
        if (resumed) {
            attempt.appliedRect = undefined;
            this.paintRect(attempt);
        }
        this.showPlayback(attempt);
        if (resumed) this.party.resumed(attempt);
        else this.party.publish(attempt);
        attempt.subtitles.consumePreparedChoices(plan);
        this.runQueuedReanchor(attempt);
        return true;
    }

    private startResumeSeek(attempt: Attempt, transport: number, startMs: number, onReady: () => void): void {
        enterStage(attempt.trace, "avplay_seek");
        this.armStartup(attempt, transport);
        let release: (() => void) | undefined;
        const clearRelease = (): void => {
            if (release !== undefined && this.releaseStartupSeek === release) {
                this.releaseStartupSeek = undefined;
            }
        };
        try {
            release = this.transport.seekTo(startMs, moved => {
                clearRelease();
                if (moved) onReady();
                else if (transport === this.transport.generation && attempt.live) {
                    noteAvplay(attempt, "seekTo:failed");
                    this.routeFailed(attempt, "avplay_resume_seek_failed");
                }
            });
            if (release !== undefined && transport === this.transport.generation && attempt.live && !attempt.started) {
                this.releaseStartupSeek = release;
            }
        } catch (error) {
            clearRelease();
            const name = error instanceof Error && error.name ? error.name : "error";
            noteAvplay(attempt, `seekTo:${name}`);
            this.routeFailed(attempt, "avplay_resume_seek_failed");
        }
    }

    /** A seek queued behind a switch whose answer replaced the transport runs once the new stream plays (#756). */
    private runQueuedReanchor(attempt: Attempt): void {
        if (attempt.pendingChannelAction !== undefined && attempt.started && !attempt.busy) {
            attempt.queuedReanchorSeconds = undefined;
            if (attempt.pendingChannelAction === "pause") return this.setPaused(true);
            return this.seekChannel(attempt, attempt.pendingChannelAction);
        }
        const reanchor = attempt.queuedReanchorSeconds;
        if (reanchor === undefined || attempt.subtitles.subtitleSwitchOut || attempt.busy) return;
        attempt.queuedReanchorSeconds = undefined;
        this.seekAbsolute(reanchor);
    }

    private listen(attempt: Attempt, transport: number): AVPlayListener {
        let firstReading = true;
        let advanced = false;
        const current = (): boolean => transport === this.transport.generation && attempt.live;
        return {
            onbufferingstart: () => {
                if (current()) {
                    attempt.buffering = true;
                    this.showPlayback(attempt);
                    this.party.publish(attempt);
                }
            },
            onbufferingprogress: () => undefined,
            onbufferingcomplete: () => {
                if (current()) {
                    attempt.buffering = false;
                    this.showPlayback(attempt);
                    this.party.publish(attempt);
                }
            },
            oncurrentplaytime: (milliseconds) => {
                const plan = attempt.plan;
                if (current() && attempt.started && (!attempt.busy || changeHoldsBusy(attempt)) && plan !== undefined) {
                    const previousSeconds = attempt.sourceSeconds;
                    const seconds = milliseconds / 1000 + plan.timeline.timelineOffsetSeconds;
                    if (firstReading) {
                        firstReading = false;
                        // A backward seek can land before the first tick of this stream.
                        if (seconds < Math.min(plan.timeline.sourceStartSeconds, previousSeconds)) return;
                    }
                    attempt.sourceSeconds = seconds;
                    if (!advanced && !attempt.paused && this.transport.seeking === undefined && attempt.trace.stage === "playing" && attempt.sourceSeconds > previousSeconds) {
                        advanced = true;
                        if (tracePlaying(attempt.trace)) {
                            attempt.trace.frozen = this.traceOf(attempt);
                            attempt.trace.steps.length = 0;
                        }
                    }
                    const marker = markerAt(attempt.markers?.segments ?? [], attempt.sourceSeconds);
                    if (marker !== attempt.refusedGroupSkip) attempt.refusedGroupSkip = undefined;
                    if (marker && this.autoSkipMarker(attempt, marker)) return;
                    this.upNext.updatePrompt(attempt);
                    this.showPlayback(attempt);
                    this.party.ticked(attempt);
                }
            },
            onstreamcompleted: () => {
                if (!current() || !attempt.started) return;
                if (this.party.streamCompleted(attempt)) return;
                const stopped = attempt.sourceSeconds;
                attempt.stoppedEarlyAt = (stopped > 0 || attempt.request.tvReceivedAt !== undefined) &&
                    isBeforeNaturalEnd(stopped, attempt.plan?.durationSeconds ?? 0) ? stopped : undefined;
                if (attempt.busy) {
                    if (attempt.subtitles.onStreamCompleted() === "deferred" || attempt.change.state === "changing") {
                        attempt.endedDuringChange = true;
                        this.showPlayback(attempt);
                    }
                    return;
                }
                this.upNext.finish(attempt);
            },
            onevent: () => undefined,
            onerror: (eventType) => {
                // Before the first frame, prepareAsync's own callbacks decide.
                if (!current() || !attempt.started) {
                    return;
                }
                noteAvplay(attempt, eventType);
                if (eventType === "PLAYER_ERROR_CONNECTION_FAILED") {
                    attempt.bufferingQuality.noteMediaRequestFailed();
                    this.recoverConnection(attempt, eventType);
                } else {
                    this.routeFailed(attempt, "avplay_playback_error");
                }
            },
        };
    }

    private finishSkipSeek(attempt: Attempt, moved: boolean): void {
        const seconds = attempt.pendingSkipUndo;
        attempt.pendingSkipUndo = undefined;
        if (moved && seconds !== undefined) {
            attempt.undoSkip = seconds;
        }
    }

    private settlePendingRecapSkip(attempt: Attempt, key: string | undefined, moved: boolean): void {
        if (key === undefined || attempt.pendingRecapSkip !== key) return;
        attempt.pendingRecapSkip = undefined;
        if (!moved) attempt.skippedRecaps.delete(key);
    }

    private closeTransport(): void {
        const attempt = this.attempt;
        // A playing scrub pauses the stream and queues Play. The seek callback
        // drops that intent once this transport is gone, so keep it for the replacement.
        if (attempt?.pauseAfterSeek !== undefined) {
            attempt.paused = attempt.pauseAfterSeek;
            attempt.pauseAfterSeek = undefined;
        }
        if (attempt !== undefined) {
            attempt.suspended = false;
            attempt.suspendedReady = false;
            attempt.deferredOpen = false;
            attempt.restoreOpen = undefined;
        }
        const startupDue = this.startupDue;
        this.startupDue = undefined;
        this.cancelStartup?.();
        this.cancelStartup = undefined;
        const releaseStartupSeek = this.releaseStartupSeek;
        this.releaseStartupSeek = undefined;
        const seek = this.transport.seeking;
        if (releaseStartupSeek !== undefined && seek !== undefined) {
            const waitMs = startupDue === undefined ? STARTUP_TIMEOUT_MS : Math.max(0, startupDue - this.deps.clock.now());
            const cancel = this.deps.clock.schedule(() => { releaseStartupSeek(); }, waitMs);
            void seek.then(cancel);
        }
        this.transport.close();
    }

    // --- progress and stop ---

    private scheduleProgress(attempt: Attempt): void {
        attempt.cancelTimer?.();
        const due = this.deps.clock.now() + PROGRESS_INTERVAL_MS;
        attempt.progressDue = due;
        attempt.cancelTimer = this.deps.clock.schedule(() => {
            attempt.cancelTimer = undefined;
            attempt.progressDue = undefined;
            if (!attempt.live || attempt.hidden || attempt.recovery?.active === true) {
                return;
            }
            this.sendProgress(attempt);
            this.scheduleProgress(attempt);
        }, PROGRESS_INTERVAL_MS);
    }

    private sendProgress(attempt: Attempt): Promise<PlaybackMutation | undefined> {
        const session = attempt.session;
        const installationId = attempt.installationId;
        if (session === undefined || installationId === undefined || session.progress !== undefined) {
            return Promise.resolve(undefined);
        }
        const spec = operations.updatePlaybackProgress(session.id, {
            installation_id: installationId,
            sequence: ++session.sequence,
            position: this.reportPosition(attempt),
            is_paused: samplePaused(attempt),
        });
        const sent = this.deps.session.call({ ...spec, profileScoped: true, signal: attempt.signal }).then(
            receipt => { session.progress = undefined; return receipt; },
            (error: unknown) => {
                session.progress = undefined;
                if (!(error instanceof ApiError)) return undefined;
                const status = error.status;
                if (status === 401 || status === 403 || status === 404 || status === 410 || error.problemId === "installation_changed") session.progressRefusal = error;
                if (!attempt.live || attempt.session !== session) return undefined;
                // Other answers (stale, conflict, transient) leave playback alone; the next sample is newer.
                if (status === 410 || status === 404 || error.problemId === "installation_changed") {
                    enterStage(attempt.trace, "progress");
                    this.sessionFailure(attempt, error);
                }
                return undefined;
            },
        );
        session.progress = sent.then(() => undefined);
        return sent;
    }

    private adoptSession(attempt: Attempt, session: PlaybackSession): void {
        attempt.session = session;
        if (attempt.request.episode || attempt.request.tvReceivedAt !== undefined) return;
        this.latestMovie = { contentId: attempt.request.contentId, session };
        this.deps.exits.onMovieSession?.();
    }

    /** `once` sends the STOP a single time instead of retrying a failure that may clear; `sent` counts the sends already made. */
    private async stopSession(attempt: Attempt, session: PlaybackSession, once = false, sent = 0, signal = attempt.signal): Promise<void> {
        const installationId = attempt.installationId;
        if (session.stopped || installationId === undefined) return;
        const finalSample = { position: this.reportPosition(attempt), is_paused: samplePaused(attempt) };
        if (signal === attempt.signal) await session.progress;
        else if (session.progress !== undefined) await awaitWithAbort(session.progress, signal);
        if (session.progressRefusal !== undefined) throw session.progressRefusal;
        const spec = session.stopSpec ?? operations.stopPlayback(session.id, {
            installation_id: installationId,
            stop_id: this.newId(),
            sequence: ++session.sequence,
            ...finalSample,
        });
        session.stopSpec = spec;
        if (session.stopRetryAt > this.deps.clock.now()) await sleep(this.deps.clock, session.stopRetryAt - this.deps.clock.now(), signal, abortedError);
        const send = async () => {
            try {
                return await this.deps.session.call({ ...spec, profileScoped: true, signal });
            } catch (error) {
                if (error instanceof ApiError) session.stopRetryAt = this.deps.clock.now() + (error.retryAfterSeconds ?? 0) * 1000;
                throw error;
            }
        };
        const receipt = once ? await send() : await this.resend(attempt, send, sent, session, signal);
        if ((receipt.outcome !== "stopped" && receipt.outcome !== "replayed") || (receipt.stopId !== undefined && receipt.stopId !== spec.body?.stop_id)) {
            throw new ApiError({ kind: "invalid_response", path: "playback_stop.receipt" });
        }
        session.stopped = true;
        session.canAdvance = true;
        if (attempt.session !== session || attempt.request.episode || attempt.request.tvReceivedAt !== undefined) return;
        // A newer session owns its own title, even after it exits.
        if (!attempt.signal.aborted && attempt.signal === this.deps.session.authoritySignal &&
            (this.latestMovie?.contentId !== attempt.request.contentId || this.latestMovie.session === session)) {
            this.deps.exits.onStopAccepted?.(attempt.request.contentId);
        }
    }

    /** One deadline covers the outgoing POST, progress and DELETE, including a late allocation. */
    private async releaseChannel(attempt: Attempt, active: PlaybackSession | undefined, pending: PlaybackSession | undefined): Promise<void> {
        const start = attempt.channelLoad?.start;
        const release = new AbortController();
        const abort = () => release.abort();
        const cancel = this.deps.clock.schedule(abort, CHANNEL_RELEASE_TIMEOUT_MS);
        attempt.signal.addEventListener("abort", abort, { once: true });
        const stop = (session: PlaybackSession) => this.stopSession(attempt, session, false, 0, release.signal);
        const reclaim = async () => {
            if (pending) return stop(pending);
            if (!start) return;
            const decision = await start.decision;
            if (decision.outcome !== "playable" || attempt.signal.aborted) return;
            const session = new PlaybackSession(decision.sessionId, start.id);
            // A late allocation still needs one STOP after the successor is free to start.
            if (release.signal.aborted) return this.stopSession(attempt, session, true);
            return stop(session);
        };
        try {
            const cleanup = Promise.allSettled([reclaim(), active && stop(active)]);
            await awaitWithAbort(cleanup, release.signal);
        } catch {
            // The Server decides whether the next START can claim a slot.
        } finally {
            cancel();
            attempt.signal.removeEventListener("abort", abort);
        }
    }

    // --- endings ---

    retryCompletion(): void {
        this.stillWatching.recordViewerAction();
        if (this.upNext.retry()) return;
        const attempt = this.attempt;
        if (attempt?.live === true && attempt.presented && this.shownError?.kind === "network") {
            this.shownError = undefined;
            const step = attempt.recovery?.step ?? "replan";
            attempt.resuming = true;
            this.showLoading(attempt, "reconnecting");
            this.arm(attempt, true, step);
            return;
        }
        if (this.shownError !== undefined && (retryableStart(this.shownError) || replaysStart(this.shownError, attempt))) {
            const replay = replaysStart(this.shownError, attempt) || (!attempt?.started && this.shownError.kind !== "settings");
            const next = attempt !== undefined && replay ? sameStart(attempt) : this.upNext.owed;
            if (next !== undefined) this.play(next);
        }
    }

    loadEpisodeRow(): void {
        this.upNext.loadEpisodeRow();
    }

    playNext(selected?: PlayRequest): void {
        this.sleepPausePending = false;
        this.upNext.playNext(selected);
    }

    showUpNext(): void {
        this.upNext.showUpNext();
    }

    pickAnother(): void {
        this.upNext.pickAnother();
    }

    cancelAutoplay(): void {
        this.upNext.cancelAutoplay();
    }

    stopShuffling(): void {
        this.upNext.stopShuffling();
    }

    keepWatching(): void {
        this.upNext.keepWatching();
    }

    /**
     * PlaybackSessionBridge.stopSession: one STOP, and a failure that may clear is logged and the advance goes on, the server timing
     * the old session out. The identical STOP keeps trying in the background, so the session still ends when the server can answer.
     * A refusal or an expired session still ends the advance: no successor starts without the session's authority.
     */
    private async endSession(attempt: Attempt, refusedLate: () => boolean): Promise<void> {
        const session = attempt.session;
        if (session === undefined) return;
        try {
            await this.stopSession(attempt, session, true);
        } catch (error) {
            if (!(error instanceof ApiError && error.transient)) throw error;
            // Not at once: the first resend waits the first retry delay, or longer when the server asked (Retry-After). With the
            // first send counted, the STOP goes out as many times in all as a resent STOP does elsewhere.
            session.stopRetryAt = Math.max(session.stopRetryAt, this.deps.clock.now() + (RESEND_DELAYS_MS[0] ?? 0));
            session.canAdvance = true;
            void this.stopSession(attempt, session, false, 1).catch((failure: unknown) => {
                if (failure instanceof ApiError && failure.aborted) return;
                if (refused(failure) && refusedLate()) return;
                console.warn("Auger playback: the session did not stop; the server will time it out", failure);
            });
        }
    }

    /** Leaves an attempt: no callback of it acts again. `stop` also ends its server session. */
    private leave(attempt: Attempt, how: "stop" | "abandon" | "hold"): void {
        attempt.subtitles.destroy();
        if (!attempt.live) {
            return;
        }
        attempt.live = false;
        attempt.channelLoad?.waiting.abort();
        this.party.attemptEnds();
        attempt.offer.cancelReturn?.();
        this.upNext.cancelCreditsCountdown(attempt, false);
        attempt.bufferingQuality.destroy();
        this.clearThumbnails(attempt);
        attempt.cancelTimer?.();
        attempt.cancelTimer = undefined;
        attempt.cancelRecovery?.();
        attempt.cancelRecovery = undefined;
        attempt.recovery?.end(false, this.deps.clock.now());
        if (this.attempt === attempt) {
            this.settleRemoteReanchor(false, attempt);
            this.controlSocket?.detach("seek_failed");
            this.clearRemoteNotice();
            if (how === "hold") {
                // Release the session now, but keep AVPlay's last frame until the tuner replaces it.
                this.holdingPicture = true;
                try {
                    if (this.deps.avplay.getState() === "PLAYING") this.deps.avplay.pause();
                } catch { /* AVPlay may already have stopped at EOF. */ }
            } else this.closeTransport();
        }
        const pending = attempt.replacementStart?.session;
        if (pending) attempt.replacementStart = undefined;
        if (attempt.signal.aborted) return;
        const active = how === "abandon" ? undefined : attempt.session;
        if (this.deps.channel) {
            if (active || pending || attempt.channelLoad?.start) this.deps.channel.releasing = this.releaseChannel(attempt, active, pending);
        } else {
            if (pending) this.release(attempt, pending);
            if (active) this.release(attempt, active);
        }
    }

    private release(attempt: Attempt, session: PlaybackSession): void {
        this.awaitRelease(attempt, this.stopSession(attempt, session));
    }

    private awaitRelease(attempt: Attempt, stop: Promise<void>): void {
        attempt.release = Promise.all([attempt.release, stop]);
        attempt.release.catch(() => undefined);
    }

    private fail(attempt: Attempt, error: PlaybackError, stopSession: boolean): void {
        const hadSession = attempt.session !== undefined;
        traceFailure(attempt.trace, "end", error.kind);
        attempt.seekReanchoring = false;
        if (lostPlaybackAuthority(error)) attempt.replacementStart = undefined;
        this.leave(attempt, stopSession ? "stop" : "abandon");
        if (this.attempt !== attempt) {
            return;
        }
        this.shownError = error;
        const retryable = replaysStart(error, attempt) || (!attempt.started && retryableStart(error) && (error.kind !== "settings" || this.upNext.owed !== undefined));
        this.show({ phase: "error", title: attempt.request.title, error, retryable });
        if (this.party.synced(attempt)) {
            const reason = error.kind === "terminal"
                ? error.reason
                : error.kind === "playback_failed"
                    ? "playback_failed"
                    : !hadSession && (error.kind === "server" || error.kind === "unavailable")
                        ? "start_failed"
                        : error.kind;
            const message = error.kind === "terminal" ? error.message : translate("player.error.couldNotStart");
            this.party.failed(attempt, reason, message);
        }
    }

    /** A failed progress or replan for the session. */
    private sessionFailure(attempt: Attempt, error: unknown, operation?: ReplanOperation): void {
        if (error instanceof ApiError && error.aborted) {
            return;
        }
        const canReplace = attempt.presented || (operation === "failure_recovery" && attempt.channelLoad === undefined);
        if (error instanceof ApiError && error.status === 404 && canReplace && attempt.live && this.shownError === undefined) {
            // Before the first picture only a missing session can have started a recovery cycle.
            if (!attempt.presented && attempt.recovery !== undefined) {
                noteApiError(attempt.trace, error);
                attempt.trace.exhausted = true;
                this.fail(attempt, { kind: "playback_failed" }, false);
                return;
            }
            // Back during startup must not send a STOP to the missing session.
            if (!attempt.presented) attempt.session = undefined;
            // Keep the 404 in the trace even if the replacement fails with another status.
            traceFailure(attempt.trace, "fallback", httpCode(error));
            // Counted after the failure opens its chain, which starts from zero.
            if (attempt.recovery?.active !== true) attempt.trace.reconnects++;
            this.sessionMissing(attempt);
            return;
        }
        noteApiError(attempt.trace, error);
        if (error instanceof ApiError && error.status === 410) {
            this.handleRemoteSessionEnded(sessionEndReason(error));
            return;
        }
        if (error instanceof ApiError && error.status === 404) {
            this.fail(attempt, { kind: "session_expired" }, false);
            return;
        }
        const failure = startFailure(error);
        this.fail(attempt, failure, failure.kind !== "installation_changed");
    }

    // --- reconnect and visibility ---

    private capturePosition(attempt: Attempt): void {
        const plan = attempt.plan;
        if (plan === undefined || !attempt.started || attempt.busy || attempt.restoreOpen !== undefined) {
            return;
        }
        try {
            const ms = this.deps.avplay.getCurrentTime();
            if (Number.isFinite(ms) && ms >= 0) {
                attempt.sourceSeconds = ms / 1000 + plan.timeline.timelineOffsetSeconds;
            }
        } catch {
            // Keep the last position the stream reported.
        }
    }

    private holdTimers(attempt: Attempt): void {
        attempt.cancelTimer?.();
        attempt.cancelTimer = undefined;
        attempt.cancelRecovery?.();
        attempt.cancelRecovery = undefined;
        this.cancelStartup?.();
        this.cancelStartup = undefined;
    }

    /**
     * True when an HLS playlist, or the first video variant of a master, is written with `#EXT-X-DEFINE` variables (or leaves one in a
     * segment address). The master is version 3 and clean; the define is in the variant (S95C, #650). Rendition playlists are not read. AVPlay
     * cannot read those, and handing it such a stream stops the page's JavaScript until the TV closes Silo (#650, #314),
     * so no timer could catch it. A playlist that cannot be read here is no verdict: AVPlay gets it as before.
     */
    private async playlistUnreadable(attempt: Attempt, plan: PlaybackPlan, url: string): Promise<boolean> {
        if (!servesHls(plan)) return false;
        let heads: string[];
        try {
            heads = await this.deps.session.http.playlistHeads(url, attempt.signal);
        } catch {
            return false;
        }
        if (!heads.some(head => /#EXT-X-DEFINE|\{\$/.test(head))) return false;
        console.warn(`Auger playback: the HLS playlist uses #EXT-X-DEFINE, which AVPlay cannot read (delivery ${plan.delivery})`);
        return true;
    }

    private armStartup(attempt: Attempt, transport: number, deadline = this.deps.clock.now() + STARTUP_TIMEOUT_MS): void {
        this.startupDue = deadline;
        this.cancelStartup?.();
        this.cancelStartup = undefined;
        if (attempt.hidden || attempt.restoring) return;
        this.cancelStartup = this.deps.clock.schedule(() => {
            this.startupDue = undefined;
            if (transport === this.transport.generation && !attempt.started && !attempt.hidden && attempt.live) {
                const releaseSeek = this.releaseStartupSeek;
                this.releaseStartupSeek = undefined;
                releaseSeek?.();
                noteAvplay(attempt, "startup_timeout");
                this.routeFailed(attempt, "avplay_startup_timeout");
            }
        }, Math.max(0, deadline - this.deps.clock.now()));
    }

    private showLoading(attempt: Attempt, detail: "reconnecting" | "restoring" | undefined): void {
        this.show({ phase: "loading", title: attempt.request.title, ...(detail === undefined ? {} : { detail }),
            ...(detail === undefined && attempt.seekReanchoring && attempt.seekTarget !== undefined ? { seekTarget: attempt.seekTarget } : {}) });
    }

    private recoverConnection(attempt: Attempt, failureCode = "connection_lost"): void {
        attempt.subtitles.onConnectionRecoveryStarted();
        if (!attempt.live || !attempt.presented) {
            this.fail(attempt, { kind: "network" }, true);
            return;
        }
        if (attempt.recovery?.active === true) {
            return;
        }
        this.capturePosition(attempt);
        this.dropSeekReload(attempt);
        traceFailure(attempt.trace, "fallback", failureCode);
        attempt.trace.reconnects++;
        attempt.cancelTimer?.();
        attempt.cancelTimer = undefined;
        this.closeTransport();
        attempt.started = false;
        attempt.busy = false;
        attempt.buffering = false;
        attempt.resuming = true;
        this.showLoading(attempt, "reconnecting");
        this.party.publish(attempt);
        this.arm(attempt, false, attempt.replacementStart === undefined ? "replan" : "start");
    }

    private releaseFailedRoute(attempt: Attempt): void {
        const plan = attempt.plan;
        if (plan !== undefined && attempt.attemptedKeys[attempt.attemptedKeys.length - 1] === plan.planAttemptKey) {
            attempt.attemptedKeys.pop();
        }
        if (attempt.recoveries > 0) {
            attempt.recoveries -= 1;
        }
        attempt.busy = false;
    }

    private noteTransportUnanswered(attempt: Attempt, error: unknown): void {
        const recovery = attempt.recovery;
        if (recovery === undefined || !recovery.active || !attempt.live) {
            this.fail(attempt, { kind: "network" }, true);
            return;
        }
        this.closeTransport();
        attempt.started = false;
        this.party.publish(attempt);
        const action = recovery.retryLater(this.deps.clock.now());
        if (action.kind === "give_up") {
            enterStage(attempt.trace, "reconnect");
            noteApiError(attempt.trace, error);
            this.giveUp(attempt);
            return;
        }
        if (action.kind === "wait") {
            this.scheduleRecovery(attempt, action.delayMs);
        }
        this.showLoading(attempt, "reconnecting");
    }

    private sessionMissing(attempt: Attempt): void {
        if (!attempt.live) {
            return;
        }
        // Either progress or the seek can report the missing session first. Recovery resumes at the old position, or at the newest queued skip.
        if (attempt.seekReanchoring) this.settlePendingRecapSkip(attempt, attempt.pendingRecapSkip, false);
        this.dropSeekReload(attempt);
        const recovery = attempt.recovery;
        if (recovery?.active === true) {
            recovery.step = "start";
            if (attempt.recoveryPending) {
                return;
            }
            this.showLoading(attempt, "reconnecting");
            this.scheduleRecovery(attempt, 0);
            return;
        }
        this.capturePosition(attempt);
        attempt.cancelTimer?.();
        attempt.cancelTimer = undefined;
        this.closeTransport();
        attempt.started = false;
        attempt.resuming = true;
        this.showLoading(attempt, "reconnecting");
        this.party.publish(attempt);
        this.arm(attempt, false, "start", true);
    }

    private arm(attempt: Attempt, fresh: boolean, step: RecoveryStep, immediate = false): void {
        const recovery = attempt.recovery ?? (attempt.recovery = new PlaybackRecovery());
        const action = recovery.begin(this.deps.clock.now(), fresh, step);
        switch (action.kind) {
            case "join":
                return;
            case "give_up":
                this.giveUp(attempt);
                return;
            case "wait":
                this.scheduleRecovery(attempt, immediate ? 0 : action.delayMs);
                return;
            default: {
                const unreachable: never = action;
                return unreachable;
            }
        }
    }

    private scheduleRecovery(attempt: Attempt, delayMs: number): void {
        const recovery = attempt.recovery;
        if (recovery === undefined) {
            return;
        }
        const due = Math.max(this.deps.clock.now() + delayMs, attempt.recoveryRetryAt);
        recovery.dueAt = due;
        attempt.cancelRecovery?.();
        attempt.cancelRecovery = undefined;
        if (attempt.hidden) {
            return;
        }
        const generation = recovery.generation;
        attempt.cancelRecovery = this.deps.clock.schedule(() => {
            if (recovery.generation === generation && attempt.live && !attempt.hidden) {
                void this.runRecovery(attempt);
            }
        }, Math.max(0, due - this.deps.clock.now()));
    }

    private async runRecovery(attempt: Attempt): Promise<void> {
        const recovery = attempt.recovery;
        if (recovery === undefined || !recovery.active || !attempt.live || attempt.hidden || attempt.restoring || attempt.recoveryPending) {
            return;
        }
        const generation = recovery.generation;
        const session = attempt.session;
        const step = recovery.step;
        const current = (): boolean => this.attempt === attempt && attempt.live && recovery.active && recovery.generation === generation && attempt.session === session;
        attempt.recoveryPending = true;
        recovery.beginAttempt();
        try {
            if (step === "start") {
                await this.recoveryStart(attempt, current);
                return;
            }
            beginReconnectAttempt(attempt.trace);
            const decision = await this.recoveryReplan(attempt);
            attempt.recoverySpec = undefined;
            if (!current()) {
                return;
            }
            if (decision.outcome === "playable") {
                if (decision.sessionId !== session?.id) {
                    recovery.end(false, this.deps.clock.now());
                    this.fail(attempt, { kind: "server" }, true);
                    return;
                }
                attempt.busy = false;
                attempt.resuming = true;
                this.adopt(attempt, decision.plan, decision.serverFeatures);
                return;
            }
            attempt.retirePredecessor = true;
            recovery.step = "start";
            await this.applyVerdict(attempt, { kind: "start_new_session" });
        } catch (error) {
            if (!current()) {
                return;
            }
            if (error instanceof ApiError && error.aborted) {
                return;
            }
            if (!unanswered(error)) attempt.recoverySpec = undefined;
            const verdict = recoveryVerdict(error, step);
            if (verdict.kind === "start_new_session") {
                attempt.retirePredecessor = !(error instanceof ApiError && error.status === 404);
                traceFailure(attempt.trace, "fallback", httpCode(error));
            } else {
                recordReconnectError(attempt.trace, error, verdict);
            }
            await this.applyVerdict(attempt, verdict);
        } finally {
            attempt.recoveryPending = false;
        }
    }

    private recoveryReplan(attempt: Attempt): Promise<PlaybackDecision> {
        const plan = attempt.plan;
        const session = attempt.session;
        const installationId = attempt.installationId;
        if (plan === undefined || session === undefined || installationId === undefined) {
            return Promise.reject(new ApiError({ kind: "invalid_response", path: "playback_recovery" }));
        }
        const replan = attempt.recoverySpec ?? this.buildReplanSpec(attempt, session, installationId, plan, "track_change", attempt.sourceSeconds, attempt.subtitles.chosenTracks(plan));
        attempt.recoverySpec = replan;
        return this.deps.session.call({ ...replan, profileScoped: true, signal: attempt.signal });
    }

    private replacementBody(attempt: Attempt): StartPlaybackBody {
        const plan = attempt.plan;
        const profile = this.deps.session.activeProfile;
        const installationId = attempt.installationId;
        if (plan === undefined || profile === undefined || installationId === undefined) {
            throw new ApiError({ kind: "invalid_response", path: "playback_recovery.start" });
        }
        const audio = plan.selectedTracks.audio?.id;
        const subtitle = attempt.subtitles.recoveryStartTrackId(plan);
        return {
            installation_id: installationId,
            protocol_version: 3,
            client_features: this.features(attempt),
            file_id: plan.effectiveMediaFileId,
            profile_id: profile.id,
            playback_attempt_id: this.newId(),
            quality_preference: attempt.qualityPreference,
            ...(attempt.bandwidthCapKbps === undefined ? {} : { bandwidth_cap_kbps: attempt.bandwidthCapKbps }),
            ...this.startBufferingMembers(attempt, false),
            subtitle_fidelity_preference: "compatible",
            start_position: attempt.sourceSeconds,
            ...(attempt.request.tvReceivedAt === undefined ? {} : { origin: "tv", progress_persistence: "client" }),
            ...(audio === undefined ? {} : { audio_track_id: audio }),
            ...(subtitle === undefined ? {} : { subtitle_track_id: subtitle }),
            ...(attempt.request.allowAlternateVersions === undefined ? {} : { allow_alternate_versions: attempt.request.allowAlternateVersions }),
            ...this.reportedPlayback(attempt),
        };
    }

    private async recoveryStart(attempt: Attempt, current: () => boolean): Promise<void> {
        const recovery = attempt.recovery;
        if (recovery === undefined) {
            return;
        }
        beginReconnectAttempt(attempt.trace);
        let settled = (): void => undefined;
        attempt.replacing = new Promise(resolve => { settled = resolve; });
        try {
            const start = attempt.replacementStart ??= { body: this.replacementBody(attempt), session: undefined };
            const pending = this.deps.session.call({ ...operations.startPlayback(start.body), profileScoped: true, signal: attempt.signal });
            if (attempt.channelLoad) attempt.channelLoad.start = { decision: pending, id: start.body.playback_attempt_id };
            let decision: PlaybackDecision;
            try { decision = await pending; }
            finally { if (attempt.channelLoad?.start?.decision === pending) delete attempt.channelLoad.start; }
            if (attempt.replacementStart !== start) return;
            if (decision.outcome !== "playable") {
                if (!current()) return;
                recovery.end(false, this.deps.clock.now());
                attempt.replacementStart = undefined;
                this.fail(attempt, traceDecision(attempt.trace, decision), attempt.retirePredecessor);
                return;
            }
            const replacement = start.session ?? new PlaybackSession(decision.sessionId, start.body.playback_attempt_id);
            if (!attempt.live) {
                if (!this.deps.channel) this.release(attempt, replacement);
                return;
            }
            if (!current()) {
                start.session = replacement;
                return;
            }
            if (attempt.retirePredecessor && attempt.session !== undefined) {
                // A stale plan does not prove the predecessor session has ended.
                void this.stopSession(attempt, attempt.session).catch(() => undefined);
                attempt.retirePredecessor = false;
            }
            this.adoptSession(attempt, replacement);
            attempt.replacementStart = undefined;
            // Once startup has its replacement, leave the full reconnect budget for playback.
            if (!attempt.presented) recovery.end(false, this.deps.clock.now());
            this.syncControlSocket(attempt);
            attempt.resuming = true;
            if (this.party.synced(attempt)) attempt.paused = true;
            this.party.publish(attempt);
            attempt.bufferingQuality.newAttempt();
            this.adopt(attempt, decision.plan, decision.serverFeatures);
        } catch (error) {
            if (!attempt.live && mayHoldStream(error)) this.awaitRelease(attempt, Promise.reject(error));
            if (!current()) {
                return;
            }
            if (error instanceof ApiError && error.aborted) {
                return;
            }
            const verdict = recoveryVerdict(error, "start");
            if (!attempt.presented && (verdict.kind === "retry" || verdict.kind === "give_up")) {
                noteApiError(attempt.trace, error);
                if (mayHoldStream(error)) this.awaitRelease(attempt, Promise.reject(error));
                this.fail(attempt, startFailure(error), false);
                return;
            }
            recordReconnectError(attempt.trace, error, verdict);
            await this.applyVerdict(attempt, verdict);
        } finally {
            settled();
        }
    }

    private async applyVerdict(attempt: Attempt, verdict: RecoveryVerdict): Promise<void> {
        const recovery = attempt.recovery;
        switch (verdict.kind) {
            case "retry": {
                if (recovery === undefined) {
                    return;
                }
                if (verdict.retryAfterMs !== undefined) attempt.recoveryRetryAt = Math.max(attempt.recoveryRetryAt, this.deps.clock.now() + verdict.retryAfterMs);
                const action = recovery.retryLater(this.deps.clock.now());
                if (action.kind === "give_up") {
                    this.giveUp(attempt);
                } else if (action.kind === "wait") {
                    this.scheduleRecovery(attempt, action.delayMs);
                }
                return;
            }
            case "start_new_session":
                if (recovery !== undefined) {
                    const generation = recovery.generation;
                    recovery.step = "start";
                    if (attempt.hidden || attempt.restoring) {
                        this.scheduleRecovery(attempt, 0);
                    } else {
                        const session = attempt.session;
                        await this.recoveryStart(attempt, () => this.attempt === attempt && attempt.live && recovery.active && recovery.generation === generation && attempt.session === session);
                    }
                }
                return;
            case "give_up":
                this.giveUp(attempt);
                return;
            case "installation_changed":
                recovery?.end(false, this.deps.clock.now());
                this.fail(attempt, { kind: "installation_changed" }, false);
                return;
            case "ended": {
                recovery?.end(false, this.deps.clock.now());
                this.handleRemoteSessionEnded(verdict.reason);
                return;
            }
            case "revoked":
                recovery?.end(false, this.deps.clock.now());
                this.fail(attempt, { kind: "revoked" }, false);
                return;
            default: {
                const unreachable: never = verdict;
                return unreachable;
            }
        }
    }

    private giveUp(attempt: Attempt): void {
        attempt.recovery?.end(false, this.deps.clock.now());
        attempt.resuming = false;
        if (this.attempt !== attempt || !attempt.live) {
            return;
        }
        enterStage(attempt.trace, "reconnect");
        const error: PlaybackError = { kind: "network" };
        traceFailure(attempt.trace, "end", error.kind);
        attempt.trace.exhausted = true;
        this.shownError = error;
        this.show({ phase: "error", title: attempt.request.title, error, retryable: true });
        this.party.failed(attempt, "network", translate("player.error.connectionLost"));
    }

    private async resumeVisible(attempt: Attempt): Promise<void> {
        const generation = ++attempt.resumeGeneration;
        if (attempt.installationId === undefined) return;
        const current = (): boolean => attempt.live && attempt.resumeGeneration === generation && this.attempt === attempt;
        const gate = await this.revalidate(attempt);
        if (!current() || this.shownError !== undefined) {
            return;
        }
        attempt.hidden = false;
        this.sleepTimer.reconcile();
        if (!current() || this.shownError !== undefined) {
            return;
        }
        if (!gate.ok) {
            if ("ignored" in gate) {
                return;
            }
            if (gate.error.kind === "network" && attempt.presented) {
                if (attempt.recovery?.active === true) {
                    this.closeTransport();
                    attempt.started = false;
                    const due = attempt.recovery.dueAt ?? this.deps.clock.now();
                    this.scheduleRecovery(attempt, Math.max(0, due - this.deps.clock.now()));
                    this.showLoading(attempt, "reconnecting");
                    this.party.publish(attempt);
                } else {
                    this.recoverConnection(attempt);
                }
                return;
            }
            this.fail(attempt, gate.error, !lostPlaybackAuthority(gate.error));
            return;
        }
        attempt.restoring = false;
        this.controlSocket?.setVisible(true);
        if (!attempt.started && this.startupDue !== undefined) {
            this.armStartup(attempt, this.transport.generation, this.startupDue);
            return;
        }
        if (attempt.suspended && attempt.plan !== undefined) {
            const transport = this.transport.generation;
            const restored = await this.warmRestore(attempt, gate.token);
            if (!current() || transport !== this.transport.generation) {
                return;
            }
            if (restored) {
                attempt.subtitles.onWarmRestored();
                this.restartProgress(attempt);
                this.party.resumed(attempt);
                this.runQueuedReanchor(attempt);
                return;
            }
            this.recoverConnection(attempt);
            return;
        }
        if (attempt.suspendedReady && attempt.plan !== undefined) {
            attempt.suspendedReady = false;
            if (!this.startPlaying(attempt, attempt.plan, true)) this.recoverConnection(attempt);
            return;
        }
        if (attempt.deferredOpen && attempt.plan !== undefined) {
            attempt.deferredOpen = false;
            await this.open(attempt, attempt.plan);
            return;
        }
        if (attempt.recovery?.active === true) {
            if (attempt.recoveryPending) return;
            const due = attempt.recovery.dueAt ?? this.deps.clock.now();
            this.scheduleRecovery(attempt, Math.max(0, due - this.deps.clock.now()));
            this.showLoading(attempt, "reconnecting");
            return;
        }
        this.restartProgress(attempt);
    }

    private async revalidate(attempt: Attempt): Promise<{ ok: true; token: string } | { ok: false; ignored: true } | { ok: false; error: PlaybackError }> {
        try {
            const capabilities = await this.deps.session.call({ ...operations.playbackCapabilities(), profileScoped: true, signal: attempt.signal });
            if (!attempt.live || attempt.signal.aborted) {
                return { ok: false, ignored: true };
            }
            const profile = this.deps.session.activeProfile;
            const installationId = capabilities.installationId;
            if (capabilities.state !== "available" || !capabilities.allowed || capabilities.protocolVersions.indexOf(3) === -1 || installationId === undefined || profile === undefined) {
                return { ok: false, error: { kind: "unavailable" } };
            }
            if (installationId !== attempt.installationId) {
                return { ok: false, error: { kind: "installation_changed" } };
            }
            if (profile.id !== attempt.profileId) {
                return { ok: false, error: { kind: "revoked" } };
            }
            const token = await this.deps.session.mediaToken(attempt.signal);
            if (!attempt.live) {
                return { ok: false, ignored: true };
            }
            return { ok: true, token };
        } catch (error) {
            if (error instanceof ApiError && error.aborted) {
                return { ok: false, ignored: true };
            }
            if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                return { ok: false, error: { kind: "revoked" } };
            }
            if (error instanceof ApiError && error.problemId === "installation_changed") {
                return { ok: false, error: { kind: "installation_changed" } };
            }
            if (unanswered(error)) {
                return { ok: false, error: { kind: "network" } };
            }
            return { ok: false, error: startFailure(error) };
        }
    }

    private async warmRestore(attempt: Attempt, token: string): Promise<boolean> {
        const plan = attempt.plan;
        if (plan === undefined || this.deps.avplay.restoreAsync === undefined) {
            return false;
        }
        const url = this.urlWithToken(plan, token);
        if (url === undefined) {
            return false;
        }
        const resumeMs = Math.max(0, Math.round((attempt.sourceSeconds - plan.timeline.timelineOffsetSeconds) * 1000));
        const generation = attempt.resumeGeneration;
        this.showLoading(attempt, "restoring");
        const open = {};
        attempt.restoreOpen = open;
        const close = (): void => {
            if (attempt.restoreOpen === open) attempt.restoreOpen = undefined;
        };
        const transport = this.transport.generation;
        const current = (): boolean => attempt.live && this.attempt === attempt && !attempt.hidden && attempt.resumeGeneration === generation;
        // An earlier restore still out suspends its stream when it answers, so this one starts from there.
        while (this.transport.restoring !== undefined) await this.transport.restoring;
        if (!current() || transport !== this.transport.generation) {
            close();
            return false;
        }
        return new Promise<boolean>((resolve) => {
            this.transport.restore(url, resumeMs, restored => {
                close();
                if (!current()) {
                    // Nobody watches this restore any more, and it may have set the stream playing.
                    if (attempt.live && this.attempt === attempt && transport === this.transport.generation) {
                        try {
                            this.deps.avplay.suspend?.();
                        } catch {
                            // Closed instead, so nothing plays on unseen; the return reconnects.
                            this.recoverConnection(attempt);
                        }
                    }
                    resolve(false);
                    return;
                }
                if (!restored) {
                    resolve(false);
                    return;
                }
                attempt.suspended = false;
                attempt.started = true;
                attempt.presented = true;
                this.readHUD(attempt);
                attempt.resuming = false;
                try {
                    attempt.hud.restore(this.deps.avplay, plan, !this.group && attempt.request.watchParty !== true, this.group !== undefined);
                    if (attempt.sleepPauseAfterChange) {
                        attempt.sleepPauseAfterChange = false;
                        attempt.paused = true;
                    }
                    if (attempt.paused) {
                        if (this.deps.avplay.getState() === "PLAYING") {
                            this.deps.avplay.pause();
                        }
                    } else if (this.deps.avplay.getState() === "PAUSED") {
                        this.deps.avplay.play();
                    }
                } catch {
                    // The next key tries again.
                }
                attempt.appliedRect = undefined;
                this.upNext.updatePrompt(attempt);
                this.paintRect(attempt);
                this.showPlayback(attempt);
                resolve(true);
            }, STARTUP_TIMEOUT_MS);
        }).finally(close);
    }

    private urlWithToken(plan: PlaybackPlan, token: string): string | undefined {
        const stream = streamUrl(plan, this.deps.session.http.base);
        return stream?.needsToken === true ? withMediaToken(stream.published, token) : stream?.published;
    }

    private restartProgress(attempt: Attempt): void {
        if (!attempt.live || attempt.hidden || attempt.recovery?.active === true || !attempt.presented || !attempt.started) {
            return;
        }
        this.syncControlSocket(attempt);
        if (attempt.cancelTimer !== undefined) {
            return;
        }
        const remaining = attempt.progressDue === undefined ? PROGRESS_INTERVAL_MS : Math.max(0, attempt.progressDue - this.deps.clock.now());
        if (remaining === 0) {
            attempt.progressDue = undefined;
            this.sendProgress(attempt);
            this.scheduleProgress(attempt);
            return;
        }
        attempt.progressDue = this.deps.clock.now() + remaining;
        attempt.cancelTimer = this.deps.clock.schedule(() => {
            attempt.cancelTimer = undefined;
            attempt.progressDue = undefined;
            if (!attempt.live || attempt.hidden || attempt.recovery?.active === true) {
                return;
            }
            this.sendProgress(attempt);
            this.scheduleProgress(attempt);
        }, remaining);
    }

    // --- helpers ---

    /** Claim the marker before seeking, since AVPlay can report another time synchronously. */
    private autoSkipMarker(attempt: Attempt, marker: SkipMarker): boolean {
        if (!attempt.started || attempt.busy || attempt.hidden || attempt.paused || attempt.hold || attempt.suspended || attempt.suspendedReady || restorePending(attempt) || attempt.request.tvReceivedAt !== undefined || this.party.synced(attempt)) return false;
        const endCredits = marker.kind === "credits" && this.upNext.creditsEndTime(attempt, marker.endSeconds) !== undefined;
        if (!endCredits && (this.group?.follows || attempt.groupSkip || attempt.refusedGroupSkip === marker)) return false;
        let recapKey: string | undefined;
        if (marker.kind === "recap") {
            if (!attempt.skipRecap || !attempt.markers || attempt.queuedReanchorSeconds !== undefined) return false;
            recapKey = `${attempt.markers.fileId}:${marker.startSeconds}:${marker.endSeconds}`;
            if (attempt.skippedRecaps.has(recapKey)) return false;
            attempt.skippedRecaps.add(recapKey);
            if (!this.group) attempt.pendingRecapSkip = recapKey;
        } else {
            if (marker.kind === "intro" ? attempt.introMode !== "always" : !attempt.skipCredits) return false;
            if (attempt.skippedMarkers.has(marker)) return false;
            attempt.skippedMarkers.add(marker);
        }
        const undo = marker.kind === "intro" ? marker.startSeconds : undefined;
        if (this.group && !endCredits) {
            const id = this.newId();
            attempt.groupSkip = { id, marker, recapKey };
            attempt.undoSkip = undo;
            this.requestGroupSeek(this.group, attempt, marker.endSeconds, id);
            return true;
        }
        attempt.undoSkip = undefined;
        attempt.pendingSkipUndo = undo;
        if (marker.kind === "credits") {
            this.upNext.performCreditsSkip(attempt, marker.endSeconds, !!this.group);
        } else {
            this.seekAbsolute(marker.endSeconds);
            // Apple arms Watch Intro's five seconds as it issues the skip, so the seek counts against them.
            this.showPlayback(attempt);
        }
        return true;
    }

    private readMarkers(attempt: Attempt, fileId: string): void {
        if (attempt.markers?.fileId === fileId) return;
        const markers = { fileId, segments: [] as readonly TimelineMarker[] };
        attempt.markers = markers;
        void this.deps.session.call({ ...operations.fileMarkers(fileId), profileScoped: true, signal: attempt.signal }).then(
            segments => {
                if (!attempt.live || attempt.markers !== markers) return;
                markers.segments = segments;
                const marker = markerAt(segments, attempt.sourceSeconds);
                if (marker?.kind === "recap" && this.autoSkipMarker(attempt, marker)) return;
                this.showPlayback(attempt);
            },
            () => { /* Optional markers never interrupt playback. */ },
        );
    }

    /** Resends the identical request after no answer or a transient refusal; the contract replays it. */
    private async resend<T>(attempt: Attempt, send: () => Promise<T>, sent = 0, session = attempt.session, stopSignal?: AbortSignal): Promise<T> {
        const signal = stopSignal ?? attempt.channelLoad?.waiting.signal ?? attempt.signal;
        const cancelled = () => signal.aborted || (!stopSignal && !attempt.live);
        for (let index = sent; ; index++) {
            if (cancelled()) throw abortedError();
            try {
                return await send();
            } catch (error) {
                if (cancelled()) throw abortedError();
                const delay = RESEND_DELAYS_MS[index];
                if (!(error instanceof ApiError) || !error.transient) throw error;
                const trace = attempt.session === session ? attempt.trace : undefined;
                if (delay === undefined) {
                    if (trace?.stage === "start") trace.exhausted = true;
                    throw error;
                }
                if (trace !== undefined) {
                    if (trace.stage === "start") traceFailure(trace, "retry", httpCode(error) ?? "no_response");
                    else traceStep(trace, "retry", httpCode(error));
                    trace.resends++;
                }
                await sleep(this.deps.clock, Math.max(delay, (error.retryAfterSeconds ?? 0) * 1000), signal, abortedError);
            }
        }
    }

    private active(): Attempt | undefined {
        const attempt = this.attempt;
        return attempt !== undefined && attempt.live ? attempt : undefined;
    }

    private showPlayback(attempt: Attempt): void {
        const plan = attempt.plan;
        // A late read must not draw over the Restoring overlay; the restore itself draws the view when it ends.
        if (this.attempt !== attempt || !attempt.live || !attempt.started || plan === undefined || restorePending(attempt)) {
            return;
        }
        const frozen = attempt.busy && !attempt.subtitles.isReporting;
        const party = this.party.view(attempt);
        const watchParty = party !== undefined;
        const fixedSpeed = watchParty || this.group !== undefined;
        if (!attempt.busy && !attempt.hidden) attempt.hud.followGroup(this.deps.avplay, plan, fixedSpeed);
        const video = videoOptions(this.deps.avplay.setSpeed !== undefined, this.deps.avplay.setDisplayMethod !== undefined, plan.streamProtocol);
        const skipMarker = frozen || party?.canSeek === false
            ? undefined
            : markerAt(
                (attempt.markers?.segments ?? []).filter(
                    marker => marker.kind === "recap" ? watchParty || !attempt.skipRecap
                        : marker.kind !== "intro" || attempt.introMode === "ask" || (watchParty && attempt.introMode === "always"),
                ),
                attempt.sourceSeconds,
            );
        const { width, height } = plan.source;
        const detail = attempt.hud.metadata;
        const episode = attempt.hud.channelEpisode ?? (attempt.request.tvReceivedAt !== undefined && detail?.type === "episode" && detail.id === attempt.request.contentId ? detail : undefined);
        const labels = episode ?? attempt.request;
        this.show({
            phase: attempt.paused ? "paused" : "playing",
            title: labels.title,
            positionSeconds: this.group?.pendingSeek ?? this.party.position(attempt),
            seriesTitle: labels.seriesTitle,
            seriesId: attempt.request.seriesId ?? attempt.hud.metadata?.seriesId,
            seasonNumber: labels.seasonNumber,
            episodeNumber: labels.episodeNumber,
            ...(labels.episodeLabels === undefined ? {} : { episodeLabels: labels.episodeLabels }),
            ...(labels.airDate === undefined ? {} : { airDate: labels.airDate }),
            durationSeconds: plan.durationSeconds,
            buffering: attempt.buffering,
            ...this.upNext.view(attempt, plan),
            resumePending: attempt.paused && attempt.pauseAfterSeek === false,
            ...(this.cameUpPaused(attempt) ? { joinLiveOnPlay: true } : {}),
            transportCommandCount: attempt.transportCommandCount,
            tracks: trackView(attempt, plan),
            hud: {
                ...(this.sleepTimer.active ? { sleepTimer: this.sleepTimer.remainingSeconds } : {}),
                chapters: attempt.hud.chapters, chapterState: attempt.hud.chapterState,
                overview: attempt.hud.metadata?.overview ?? attempt.request.overview,
                metadata: attempt.hud.metadata, metadataFailed: attempt.hud.metadataFailed,
                stats: planStats(plan, liveStats(attempt, plan, this.deps.session.http.base.baseUrl, playbackStatus({
                    ended: this.upNext.finishing || attempt.endedDuringChange || party?.playbackEnded === true,
                    reconnecting: attempt.recovery?.active === true || (!currentNetwork().online && (attempt.buffering || attempt.bufferingQuality.stalled)),
                    loading: !attempt.started || attempt.restoring || attempt.suspended || attempt.suspendedReady || attempt.resuming || (attempt.busy && changeHoldsBusy(attempt) && !attempt.subtitles.isReporting),
                    seeking: this.transport.seeking !== undefined || (attempt.busy && !changeHoldsBusy(attempt)),
                    paused: attempt.paused,
                    stalled: attempt.bufferingQuality.stalled,
                    rebuffering: attempt.buffering,
                }), attempt.started && !attempt.hidden && !attempt.restoring && !attempt.suspended && this.transport.seeking === undefined ? currentBandwidthBps(this.deps.avplay) : undefined)),
                ...(fixedSpeed ? { ...video, speeds: [] } : video),
                speed: fixedSpeed ? 1 : attempt.hud.speed, aspect: attempt.hud.aspect,
                autoNext: !watchParty && attempt.autoNextSupported ? attempt.autoNext : undefined,
                busy: attempt.hud.autoBusy || attempt.busy,
                message: attempt.hud.message,
            },
            seekIntervals: attempt.seekIntervals,
            previewKey: frozen ? undefined : attempt.previewKey,
            groupId: this.group?.source.groupId,
            captions: attempt.subtitles.captionsView(plan, attempt.hidden || attempt.restoring || frozen),
            skipMarker,
            markers: attempt.markers?.segments,
            ...(this.deps.channel ? { picture: { fileId: plan.effectiveMediaFileId, aspect: width && height ? width / height : undefined } } : {}),
            undoSkipSeconds: attempt.undoSkip ?? attempt.pendingSkipUndo,
            ...(party === undefined ? {} : { watchParty: party }),
        });
        this.upNext.drawn(attempt);
    }

    private flushPendingRect(attempt: Attempt): void {
        if (attempt.rectPending && !attempt.busy && this.canApplyDisplayRect(attempt)) {
            this.paintRect(attempt);
        }
    }

    /** AVPlay's callback comes twice a second, too coarse for a phone that plays in step. Its clock was good to 10 ms on an S95C. */
    private positionNow(attempt: Attempt): number {
        // Up Next can mark a title finished while the group still follows the playing credits.
        const reported = this.group ? attempt.sourceSeconds : this.reportPosition(attempt);
        if (attempt.plan === undefined || attempt.paused || attempt.busy || attempt.buffering || attempt.hidden || this.transport.seeking !== undefined || reported !== attempt.sourceSeconds) return reported;
        const seconds = this.playerClock(attempt);
        // Parked, it shows the frame its clock names.
        return seconds === undefined ? reported : Math.max(0, seconds - (attempt.hold ? 0 : OUTPUT_DELAY_SECONDS));
    }

    private playerClock(attempt: Attempt): number | undefined {
        if (attempt.plan === undefined) return undefined;
        try {
            const seconds = this.deps.avplay.getCurrentTime() / 1000 + attempt.plan.timeline.timelineOffsetSeconds;
            // Anything further off than a missed callback or two is a load or a seek, whose own position counts.
            // A parked screen has waited for its frame, so its clock counts also where the seek landed elsewhere.
            return Math.abs(seconds - attempt.sourceSeconds) < (attempt.hold && this.transport.seeking === undefined ? 15 : 2) ? seconds : undefined;
        } catch {
            return undefined;
        }
    }

    private reportPosition(attempt: Attempt): number {
        const duration = attempt.plan?.durationSeconds;
        return duration !== undefined && this.upNext.finishes(attempt) ? duration : attempt.sourceSeconds;
    }

    private canApplyDisplayRect(attempt: Attempt): boolean {
        return !attempt.hidden && !restorePending(attempt) && !attempt.suspended && !attempt.suspendedReady;
    }

    private paintRect(attempt: Attempt): void {
        if (!this.canApplyDisplayRect(attempt)) {
            attempt.appliedRect = undefined;
            attempt.rectPending = true;
            return;
        }
        try {
            this.setDisplayRect(attempt);
            attempt.rectPending = false;
        } catch {
            attempt.appliedRect = undefined;
            attempt.rectPending = true;
        }
    }

    private channelListOpen = false;

    setChannelListOpen(open: boolean): void {
        this.channelListOpen = open;
        const attempt = this.active();
        if (attempt) this.paintRect(attempt);
    }

    private displayRect(attempt: Attempt): readonly [number, number, number, number] {
        if (this.channelListOpen) return CHANNEL_LIST_RECT;
        return attempt.prompt !== undefined
            ? [upNextPreviewLeft(SCREEN.width, textIsRightToLeft()), UP_NEXT_PREVIEW.top, UP_NEXT_PREVIEW.width, UP_NEXT_PREVIEW.height]
            : [0, 0, SCREEN.width, SCREEN.height];
    }

    private setDisplayRect(attempt: Attempt): void {
        const next = this.displayRect(attempt);
        const current = attempt.appliedRect;
        if (current !== undefined && current[0] === next[0] && current[1] === next[1] && current[2] === next[2] && current[3] === next[3]) return;
        this.deps.avplay.setDisplayRect(next[0], next[1], next[2], next[3]);
        attempt.appliedRect = next;
    }

    private show(view: PlaybackView): void {
        this.base = view;
        const attempt = this.attempt;
        if (attempt !== undefined && attempt.live) {
            const serial = ++this.shown;
            this.syncBuffering(attempt);
            // The sync can draw a newer view of its own (a pill, a restore that began a change): this one is stale.
            if (this.shown !== serial) return;
            if (view.phase === "loading" || view.phase === "playing" || view.phase === "paused") {
                const { pill, notice } = attempt.bufferingQuality;
                const remote = this.remoteNotice;
                if (pill !== undefined || notice !== undefined || remote !== undefined) {
                    view = {
                        ...view,
                        ...(pill === undefined ? {} : { bufferingPill: pill }),
                        ...(notice === undefined ? {} : { bufferingNotice: notice }),
                        ...(remote === undefined ? {} : { remoteNotice: remote }),
                    };
                }
            }
        }
        this.current = view;
        for (const listener of this.listeners.slice()) {
            listener(view);
        }
    }

    // --- Remote playback control (`silo.playback-control.v2`) ---

    private syncControlSocket(attempt: Attempt): void {
        if (this.controlSocket === undefined || !attempt.live || this.attempt !== attempt || attempt.session === undefined) return;
        this.controlSocket.setVisible(!attempt.hidden);
        this.controlSocket.attach({ sessionId: attempt.session.id, installationId: attempt.installationId });
    }

    private settleRemoteReanchor(moved: boolean, attempt?: Attempt): void {
        const pending = this.remoteReanchor;
        if (pending === undefined || (attempt !== undefined && pending.attempt !== attempt)) return;
        this.remoteReanchor = undefined;
        pending.resolve(moved);
    }

    private clearRemoteNotice(): void {
        this.cancelRemoteNotice?.();
        this.cancelRemoteNotice = undefined;
        this.remoteNotice = undefined;
    }

    private showRemoteNotice(notice: RemoteNoticeView, durationMs: number): void {
        this.cancelRemoteNotice?.();
        this.remoteNotice = notice;
        this.cancelRemoteNotice = this.deps.clock.schedule(() => {
            this.cancelRemoteNotice = undefined;
            if (this.remoteNotice !== notice) return;
            this.remoteNotice = undefined;
            if (this.attempt !== undefined && this.attempt.live) {
                this.show(this.base);
            }
        }, durationMs);
        if (this.attempt !== undefined && this.attempt.live) {
            this.show(this.base);
        }
    }

    private async handleRemoteControlCommand(command: PlaybackControlCommand): Promise<PlaybackControlCommandResult> {
        const attempt = this.active();
        if (attempt === undefined || attempt.session?.id !== command.sessionId) {
            return { status: "rejected", error: "no_active_session" };
        }
        switch (command.name) {
            case "pause":
            case "unpause":
            case "play_pause":
            case "seek": {
                if (this.party.synced(attempt)) {
                    return { status: "rejected", error: "watch_party_active" };
                }
                if (command.name === "pause" || command.name === "unpause" || command.name === "play_pause") {
                    if (!attempt.started || attempt.busy || attempt.hidden || restorePending(attempt)) {
                        return { status: "rejected", error: "playback_not_ready" };
                    }
                    const targetPaused = command.name === "pause"
                        ? true
                        : command.name === "unpause"
                            ? false
                            : !attempt.paused;
                    return this.applyPaused(attempt, targetPaused)
                        ? { status: "completed" }
                        : { status: "rejected", error: "transport_failed" };
                }
                const position = readSeekPosition(command.payload);
                if (position === undefined) {
                    return { status: "rejected", error: "missing_seek_position" };
                }
                if (
                    !attempt.started ||
                    attempt.plan === undefined ||
                    attempt.busy ||
                    attempt.hidden ||
                    restorePending(attempt) ||
                    (!seekableAt(attempt.plan, Math.max(0, Math.min(position, attempt.plan.durationSeconds ?? Number.MAX_VALUE))) && attempt.subtitles.subtitleSwitchOut)
                ) {
                    return { status: "rejected", error: "seek_unavailable" };
                }
                const previousSeek = this.transport.seeking;
                this.applySeek(attempt, position);
                const seekPromise = this.transport.seeking;
                if (seekPromise !== undefined && seekPromise !== previousSeek) {
                    await seekPromise;
                    return attempt.live && this.attempt === attempt && attempt.session?.id === command.sessionId && this.seekOutcomes.get(seekPromise) === true
                        ? { status: "completed" }
                        : { status: "rejected", error: "seek_failed" };
                }
                if (attempt.seekReanchoring) {
                    const moved = await new Promise<boolean>((resolve) => {
                        this.settleRemoteReanchor(false);
                        this.remoteReanchor = { attempt, resolve };
                    });
                    return moved && attempt.live && this.attempt === attempt && attempt.session?.id === command.sessionId
                        ? { status: "completed" }
                        : { status: "rejected", error: "seek_failed" };
                }
                return { status: "rejected", error: "seek_failed" };
            }
            case "display_message": {
                const { title, message } = readNoticePayload(command.payload);
                this.showRemoteNotice({
                    title: title ?? translate("player.notice.serverMessageTitle"),
                    message: message ?? translate("player.notice.serverMessage"),
                    tone: "info",
                }, 8_000);
                return { status: "completed" };
            }
            case "server_restarting": {
                const { title, message } = readNoticePayload(command.payload);
                this.showRemoteNotice({
                    title: title ?? translate("player.notice.serverRestartingTitle"),
                    message: message ?? translate("player.notice.serverRestarting"),
                    tone: "warning",
                }, 10_000);
                return { status: "completed" };
            }
            case "server_shutting_down": {
                const { title, message } = readNoticePayload(command.payload);
                this.showRemoteNotice({
                    title: title ?? translate("player.notice.serverShuttingDownTitle"),
                    message: message ?? translate("player.notice.serverShuttingDown"),
                    tone: "warning",
                }, 10_000);
                return { status: "completed" };
            }
            case "stop":
            case "terminate": {
                const byAdmin = command.issuedByKind === "admin";
                const { message } = readNoticePayload(command.payload);
                const reasonText = message ?? command.reason;
                const isTerminate = command.name === "terminate";
                return {
                    status: "completed",
                    afterResult: () => this.finishRemoteStop(attempt, isTerminate, byAdmin, reasonText),
                };
            }
            default:
                return { status: "rejected", error: "unsupported_command" };
        }
    }

    private finishRemoteStop(attempt: Attempt, isTerminate: boolean, byAdmin: boolean, reasonText: string | undefined): void {
        if (!attempt.live || this.attempt !== attempt) return;
        if (byAdmin || reasonText !== undefined) {
            const message = reasonText ?? translate(isTerminate ? "player.notice.adminEnded" : "player.notice.adminStopped");
            this.fail(attempt, {
                kind: "terminal",
                reason: isTerminate ? "session_terminated" : byAdmin ? "stopped_by_admin" : "stopped_by_server",
                message,
                retryable: false,
            }, !isTerminate);
            return;
        }
        this.cancelOwnedSleepTimer();
        this.endedByServer(attempt, isTerminate ? "abandon" : "stop");
    }

    private endedByServer(attempt: Attempt, how: "stop" | "abandon", notice?: PlaybackError): void {
        const inRoom = this.party.synced(attempt);
        this.party.reset();
        this.leave(attempt, how);
        if (this.attempt !== attempt) return;
        if (notice === undefined) this.attempt = undefined;
        else this.shownError = notice;
        if (inRoom) {
            this.watchPartyAdapter.update(EMPTY_WATCH_PARTY_SNAPSHOT);
            this.watchPartyAdapter.playerDidExit();
        }
        if (notice !== undefined) {
            this.show({ phase: "error", title: attempt.request.title, error: notice, retryable: false });
            return;
        }
        this.show({ phase: "closed" });
        this.deps.exits.onEnd("ended_by_server");
    }

    /** The room took its playback away: the player closes without an exit. */
    private closeForRoom(): void {
        this.cancelOwnedSleepTimer();
        this.shownError = undefined;
        const attempt = this.attempt;
        if (attempt === undefined || attempt.request.watchParty !== true) return;
        this.upNext.cancel();
        this.leave(attempt, "stop");
        this.attempt = undefined;
        this.show({ phase: "closed" });
    }

    private handleRemoteSessionEnded(reason: SessionEndReason, error?: ApiError): void {
        const attempt = this.active();
        if (attempt === undefined) return;
        if (reason === "paused_timeout") {
            if (error !== undefined) noteApiError(attempt.trace, error);
            this.fail(attempt, {
                kind: "terminal",
                reason: "playback_session_paused_timeout",
                message: translate("error.playback_session_paused_timeout"),
                retryable: false,
            }, false);
            return;
        }
        if (this.deps.channel) return this.endedByServer(attempt, "abandon");
        this.cancelOwnedSleepTimer();
        this.endedByServer(attempt, "abandon", {
            kind: "terminal",
            reason: "playback_session_ended",
            heading: translate(reason === "admin" ? "player.notice.adminStoppedTitle" : "player.notice.endedTitle"),
            message: translate(reason === "admin" ? "player.notice.adminEnded"
                : reason === "no_progress" ? "web.player.session.endedNoProgress" : "error.playback_session_ended"),
            retryable: false,
        });
    }

    /** RFC 4122 version 4 UUID: a valid playback_attempt_id, replan_request_id, plan_attempt_id and stop_id. */
    private newId(): string {
        const bytes = new Uint8Array(16);
        this.deps.randomBytes(bytes);
        bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
        bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
        let hex = "";
        bytes.forEach((byte) => {
            hex += (byte + 0x100).toString(16).slice(1);
        });
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
}

function samplePaused(attempt: Attempt): boolean {
    return attempt.presented ? attempt.paused : true;
}

function lostPlaybackAuthority(error: PlaybackError): boolean {
    return error.kind === "installation_changed" || error.kind === "revoked" || error.kind === "unavailable";
}

function retryableStart(error: PlaybackError): boolean {
    return error.kind === "network" || error.kind === "server" || error.kind === "settings" || (error.kind === "terminal" && error.retryable);
}

/** Retry sends the whole start again. A session lost before its first picture has nothing else to return to. */
function replaysStart(error: PlaybackError, attempt: Attempt | undefined): boolean {
    return error.kind === "playback_failed" || (error.kind === "session_expired" && attempt?.presented === false);
}

/** The failed start again. A plan that already chose a position keeps that position. */
function sameStart(attempt: Attempt): PlayRequest {
    const request = attempt.request;
    if (attempt.plan === undefined || request.startSeconds === attempt.sourceSeconds) return request;
    return { ...request, startSeconds: attempt.sourceSeconds };
}

export interface PlaybackStatusState {
    readonly error?: boolean;
    readonly ended?: boolean;
    readonly reconnecting?: boolean;
    readonly loading?: boolean;
    readonly seeking?: boolean;
    readonly paused?: boolean;
    readonly stalled?: boolean;
    readonly rebuffering?: boolean;
}

/** Apple's PlaybackPhase precedence for Stats' Playback status row. */
export function playbackStatus(state: PlaybackStatusState): PlaybackStatus {
    if (state.error) return "Error";
    if (state.ended) return "Ended";
    if (state.reconnecting) return "Reconnecting";
    if (state.loading) return "Loading";
    if (state.seeking) return "Seeking";
    if (state.paused) return "Paused";
    if (state.stalled) return "Stalled";
    if (state.rebuffering) return "Rebuffering";
    return "Playing";
}

function currentBandwidthBps(avplay: AVPlay): number | undefined {
    if (avplay.getStreamingProperty === undefined) return undefined;
    try {
        const raw = avplay.getStreamingProperty("CURRENT_BANDWIDTH").trim();
        if (raw === "") return undefined;
        const bps = Number(raw);
        return Number.isFinite(bps) && bps > 0 ? bps : undefined;
    } catch {
        return undefined;
    }
}

/** The selected tracks, speed, phase, AVPlay bandwidth and media host the Stats and Info rows need beside the plan. */
function liveStats(attempt: Attempt, plan: PlaybackPlan, baseUrl: string, status: PlaybackStatus, networkThroughputBps: number | undefined): LiveStats {
    let host: string | undefined;
    try { host = new URL(plan.streamUrl, baseUrl).hostname || undefined; } catch { host = undefined; }
    return {
        audio: selectedAudio(attempt, plan),
        subtitle: attempt.subtitles.liveStatsSubtitle(plan),
        speed: attempt.hud.speed,
        status,
        host,
        networkThroughputBps,
    };
}

function trackView(attempt: Attempt, plan: PlaybackPlan): TrackView {
    const tracks = attempt.tracks;
    const notices: string[] = [];
    for (const warning of plan.warnings) {
        const notice = WARNING_NOTICES[warning.code];
        if (notice !== undefined && notices.indexOf(notice) === -1) {
            notices.push(notice);
        }
    }
    const sub = attempt.subtitles.trackViewSlice(plan);
    notices.push(...sub.notices);
    return {
        ...sub,
        quality: {
            choices: qualityChoices(plan),
            selectedId: attempt.qualityPreference === "auto" ? "auto" : attempt.serverFeatures.includes("plan_active_quality_v1")
                ? qualityChoices(plan).find((quality) => quality.id === plan.activeQuality && quality.id !== "auto")?.id
                : attempt.qualityPicked ? plan.availableQualities.find((quality) => quality.label === attempt.qualityPreference)?.label : undefined,
        },
        audio: tracks === undefined || tracks.state !== "ready" ? { state: tracks?.state ?? "loading" } : { state: "ready", choices: audioChoices(attempt, plan) },
        selectedAudioId: plan.selectedTracks.audio?.id,
        change: attempt.change.state !== "idle" ? attempt.change : sub.change,
        notices,
    };
}

function qualityChoices(plan: PlaybackPlan): TrackChoice[] {
    const offered = plan.availableQualities.filter((quality) => quality.label !== "original" && quality.label !== "auto");
    return offered.length === 0 ? [] : [{ id: "auto", label: translate("options.auto") }, ...offered.map((quality) => ({ id: quality.label, label: qualityMenuLabel(quality) }))];
}

/** The effective edition's audio tracks; empty until the versions read answers. */
function audioChoices(attempt: Attempt, plan: PlaybackPlan): TrackChoice[] {
    const tracks = attempt.tracks;
    const fileId = plan.effectiveMediaFileId;
    const version = tracks?.state === "ready" ? tracks.versions.find((candidate) => candidate.fileId === fileId) : undefined;
    return (version?.audio ?? []).map((track, ordinal) => ({ id: `file:${fileId}:audio:${ordinal}`, ...audioRow(track, ordinal) }));
}

function servesHls(plan: PlaybackPlan): boolean {
    return plan.delivery === "server_remux_hls" || plan.delivery === "server_transcode_hls";
}

/**
 * A direct-play plan opened at source `seconds` instead of where it was asked, when its timeline can start there; the player
 * position is the source position less the timeline offset (#792). Undefined when it cannot.
 */
function startAt(plan: PlaybackPlan, seconds: number): PlaybackPlan | undefined {
    const timeline = plan.timeline;
    const duration = plan.durationSeconds;
    if (plan.delivery !== "original_http" || seconds < 0 || (duration !== undefined && seconds > duration) || !seekableAt(plan, seconds)) return undefined;
    const playerStartSeconds = Math.max(0, seconds - timeline.timelineOffsetSeconds);
    if (seconds === timeline.sourceStartSeconds && playerStartSeconds === timeline.playerStartSeconds) return plan;
    return { ...plan, timeline: { ...timeline, sourceStartSeconds: seconds, playerStartSeconds } };
}

/** The server answered and refused the replan, so it holds the plan it had. A missing or unusable answer proves nothing. */
function rejectedReplan(error: unknown): boolean {
    return error instanceof ApiError && !unanswered(error) && error.failure.kind !== "invalid_response";
}

/** The session itself is gone or the request was abandoned: not a track change the viewer can retry. */
function sessionGone(error: unknown): boolean {
    return error instanceof ApiError && (error.aborted || error.status === 404 || error.status === 410 || error.problemId === "installation_changed");
}

function traceDecision(trace: AttemptTrace, decision: PlaybackDecision): PlaybackError {
    nextChain(trace);
    if (decision.outcome !== "playable") trace.decision = decision.outcome;
    return decisionFailure(decision);
}

function decisionFailure(decision: PlaybackDecision): PlaybackError {
    return decision.outcome === "adaptation_unavailable" ? { kind: "terminal", ...decision.terminal } : { kind: "server" };
}

function startFailure(error: unknown): PlaybackError {
    if (error instanceof ApiError) {
        const failure = error.failure;
        // PlayerViewModel's startSessionTimeout reads player.error.serverNoResponse.
        if (failure.kind === "timeout") return { kind: "network", noResponse: true };
        if (failure.kind === "network") {
            return { kind: "network" };
        }
        if (error.problemId === "installation_changed") {
            return { kind: "installation_changed" };
        }
        // A start failure keeps its status, problem type and field code for the error page; never the server's free text.
        if (failure.kind === "http") return { kind: "server", reason: { status: failure.status } };
        if (failure.kind === "problem") {
            const { status, id, errors } = failure.problem;
            if (status === 410 && id === "client_upgrade_required") return { kind: "server", reason: { update: true } };
            const fieldCode = errors[0]?.code;
            return { kind: "server", reason: fieldCode === undefined ? { status, problemId: id } : { status, problemId: id, fieldCode } };
        }
    }
    return { kind: "server" };
}
