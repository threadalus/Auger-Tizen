// Puts a video on screen: builds the controller and its screen, and records what happens for diagnostics.
import type { Clock } from "../api/clock.ts";
import type { DiagnosticsCollector, DiagnosticsIncidentRecord } from "../diagnostics.ts";
import { systemClock } from "../api/clock.ts";
import type { ConnectedServer } from "../session/core.ts";
import type { PublicStorage, RandomBytes } from "../session/deviceIdentity.ts";
import { type EpisodeSpoilerSettings } from "../ui/episodeSpoilers.ts";
import type { WatchPartyHub } from "../ui/watchPartyHub.ts";
import { browserSocket, type RoomSocketFactory } from "../ui/watchPartySocket.ts";
import type { AVPlay } from "./avplay.ts";
import { type PlaybackDeps, type PlaybackError, type PlaybackExits, PlaybackController, type PlayRequest } from "./controller.ts";
import type { PlayerSettingsFlusher } from "./playerSettingsFlusher.ts";
import type { StartupSettingsCache } from "./startupSettings.ts";
import { mountPlayerScreen, type PlayerScreen } from "./playerScreen.ts";

export interface PlayerPlatform {
    /** `findAVPlay()` on a TV. */
    readonly avplay: AVPlay;
    readonly randomBytes: RandomBytes;
    /** `webapis.productinfo.getRealModel()`. */
    readonly model: string;
    readonly appVersion: string;
    /** Such as "Tizen 9.0". */
    readonly tizenVersion?: string | undefined;
    readonly clock?: Clock;
    readonly controlSocket?: RoomSocketFactory;
    /** Leave Samsung's broadcast keys alone outside the channel player. */
    readonly registerChannelKeys?: () => () => void;
}

/**
 * Plays one file for the signed-in server's active profile. Each exit removes the player before
 * the parent's callback runs; `destroy` stops playback without one.
 */
export function startPlayback(
    root: HTMLElement,
    server: ConnectedServer,
    request: PlayRequest,
    exits: PlaybackExits,
    platform: PlayerPlatform,
    spoilers?: () => EpisodeSpoilerSettings,
    storage?: PublicStorage,
    resolutionCap?: PlaybackDeps["resolutionCap"],
    diagnostics?: DiagnosticsCollector,
    onIncident?: (record: DiagnosticsIncidentRecord) => void,
    settingsFlusher?: PlayerSettingsFlusher,
    stillWatchingThreshold?: () => number,
    watchParty?: { readonly hub: WatchPartyHub },
    startupSettings?: StartupSettingsCache,
    titleArt?: () => boolean,
): PlayerScreen {
    const clock = platform.clock ?? systemClock;
    let screen: PlayerScreen | undefined;
    let stopDiagnostics: (() => void) | undefined;
    let unbindWatchParty: (() => void) | undefined;
    let finished = false;
    const finish = (): void => {
        if (finished) return;
        finished = true;
        unbindWatchParty?.();
        unbindWatchParty = undefined;
        stopDiagnostics?.();
        stopDiagnostics = undefined;
        screen?.destroy();
        controller.destroy();
    };
    // Record only structured codes or validated HTTP status; never forward free-form server text that could contain account names or media titles.
    const playbackErrorText = (error: PlaybackError): string => {
        if (error.kind === "terminal") return /^[a-z0-9_.-]{1,48}$/i.test(error.reason) ? error.reason : "terminal_error";
        if (error.kind !== "server" || error.reason === undefined) return "";
        const reason = error.reason;
        if ("update" in reason) return "app_update_required";
        return Number.isInteger(reason.status) && reason.status >= 100 && reason.status <= 599 ? `HTTP ${reason.status}` : "server_error";
    };
    // The scope ties this attempt's evidence to the profile session it started in; a cleared session ignores it.
    let scope = diagnostics?.beginPlaybackSession();
    let lastErrorKey: string | undefined;
    // Recorded once when the error first shows; the viewer's later dismissal reports the same failure.
    const observeError = (error: PlaybackError): void => {
        if (diagnostics === undefined || scope === undefined || !diagnostics.isCurrentPlaybackSession(scope)) return;
        const details = controller.diagnosticsDetails();
        const trace = controller.incidentTrace();
        const detail = playbackErrorText(error);
        const key = `${trace?.seq ?? 0}:${trace?.chain ?? 0}:${error.kind}:${detail}:${details?.avplayError ?? ""}`;
        if (key === lastErrorKey) return;
        lastErrorKey = key;
        const media = controller.mediaEvidence();
        if (media !== undefined) diagnostics.recordMediaEvidence(scope, media);
        diagnostics.recordPlaybackError(error.kind, detail, details);
        const record = trace === undefined ? undefined : diagnostics.recordPlaybackIncident(scope, trace, error);
        if (record !== undefined) onIncident?.(record);
    };
    const controller = new PlaybackController({
        session: server.session,
        avplay: platform.avplay,
        clock,
        randomBytes: platform.randomBytes,
        device: { model: platform.model, appVersion: platform.appVersion },
        exits: {
            onBack: () => {
                if (finished) return;
                finish();
                exits.onBack();
            },
            onEnd: (reason) => {
                if (finished) return;
                finish();
                exits.onEnd(reason);
            },
            onError: (error) => {
                if (finished) return;
                observeError(error);
                finish();
                exits.onError(error);
            },
            onMovieSession: () => exits.onMovieSession?.(),
            onStopAccepted: contentId => exits.onStopAccepted?.(contentId),
        },
        ...(spoilers === undefined ? {} : { spoilers }),
        ...(storage === undefined ? {} : { publicStorage: storage }),
        ...(resolutionCap === undefined ? {} : { resolutionCap }),
        ...(settingsFlusher === undefined ? {} : { settingsFlusher }),
        ...(startupSettings === undefined ? {} : { startupSettings }),
        ...(stillWatchingThreshold === undefined ? {} : { stillWatchingThreshold }),
        controlSocket: platform.controlSocket ?? browserSocket,
    });
    if (diagnostics !== undefined && scope !== undefined) {
        let lastAvplayKey: string | undefined;
        let recoveredKey: string | undefined;
        let wasBuffering = false;
        let bufferingRevision: number | undefined;
        let previousAttempt: number | undefined;
        let lastMediaFailure: number | undefined;
        stopDiagnostics = controller.subscribe(view => {
            if (scope === undefined || !diagnostics.isCurrentPlaybackSession(scope)) return;
            const trace = controller.incidentTrace();
            const sequence = trace?.seq;
            if (sequence !== undefined && previousAttempt !== undefined && previousAttempt !== sequence) {
                scope = diagnostics.beginPlaybackSession();
                lastAvplayKey = undefined;
                recoveredKey = undefined;
                wasBuffering = false;
                bufferingRevision = undefined;
                lastMediaFailure = undefined;
            }
            if (sequence !== undefined) previousAttempt = sequence;
            // Stalls and step-downs stay available for a manual Buffering / Quality report after the player closes.
            const quality = controller.bufferingTrace();
            if (quality !== undefined && quality.revision !== bufferingRevision) {
                bufferingRevision = quality.revision;
                diagnostics.recordBufferingContext(scope, quality);
            }
            // Evidence first, so an incident captured below freezes the record as it stood at the failure.
            const media = controller.mediaEvidence();
            if (media !== undefined) diagnostics.recordMediaEvidence(scope, media);
            const mediaFailure = controller.mediaFailure();
            if (mediaFailure !== undefined && mediaFailure.failure.n !== lastMediaFailure) {
                lastMediaFailure = mediaFailure.failure.n;
                const record = diagnostics.recordMediaIncident(scope, mediaFailure.trace, mediaFailure.failure);
                // Only a definite failure qualifies; the collector refuses the rest and anything while reporting is off.
                if (record !== undefined) onIncident?.(record);
            }
            const details = controller.diagnosticsDetails();
            if (details?.avplayError !== undefined) {
                const avKey = `${details.avplayError}:${details.routeFallbacks ?? 0}`;
                if (avKey !== lastAvplayKey) {
                    lastAvplayKey = avKey;
                    diagnostics.recordAvplayEvent(details.avplayError, details.routeFallbacks);
                }
            }
            if ((view.phase === "playing" || view.phase === "paused") && view.hud !== undefined) {
                diagnostics.recordPlaybackStats(view.hud.stats, details);
                // A recovered failure stays available for a manual report; it never files automatically.
                // The controller freezes a recovered chain, so each chain is captured once.
                const key = trace?.recovered === true ? `${trace.seq}:${trace.chain}` : undefined;
                if (trace !== undefined && key !== undefined && key !== recoveredKey) {
                    recoveredKey = key;
                    diagnostics.recordPlaybackIncident(scope, trace);
                }
                if (view.phase === "playing" && view.buffering && !wasBuffering) {
                    diagnostics.recordRebuffer();
                }
                wasBuffering = view.buffering;
            } else if (view.phase === "error") {
                wasBuffering = false;
                observeError(view.error);
            }
        });
    }
    const screenWatchParty = watchParty === undefined
        ? undefined
        : {
            hub: watchParty.hub,
            isEnded: () => controller.watchPartyAdapter.snapshot.isEnded,
            ...(spoilers === undefined ? {} : { spoilers }),
        };
    screen = mountPlayerScreen(root, controller, clock, server.server.http.base.baseUrl, screenWatchParty, undefined, server.session, titleArt);
    controller.play(request);
    if (watchParty !== undefined && request.watchPartyContext !== undefined) {
        unbindWatchParty = watchParty.hub.bindPlayback(controller.watchPartyAdapter);
    }
    return {
        destroy: finish,
        remote: controller,
        get showingSessionEnd() { return controller.showingSessionEnd; },
    };
}
