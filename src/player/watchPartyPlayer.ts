// A Watch Party's hold on the video player: the room's commands and drift corrections, the viewer's transport sent to the room,
// and what the room is told about playback. The player itself only asks whether the room controls an attempt.
import type { Clock } from "../api/clock.ts";
import type { SubtitleIntent } from "../contracts/v2/preplaySubtitles.ts";
import { translate } from "../i18n/translate.ts";
import { type Attempt, changeHoldsBusy, restorePending } from "./attempt.ts";
import type { AVPlay } from "./avplay.ts";
import type { AVPlayTransport } from "./avplayTransport.ts";
import type { PlaybackView, PlayRequest } from "./controller.ts";
import { seekableAt } from "./streamUrl.ts";
import { WatchPartyPlaybackAdapter, type WatchPartyPlaybackHost } from "./watchPartyAdapter.ts";
import { WatchPartyHeldSeek, WatchPartyInPlaceCatchup, WatchPartyReloadBudget } from "./watchPartyCatchup.ts";
import {
    CORRECTS_BY_RATE, EMPTY_WATCH_PARTY_SNAPSHOT, HELD_SEEK_TIMEOUT_MS, IN_PLACE_SEEK_SECONDS, isBeforeNaturalEnd, ROOM_SEEK_POLL_MS,
    ROOM_SEEK_SETTLE_TIMEOUT_MS, samePlaybackContext, seeksForDrift, targetBuffered, type WatchPartyPlaybackAction,
    type WatchPartyPlaybackContext, WatchPartyPlaybackError, type WatchPartyPlaybackSnapshot, type WatchPartySeekOrigin,
} from "./watchPartySync.ts";

/** What a room may ask of the video player. */
export interface PartyPlayer {
    attempt(): Attempt | undefined;
    /** An error page is showing. */
    failed(): boolean;
    draw(attempt: Attempt): void;
    seek(seconds: number, paused: boolean): void;
    start(request: PlayRequest): void;
    /** The room took its playback away: the player closes without an exit. */
    close(): void;
}

export class WatchPartyPlayer implements WatchPartyPlaybackHost {
    readonly adapter: WatchPartyPlaybackAdapter = new WatchPartyPlaybackAdapter(this);
    private readonly player: PartyPlayer;
    private readonly avplay: AVPlay;
    private readonly clock: Clock;
    private readonly transport: AVPlayTransport;
    /** The room has handed over something to play. */
    private joined = false;
    private readonly catchup = new WatchPartyInPlaceCatchup();
    private readonly reloads = new WatchPartyReloadBudget();
    private held: WatchPartyHeldSeek | undefined;
    private cancelHeldSeekTimer: (() => void) | undefined;
    private inPlaceSeeking = false;
    private ended = false;
    private readonly settleCancels = new Set<() => void>();

    constructor(player: PartyPlayer, avplay: AVPlay, clock: Clock, transport: AVPlayTransport) {
        this.player = player;
        this.avplay = avplay;
        this.clock = clock;
        this.transport = transport;
    }

    /** The room, not the viewer's remote, decides this attempt's transport. */
    synced(attempt: Attempt | undefined): boolean {
        return attempt !== undefined && this.controls(attempt.request);
    }

    private cancelSettles(): void {
        const cancels = Array.from(this.settleCancels);
        this.settleCancels.clear();
        for (const cancel of cancels) cancel();
    }

    /** Playback is ending: the room's state goes with it. */
    reset(): void {
        this.joined = false;
        this.catchup.reset();
        this.reloads.reset();
        this.clearTransport();
    }

    private clearTransport(): void {
        this.attemptEnds();
        this.held = undefined;
        this.inPlaceSeeking = false;
        this.ended = false;
    }

    /** An attempt begins; one outside the room ends the room's playback. True when the room controls it. */
    attemptStarts(request: PlayRequest): boolean {
        const synced = this.controls(request);
        if (!synced && this.joined) this.adapter.stop();
        this.clearTransport();
        return synced;
    }

    attemptEnds(): void {
        this.clearHeldTimer();
        this.cancelSettles();
    }

    private controls(request: PlayRequest): boolean {
        return request.watchPartyContext !== undefined || (request.watchParty === true && this.joined);
    }

    private liveAttempt(): Attempt | undefined {
        const attempt = this.player.attempt();
        return attempt?.live === true ? attempt : undefined;
    }

    // The viewer's transport, sent to the room instead of AVPlay. Each is true when the room controls the attempt, even if it refuses.

    requestPause(attempt: Attempt, paused: boolean): boolean {
        if (!this.synced(attempt)) return false;
        if (this.adapter.context !== undefined) this.adapter.submit({ kind: paused ? "pause" : "play" }, paused);
        return true;
    }

    requestSkip(attempt: Attempt, seconds: number): boolean {
        return this.requestSeek(attempt, this.position(attempt) + seconds);
    }

    requestSeek(attempt: Attempt, seconds: number): boolean {
        if (!this.synced(attempt)) return false;
        if (this.adapter.context === undefined || attempt.plan === undefined || (!attempt.started && !this.ended)) return true;
        const duration = attempt.plan.durationSeconds;
        const clamped = Math.max(0, duration !== undefined && Number.isFinite(duration) ? Math.min(seconds, duration) : seconds);
        if (this.adapter.submit({ kind: "seek", positionSeconds: clamped }, attempt.paused) !== "sent") return true;
        this.held = new WatchPartyHeldSeek(clamped, this.held?.origin ?? attempt.sourceSeconds);
        this.armHeldSeekTimeout(attempt);
        this.player.draw(attempt);
        return true;
    }

    // What the player tells the room.

    publish(attempt: Attempt): void {
        if (this.synced(attempt)) this.adapter.update(this.snapshot());
    }

    ticked(attempt: Attempt): void {
        if (!this.synced(attempt)) return;
        this.updateWatchPartyCatchup(attempt);
        this.publish(attempt);
    }

    /** The stream runs again after the app came back. */
    resumed(attempt: Attempt): void {
        if (!this.synced(attempt)) return;
        this.publish(attempt);
        this.adapter.notifyResyncRequired();
    }

    failed(attempt: Attempt, reason: string, message: string): void {
        if (!this.synced(attempt)) return;
        this.adapter.update(EMPTY_WATCH_PARTY_SNAPSHOT);
        this.adapter.notifyFailure(reason, message);
    }

    // What the screen draws.

    /** A seek the room has not answered shows where it will land. */
    position(attempt: Attempt): number {
        return this.synced(attempt) ? this.held?.target ?? attempt.sourceSeconds : attempt.sourceSeconds;
    }

    view(attempt: Attempt): NonNullable<Extract<PlaybackView, { readonly phase: "playing" | "paused" }>["watchParty"]> | undefined {
        if (!this.synced(attempt)) return undefined;
        const { isBuffering, isSeeking } = this.snapshot();
        return { canPlayPause: this.adapter.canPlayPause, canSeek: this.adapter.canSeek, playbackEnded: this.ended, isBuffering, isSeeking };
    }

    // The room's side (WatchPartyPlaybackHost).

    prepareWatchParty(context: WatchPartyPlaybackContext, adapter: WatchPartyPlaybackAdapter): void {
        if (adapter !== this.adapter) return;
        this.reset();
        this.joined = true;
        const current = this.player.attempt();
        if (
            current !== undefined
            && current.live
            && current.request.watchParty === true
            && samePlaybackContext(current.request.watchPartyContext, context)
        ) {
            current.paused = true;
            this.adapter.update(this.snapshot());
            return;
        }
        this.player.start({
            contentId: context.contentId,
            fileId: context.fileId,
            title: translate("watchParty.title"),
            startSeconds: context.startPosition,
            allowAlternateVersions: false,
            watchParty: true,
            watchPartyContext: context,
        });
        this.adapter.update(this.snapshot());
    }

    stopWatchPartyPlayback(adapter: WatchPartyPlaybackAdapter): void {
        if (adapter !== this.adapter) return;
        this.reset();
        this.player.close();
    }

    canSeekWatchPartyLocally(position: number): boolean {
        const attempt = this.liveAttempt();
        if (attempt === undefined || !attempt.started || attempt.plan === undefined || this.ended) return false;
        return seekableAt(attempt.plan, position);
    }

    watchPartyTargetReachableInPlace(position: number): boolean {
        const attempt = this.liveAttempt();
        if (attempt === undefined || !attempt.started || attempt.plan === undefined || this.ended) return false;
        return targetBuffered(position, this.snapshot().sourceTime, seekableAt(attempt.plan, position), undefined);
    }

    restoreWatchPartyPlaybackIfNeeded(position: number): void {
        const attempt = this.player.attempt();
        if (attempt === undefined || !attempt.live || !this.synced(attempt)) return;
        if (this.snapshot().isReady || !Number.isFinite(position) || position < 0) return;
        this.remount(attempt, position);
    }

    cancelWatchPartyCorrection(): void {
        if (!CORRECTS_BY_RATE) return;
        this.catchup.reset();
    }

    noteWatchPartyRoomSeekArrived(position: number): void {
        if (this.held?.isAnswered(position) === true) {
            this.held.seekArrived = true;
        }
    }

    watchPartyRoomCommandStarts(position: number | undefined): void {
        if (position !== undefined) this.catchup.forgetLanding();
        if (this.held?.isReleased(position) === true) {
            this.releaseWatchPartyHeldSeek();
        }
    }

    releaseWatchPartyHeldSeek(): void {
        if (this.held === undefined) return;
        this.held = undefined;
        this.clearHeldTimer();
        const attempt = this.liveAttempt();
        if (attempt !== undefined && this.synced(attempt)) {
            this.player.draw(attempt);
        }
    }

    async correctWatchPartyPlayback(
        position: number,
        band: number,
        context: WatchPartyPlaybackContext,
    ): Promise<WatchPartyPlaybackSnapshot> {
        const attempt = this.liveAttempt();
        if (!Number.isFinite(position) || position < 0 || attempt === undefined || !this.joined || this.adapter.context !== context) {
            throw new WatchPartyPlaybackError("invalidated");
        }
        const local = this.snapshot().sourceTime;
        if (!seeksForDrift(position - local, band)) {
            if (!CORRECTS_BY_RATE) {
                if (this.inPlaceSeeking) return this.snapshot();
                if (this.held === undefined && Math.abs(position - local) > IN_PLACE_SEEK_SECONDS && !this.watchPartyTargetReachableInPlace(position)) {
                    return this.loadWatchPartyCorrection(position, context);
                }
                this.inPlaceSeeking = true;
                try {
                    return await this.seekWatchPartyInPlace(position - local, context);
                } finally {
                    if (this.adapter.context === context) this.inPlaceSeeking = false;
                }
            }
            this.nudgeWatchPartyPlayback(position - local);
            return this.snapshot();
        }
        if (this.watchPartyTargetReachableInPlace(position)) {
            const led = position + this.catchup.lead;
            const target = this.watchPartyTargetReachableInPlace(led) ? led : position;
            const generation = this.catchup.generation;
            this.inPlaceSeeking = true;
            try {
                return await this.applyWatchPartyTransport({ kind: "seek", positionSeconds: target }, context, "realign");
            } finally {
                if (this.adapter.context === context) {
                    this.inPlaceSeeking = false;
                    this.catchup.seekFinished(this.clock.now(), generation);
                }
            }
        }
        return this.loadWatchPartyCorrection(position, context);
    }

    nudgeWatchPartyPlayback(drift: number): void {
        if (CORRECTS_BY_RATE) return;
        const context = this.adapter.context;
        if (!this.joined || context === undefined || this.inPlaceSeeking) return;
        this.inPlaceSeeking = true;
        void this.seekWatchPartyInPlace(drift, context)
            .catch(() => undefined)
            .finally(() => {
                if (this.adapter.context === context) this.inPlaceSeeking = false;
            });
    }

    async applyWatchPartyTransport(
        action: WatchPartyPlaybackAction,
        context: WatchPartyPlaybackContext,
        origin: WatchPartySeekOrigin,
    ): Promise<WatchPartyPlaybackSnapshot> {
        const attempt = this.player.attempt();
        if (
            attempt === undefined
            || !attempt.live
            || !this.joined
            || this.adapter.context !== context
            || this.snapshot().sessionId === undefined
        ) {
            throw new WatchPartyPlaybackError("invalidated");
        }
        switch (action.kind) {
            case "play":
                if (!attempt.started || attempt.hidden || attempt.restoring || attempt.busy) {
                    throw new WatchPartyPlaybackError("not_ready");
                }
                if (this.ended) break;
                try {
                    if (this.avplay.getState() === "PAUSED") this.avplay.play();
                    attempt.paused = false;
                } catch {
                    throw new WatchPartyPlaybackError("not_ready");
                }
                this.player.draw(attempt);
                break;
            case "pause":
                this.catchup.reset();
                if (attempt.busy || this.transport.seeking !== undefined) {
                    throw new WatchPartyPlaybackError("not_ready");
                }
                try {
                    if (this.avplay.getState() === "PLAYING") this.avplay.pause();
                    attempt.paused = true;
                } catch {
                    throw new WatchPartyPlaybackError("not_ready");
                }
                this.player.draw(attempt);
                break;
            case "seek": {
                if (origin === "room") {
                    this.catchup.reset();
                    this.reloads.abandon(this.clock.now());
                    this.reloads.settle();
                } else if (origin === "realign") {
                    this.reloads.retire(this.clock.now());
                }
                if (!Number.isFinite(action.positionSeconds) || action.positionSeconds < 0) {
                    throw new WatchPartyPlaybackError("not_ready");
                }
                const target = action.positionSeconds;
                if (this.ended) {
                    if (!this.remount(attempt, target)) throw new WatchPartyPlaybackError("not_ready");
                } else {
                    const plan = attempt.plan;
                    if (
                        !attempt.started
                        || plan === undefined
                        || attempt.busy
                        || changeHoldsBusy(attempt)
                        || (!seekableAt(plan, target) && attempt.subtitles.subtitleSwitchOut)
                    ) {
                        throw new WatchPartyPlaybackError("not_ready");
                    }
                    if (this.held !== undefined && origin === "room") {
                        const resolved = WatchPartyHeldSeek.roomSeek(target, this.held, attempt.sourceSeconds);
                        if (resolved.nextHeld === undefined && this.held.isAnswered(target)) {
                            this.held.seekArrived = true;
                        }
                    }
                    attempt.lastSeekOutcome = "not_started";
                    this.player.seek(target, attempt.paused);
                }
                const settledAttempt = this.player.attempt();
                if (settledAttempt === undefined || !settledAttempt.live) throw new WatchPartyPlaybackError("invalidated");
                await this.waitForWatchPartySettle(settledAttempt, context);
                if (!this.ended) {
                    const outcome = settledAttempt.lastSeekOutcome;
                    settledAttempt.lastSeekOutcome = undefined;
                    if (outcome === "failed" || outcome === "not_started") {
                        throw new WatchPartyPlaybackError("not_ready");
                    }
                }
                if (this.held?.isAnswered(target) === true && origin === "room") {
                    this.releaseWatchPartyHeldSeek();
                }
                break;
            }
        }
        if (this.adapter.context !== context || this.liveAttempt() === undefined) {
            throw new WatchPartyPlaybackError("invalidated");
        }
        const snapshot = this.snapshot();
        this.adapter.update(snapshot);
        return snapshot;
    }

    private snapshot(): WatchPartyPlaybackSnapshot {
        const attempt = this.player.attempt();
        if (attempt === undefined || !attempt.live || !this.synced(attempt)) {
            return EMPTY_WATCH_PARTY_SNAPSHOT;
        }
        const sessionId = attempt.session?.id;
        const seeking = this.transport.seeking !== undefined || attempt.change.state === "changing" || attempt.seekReanchoring;
        const buffering = attempt.buffering || !attempt.started || restorePending(attempt) || attempt.resuming;
        const isReady = sessionId !== undefined
            && attempt.started
            && !attempt.hidden
            && !restorePending(attempt)
            && !attempt.resuming
            && !seeking
            && !attempt.busy
            && !attempt.buffering
            && !attempt.subtitles.subtitleSwitchOut;
        return {
            sessionId,
            fileId: attempt.plan?.effectiveMediaFileId ?? attempt.request.fileId,
            sourceTime: attempt.sourceSeconds,
            duration: attempt.plan?.durationSeconds ?? 0,
            isPlaying: attempt.started && !attempt.paused && !this.ended,
            isBuffering: buffering,
            isReady,
            isSeeking: seeking,
            isEnded: this.ended,
        };
    }

    private armHeldSeekTimeout(attempt: Attempt): void {
        this.clearHeldTimer();
        this.cancelHeldSeekTimer = this.clock.schedule(() => {
            this.cancelHeldSeekTimer = undefined;
            if (this.player.attempt() === attempt && attempt.live) this.releaseWatchPartyHeldSeek();
        }, HELD_SEEK_TIMEOUT_MS);
    }

    private clearHeldTimer(): void {
        this.cancelHeldSeekTimer?.();
        this.cancelHeldSeekTimer = undefined;
    }

    /** The stream ran out: a member waits at the end. True when the room controls the attempt. */
    streamCompleted(attempt: Attempt): boolean {
        if (!this.synced(attempt)) return false;
        const duration = attempt.plan?.durationSeconds ?? 0;
        if (isBeforeNaturalEnd(attempt.sourceSeconds, duration)) {
            this.remount(attempt, attempt.sourceSeconds);
            return true;
        }
        this.ended = true;
        attempt.paused = true;
        attempt.buffering = false;
        try {
            if (this.avplay.getState() === "PLAYING") this.avplay.pause();
        } catch {
            // AVPlay already paused/stopped on natural completion.
        }
        this.publish(attempt);
        this.player.draw(attempt);
        return true;
    }

    private remount(attempt: Attempt, positionSeconds: number): boolean {
        const target = Math.max(0, Number.isFinite(positionSeconds) ? positionSeconds : 0);
        const chosen = attempt.plan === undefined ? undefined : attempt.subtitles.chosenTracks(attempt.plan);
        const subtitleTrack = chosen?.subtitle === undefined
            ? undefined
            : attempt.plan?.subtitle.inventory.find(entry => entry.trackId === chosen.subtitle?.id);
        const subtitle: SubtitleIntent | undefined = chosen === undefined
            ? attempt.request.subtitle
            : chosen.subtitle === undefined
                ? { kind: "off" }
                : subtitleTrack === undefined
                    ? attempt.request.subtitle
                    : {
                        kind: "track",
                        signature: {
                            source: subtitleTrack.source,
                            language: subtitleTrack.language,
                            codec: subtitleTrack.codec,
                            label: subtitleTrack.label,
                            forced: subtitleTrack.forced,
                            hearingImpaired: subtitleTrack.hearingImpaired,
                        },
                    };
        this.ended = false;
        this.player.start({
            ...attempt.request,
            startSeconds: target,
            ...(chosen?.audio?.id === undefined ? {} : { audioTrackId: chosen.audio.id }),
            ...(subtitle === undefined ? {} : { subtitle }),
        });
        return true;
    }

    private async seekWatchPartyInPlace(drift: number, context: WatchPartyPlaybackContext): Promise<WatchPartyPlaybackSnapshot> {
        const snapshot = this.snapshot();
        const nowMs = this.clock.now();
        if (this.held !== undefined || this.reloads.inFlight(nowMs) || !snapshot.isPlaying || !snapshot.isReady || snapshot.isBuffering) {
            return snapshot;
        }
        if (Math.abs(drift) <= IN_PLACE_SEEK_SECONDS) this.reloads.settle();
        const roomPos = Math.max(0, snapshot.sourceTime + drift);
        if (Math.abs(drift) > IN_PLACE_SEEK_SECONDS && !this.watchPartyTargetReachableInPlace(roomPos)) {
            return this.loadWatchPartyCorrection(roomPos, context);
        }
        const led = this.catchup.step(drift, snapshot.sourceTime, nowMs);
        if (led === undefined) return snapshot;
        const target = this.watchPartyTargetReachableInPlace(led)
            ? led
            : this.watchPartyTargetReachableInPlace(roomPos)
                ? roomPos
                : undefined;
        if (target === undefined) return snapshot;
        const generation = this.catchup.generation;
        try {
            return await this.applyWatchPartyTransport({ kind: "seek", positionSeconds: target }, context, "realign");
        } finally {
            if (this.adapter.context === context) {
                this.catchup.seekFinished(this.clock.now(), generation);
            }
        }
    }

    private async loadWatchPartyCorrection(position: number, context: WatchPartyPlaybackContext): Promise<WatchPartyPlaybackSnapshot> {
        const nowMs = this.clock.now();
        if (!this.reloads.allowed(nowMs)) return this.snapshot();
        const duration = this.player.attempt()?.plan?.durationSeconds ?? 0;
        const aim = this.reloads.begin(position, nowMs, duration);
        const generation = this.reloads.generation;
        const before = this.snapshot();
        const startedAtMs = nowMs;
        try {
            const snapshot = await this.applyWatchPartyTransport({ kind: "seek", positionSeconds: aim }, context, "correction_load");
            if (this.reloads.generation === generation) {
                this.reloads.noteLoading();
                const playedSeconds = before.isPlaying ? Math.max(0, (this.clock.now() - startedAtMs) / 1000) : 0;
                if (WatchPartyReloadBudget.moved(before.sourceTime, playedSeconds, snapshot.sourceTime, aim)) {
                    this.reloads.noteSeekCompleted();
                }
            }
            return snapshot;
        } catch (error) {
            if (this.reloads.generation === generation) {
                this.reloads.abandon(this.clock.now());
            }
            throw error;
        }
    }

    private updateWatchPartyCatchup(attempt: Attempt): void {
        if (!this.synced(attempt) || this.reloads.target === undefined) return;
        const nowMs = this.clock.now();
        if (!this.reloads.inFlight(nowMs)) {
            this.reloads.expire(nowMs);
            return;
        }
        const snapshot = this.snapshot();
        if (snapshot.isPlaying && snapshot.isReady && this.reloads.landed(snapshot.sourceTime)) {
            this.reloads.land(nowMs);
        }
    }

    private waitForWatchPartySettle(attempt: Attempt, context: WatchPartyPlaybackContext): Promise<void> {
        const ready = (): boolean =>
            attempt.started
            && !attempt.busy
            && !attempt.seekReanchoring
            && this.transport.seeking === undefined
            && !attempt.resuming
            && attempt.change.state !== "changing"
            && !attempt.subtitles.subtitleSwitchOut
            && attempt.queuedReanchorSeconds === undefined;
        if (this.player.attempt() === attempt && attempt.live && this.joined && this.adapter.context === context && !attempt.hidden && !attempt.restoring && ready()) {
            return Promise.resolve();
        }
        const deadlineMs = this.clock.now() + ROOM_SEEK_SETTLE_TIMEOUT_MS;
        return new Promise<void>((resolve, reject) => {
            let cancelTimer: (() => void) | undefined;
            let settled = false;
            const finish = (outcome: () => void): void => {
                if (settled) return;
                settled = true;
                this.settleCancels.delete(abort);
                cancelTimer?.();
                cancelTimer = undefined;
                outcome();
            };
            const abort = (): void => { finish(() => reject(new WatchPartyPlaybackError("invalidated"))); };
            const poll = (): void => {
                cancelTimer = undefined;
                if (
                    this.player.attempt() !== attempt
                    || !attempt.live
                    || !this.joined
                    || this.adapter.context !== context
                    || attempt.hidden
                    || attempt.restoring
                    || this.player.failed()
                ) {
                    finish(() => reject(new WatchPartyPlaybackError("invalidated")));
                    return;
                }
                if (ready()) {
                    finish(resolve);
                    return;
                }
                if (this.clock.now() >= deadlineMs) {
                    finish(() => reject(new WatchPartyPlaybackError("not_ready")));
                    return;
                }
                cancelTimer = this.clock.schedule(poll, ROOM_SEEK_POLL_MS);
            };
            this.settleCancels.add(abort);
            cancelTimer = this.clock.schedule(poll, ROOM_SEEK_POLL_MS);
        });
    }
}
