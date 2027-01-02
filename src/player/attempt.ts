// One play() of the video player: everything that lives and dies with it.
import type { operations } from "../api/operations.ts";
import type { ApiError } from "../api/errors.ts";
import type { SkipMarker, TimelineMarker } from "../contracts/v2/markers.ts";
import type { FileVersionTracks, PlaybackDecision, PlaybackPlan, StartPlaybackBody } from "../contracts/v2/playback.ts";
import type { MessageKey } from "../i18n/translate.ts";
import type { BufferingBridge } from "./bufferingBridge.ts";
import type { BufferingQualityMode, ReplanRequest } from "./bufferingQuality.ts";
import type { HdrPanel, PanelResolution } from "./capabilities.ts";
import type { PlayRequest } from "./controller.ts";
import type { EpisodeTrackPick } from "./episodeTracks.ts";
import type { HUDState } from "./hudState.ts";
import type { PlaybackRecovery } from "./playbackRecovery.ts";
import type { RemoteAim, RemoteHold } from "./remoteTiming.ts";
import type { AttemptTrace } from "./playbackTrace.ts";
import type { SeekThumbnails } from "./seekThumbnails.ts";
import type { SubtitleSession } from "./subtitleSession.ts";
import type { TrackChange } from "./subtitleTypes.ts";

export type TrackInfo = { readonly state: "loading" | "failed" } | { readonly state: "ready"; readonly versions: readonly FileVersionTracks[] };

export class PlaybackSession {
    readonly id: string;
    readonly playbackAttemptId: string;
    sequence = 0;
    progress: Promise<void> | undefined;
    progressRefusal: ApiError | undefined;
    stopSpec: ReturnType<typeof operations.stopPlayback> | undefined;
    stopRetryAt = 0;
    stopped = false;
    canAdvance = false;

    constructor(id: string, playbackAttemptId: string) {
        this.id = id;
        this.playbackAttemptId = playbackAttemptId;
    }
}

/** One play(): its session, plan, transport state and what the viewer asked for. */
export interface Attempt {
    readonly hud: HUDState;
    /** Lower quality when buffering: the decision controller, its pill and notice. */
    readonly bufferingQuality: BufferingBridge;
    /** `playback.buffering_quality_mode`; Apple's default until the profile's value is read. */
    bufferingMode: BufferingQualityMode;
    /** The server advertises `buffering_quality_v1`: the capability response at start, then each decision. */
    bufferingAdvertised: boolean;
    /** Restore quality pressed while a replan or reload is in flight; it goes out once the player can send it. */
    bufferingRestore: ReplanRequest | undefined;
    /** The screen is drawing a skip pill. */
    skipPillShown: boolean;
    autoNextSupported: boolean;
    /** Undefined is Off, or an extra: the end closes the player. Zero still offers Up Next at the end. */
    promptSeconds: number | undefined;
    promptDismissed: boolean;
    promptPending: boolean;
    promptLookedUp: boolean;
    prompt: { next: PlayRequest | undefined; deck: readonly PlayRequest[]; loading?: boolean; failed?: boolean } | undefined;
    /** AVPlay refused the picture rectangle, usually during an outstanding seek. */
    rectPending: boolean;
    /** Last rectangle handed to AVPlay so periodic prompt ticks only resize on real changes. */
    appliedRect: readonly [number, number, number, number] | undefined;
    /** Discovery shared by the episodes icon and the pre-end prompt. A seek does not cancel it. */
    offer: {
        started: boolean;
        manual: boolean;
        /** Skip Credits reached EOF: Up Next stays open over playing credits with a fixed 10 s countdown (#795). */
        credits: boolean;
        creditsCountdown: number | undefined;
        creditsDeadline: number | undefined;
        cancelCreditsTimer: (() => void) | undefined;
        rowRequested?: boolean;
        later?: AsyncGenerator<PlayRequest, void>;
        following?: PlayRequest[];
        returnTitle?: PlayRequest;
        cancelReturn?: () => void;
        episodeLoading: boolean;
        deckLoading: boolean;
        episodeSettled: boolean;
        episodeFailed: boolean;
        episode: PlayRequest | undefined;
        deckSettled: boolean;
        deckFailed: boolean;
        episodeWindowRetried: boolean;
        deckWindowRetried: boolean;
        /** On Deck has been read again after a failure (Up Next opened, or the prompt window). */
        deckRetried: boolean;
        /** Opening Up Next retries each failed part once, as the prompt window does. */
        episodeManualRetried: boolean;
        deckManualRetried: boolean;
        deck: PlayRequest[];
        /** Successor whose catalog presentation was requested. Ticks must not read it again. */
        presentationFor: string | undefined;
        /** A Pick Another on the pre-end card that is out; it settles once its answer is applied or dropped. */
        pickingAnother: { readonly settled: Promise<void>; readonly abort: AbortController } | undefined;
        pickAnotherError: MessageKey | undefined;
        /** The sleep timer ran out over this card: nothing counts down or plays on its own, and Play Now still works. */
        sleepHeld?: true;
    };
    transportCommandCount: number;
    /** AVPlay stands on a frame until the group's leader gets there. Nobody paused it, so `paused` stays false. */
    hold?: { readonly limit: RemoteHold; cancel: () => void; cancelStart?: () => void } | undefined;
    /** Since when AVPlay's clock has stood still, which a start from there needs. */
    still?: { readonly seconds: number; readonly since: number } | undefined;
    /** Where a start that joins others aimed, and the film's bitrate it reckoned with. */
    remoteAim?: { readonly aim: RemoteAim; readonly bitrateKbps: number | undefined };
    autoNext: boolean;
    /** Auto-play toggles advance this so an older settings read cannot overwrite them. */
    settingsEpoch: number;
    introMode: "never" | "ask" | "always";
    skipRecap: boolean;
    skipCredits: boolean;
    skippedMarkers: Set<SkipMarker>;
    /** A replan can return to the same file with freshly decoded marker objects. */
    readonly skippedRecaps: Set<string>;
    /** The recap skip currently waiting for AVPlay, so a refused seek can be retried. */
    pendingRecapSkip: string | undefined;
    groupSkip: { id: string; marker: SkipMarker; recapKey: string | undefined } | undefined;
    refusedGroupSkip: SkipMarker | undefined;
    /** Where Watch Intro returns to. The player screen's skip timer decides how long it is offered, as Apple's IntroSkipPrompt does. */
    undoSkip: number | undefined;
    pendingSkipUndo: number | undefined;
    readonly subtitles: SubtitleSession;
    readonly request: PlayRequest;
    /** Difference between the playing file's live point and the scheduled file's clock. */
    channelTime?: { readonly fileId: string; readonly offset: number };
    /** The session's authority signal when the attempt began. */
    readonly signal: AbortSignal;
    /** Leaving cancels waits and retries. A sent START must still return its allocation for cleanup. */
    readonly channelLoad?: { readonly waiting: AbortController; start?: { decision: Promise<PlaybackDecision>; id: string } };
    live: boolean;
    installationId: string | undefined;
    profileId: string | undefined;
    session: PlaybackSession | undefined;
    /** Settles once this attempt's START has answered and its outcome is handled. */
    startup?: Promise<void>;
    /** The stop sent when this attempt closed. It rejects while the server may still hold the stream. */
    release?: Promise<unknown>;
    /** Settles once a recovery's START has answered and its outcome is handled. */
    replacing?: Promise<void>;
    plan: PlaybackPlan | undefined;
    planAttemptId: string;
    /** The scrub preview's identity: it changes only when the transport is replaced, so a kept stream keeps an active scrub (#745). */
    previewKey: string;
    /** A seek outside the window made while a subtitle switch is out: its reanchor waits for the switch's answer (#745). */
    queuedReanchorSeconds: number | undefined;
    /** A station keeps moving while a track switch owns AVPlay. Resolve "live" only once the switch settles. */
    pendingChannelAction: "pause" | "live" | { readonly seconds: number; readonly paused?: boolean | undefined } | undefined;
    readonly attemptedKeys: string[];
    recoveries: number;
    sourceSeconds: number;
    paused: boolean;
    qualityPreference: string;
    bandwidthCapKbps: number | undefined;
    autoBandwidthCapKbps: number | undefined;
    qualityPicked: boolean;
    seekIntervals: { readonly backward: number; readonly forward: number };
    /** Apple's default is on. A failed read of an offered HDR key forces it off. */
    hdrEnabled: boolean;
    hdrPanel: HdrPanel;
    /** Probed once per attempt, so start, every replan and a replacement start claim the same size. */
    panelResolution: PanelResolution;
    /** Most recent native AVPlay error code or exception name recorded during this attempt. */
    lastAvplayError: string | undefined;
    lastSeekOutcome: "not_started" | "pending" | "moved" | "failed" | undefined;
    /** What this attempt reached and where it first failed, for incident reports; never carried into a later attempt. */
    trace: AttemptTrace;
    serverFeatures: readonly string[];
    trickplayEnabled: boolean;
    thumbnails: SeekThumbnails | undefined;
    markers: { readonly fileId: string; segments: readonly TimelineMarker[] } | undefined;
    /** The current transport is playing or paused. */
    started: boolean;
    /** The sleep timer expired, or Watch Companion opened, while a busy switch blocked `applyPaused(true)`; apply once the switch settles or adopts. */
    sleepPauseAfterChange: boolean;
    /** A transport of this attempt has shown a frame. Stays true across reconnects. */
    presented: boolean;
    hidden: boolean;
    /** suspend() succeeded from PLAYING or PAUSED, so restoreAsync is valid. */
    suspended: boolean;
    /** suspend() succeeded from READY, where restoreAsync is not valid. */
    suspendedReady: boolean;
    deferredOpen: boolean;
    restoring: boolean;
    /** The restoreAsync that has not answered; revalidation already cleared `restoring`. Only its own answer or the close of its transport clears it. */
    restoreOpen: object | undefined;
    /** The next open is a reconnect handoff and should say so. */
    resuming: boolean;
    recovery: PlaybackRecovery | undefined;
    recoveryPending: boolean;
    recoverySpec: ReturnType<typeof operations.replanPlayback> | undefined;
    recoveryRetryAt: number;
    cancelRecovery: (() => void) | undefined;
    /** A retry of this START replays the same session, even if the previous stream resumed before the answer. */
    replacementStart: { readonly body: StartPlaybackBody; session: PlaybackSession | undefined } | undefined;
    retirePredecessor: boolean;
    resumeGeneration: number;
    progressDue: number | undefined;
    buffering: boolean;
    /** A seek or replan (including a track change) is in flight. */
    busy: boolean;
    /** The item's versions, read once per attempt for the audio menu. */
    tracks: TrackInfo | undefined;
    trackRead: number;
    pendingTrackSave?: EpisodeTrackPick;
    change: TrackChange;
    /** A failed route reported while a track change was pending; recovered once it settles. */
    changeFailure: string | undefined;
    endedDuringChange: boolean;
    stoppedEarlyAt: number | undefined;
    seekFailure: string | undefined;
    seekReanchoring: boolean;
    /** Pause or resume asked for while a local seek is settling. Applied when that seek ends. */
    pauseAfterSeek: boolean | undefined;
    queuedSeekSeconds: number | undefined;
    /** The target of the local seek in flight; read only while `transport.seeking` is set. */
    seekTarget: number | undefined;
    /** The skips behind `queuedSeekSeconds`, in press order, when only skips queued it: a failed seek replays them from the real position. */
    queuedSkips: number[] | undefined;
    cancelTimer: (() => void) | undefined;
}

/** A track change or subtitle report holds `busy` while its replan is out; a Direct Play embedded switch never does, so a seek may hold it instead. */
export function changeHoldsBusy(attempt: Attempt): boolean {
    return attempt.change.state === "changing" || attempt.subtitles.holdsTransportBusy;
}

/** Auger is back on screen, but AVPlay has not answered the restore, so it takes no other call yet. */
export function restorePending(attempt: Attempt): boolean {
    return attempt.restoring || attempt.restoreOpen !== undefined;
}
