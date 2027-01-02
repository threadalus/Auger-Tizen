import { systemClock, type Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import { operations } from "../api/operations.ts";
import { supportsLive, type LiveHevc, type LiveSession, type LiveStalls, type LiveTVCapabilities } from "../contracts/v2/liveTV.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { randomHex } from "../session/deviceIdentity.ts";
import type { NativeSession } from "../session/session.ts";
import { AVPlayTransport } from "./avplayTransport.ts";
import { liveHevc, playsLiveHevc, probeHdrPanel } from "./capabilities.ts";
import { endReason, failure, refusal, type LiveTrouble } from "./liveTVTrouble.ts";
import type { PlayerPlatform } from "./startPlayback.ts";
import { readHdrEnabled, type StartupSettingsCache } from "./startupSettings.ts";
import { speedRetest } from "./speedRetest.ts";

type Platform = Pick<PlayerPlatform, "clock" | "avplay" | "randomBytes" | "tizenVersion"> & {
    /** Holds the `webapis` the panel probes read. Absent reads the page's own. */
    readonly probeScope?: unknown;
};
type WaitingLoad = "new" | "resume";
type State =
    | { phase: "idle" | "ending" }
    | { phase: "starting"; message: MessageKey }
    | { phase: "playing"; mode: "waiting"; load: WaitingLoad; since: number }
    | { phase: "playing"; mode: "playing" | "buffering" | "paused" | "expired" | "interrupted"; since: number }
    | { phase: "ended" | "refused"; message: MessageKey };

interface Grant {
    value: LiveSession;
    stalls: LiveStalls;
    /** An open wait started here. A reconnect of this session keeps it until the picture moves again. */
    stalledSince?: number | undefined;
    release: () => Promise<void>;
    since: number;
    /** Samsung's player has been given this stream. Only a new load may open it again. */
    loaded?: boolean;
    /** AVPlay's clock at its first report, 0 or the join position. It reports both before there is a picture. */
    clock?: number | undefined;
    pictured?: boolean;
    /** This load's play time has moved, so a later wait is a resume. */
    started?: boolean;
}

// LiveTVStreamController at silo-apple 39fedb94. A lost answer replays the attempt;
// a refused or ended session needs a fresh one. Never retry a final refusal.
const SOURCE_DELAYS = [5, 15, 30, 60];
const NETWORK_DELAYS = [1, 2, 4, 8, 15];
const GIVE_UP_MS = 600000;

function refusesDeclaration(error: unknown): boolean {
    return error instanceof ApiError && error.failure.kind === "problem" && error.failure.problem.id === "validation_failed"
        && error.failure.problem.errors.some(({ location }) => location.startsWith("body.client_capabilities"));
}

export class LivePlayer {
    state: State = { phase: "idle" };
    private readonly session: NativeSession;
    private readonly platform: Platform;
    private readonly clock: Clock;
    private readonly transport: AVPlayTransport;
    private readonly changed: () => void;
    private readonly abort = new AbortController();
    private readonly playerId: string;
    private grant: Grant | undefined;
    /** AVPlay still holds the paused picture of a session that is over. */
    private pictureKept = false;
    private pendingEnds: Map<string, string> | undefined;
    private releasing: Promise<void> = Promise.resolve();
    private cancelStep: (() => void) | undefined;
    private retryNow: (() => void) | undefined;
    private opening: Promise<void> | undefined;
    private cancelBeat: (() => void) | undefined;
    private sessionOperation = 0;
    private retrySince: number | undefined;
    private tries = 0;
    private playedMs = 0;
    private buffering = 0;
    private capabilities: (() => LiveTVCapabilities | undefined) | undefined;
    private watchPicture = (): void => {};
    private format: LiveSession["format"];
    private channel!: string;
    private installation!: string;
    private readonly startupSettings: StartupSettingsCache | undefined;
    /** What each start of this visit declares. Cleared for good once a stream it brought shows no picture. */
    private hevc: LiveHevc | undefined;

    constructor(session: NativeSession, platform: Platform, changed: () => void, startupSettings?: StartupSettingsCache) {
        this.session = session;
        this.platform = platform;
        this.clock = platform.clock ?? systemClock;
        this.transport = new AVPlayTransport(platform.avplay, this.clock);
        this.playerId = randomHex(platform.randomBytes, 16);
        this.changed = changed;
        this.startupSettings = startupSettings;
    }

    /** LiveTVStreamPlayer.open: a picture that failed in the pause is found out by Play, which counts the whole pause. */
    get pausedTooLong(): boolean {
        const { state, grant } = this;
        return state.phase === "playing" && (state.mode === "expired"
            || (state.mode === "interrupted" && !!grant && this.clock.now() - state.since >= grant.value.pauseLimitMs));
    }

    get stats() {
        const current = this.state.phase === "playing" && this.state.mode === "playing" ? this.clock.now() - this.state.since : 0;
        return { format: this.format, playedMs: this.playedMs + current, buffering: this.buffering };
    }

    // A heartbeat samples the open stall. Only a returned picture or the viewer's pause commits it to this session.
    private stallTotals(grant: Grant): LiveStalls {
        const totals = grant.stalls;
        if (grant.stalledSince === undefined) return totals;
        const ms = this.clock.now() - grant.stalledSince;
        if (ms < 250) return totals;
        return { stall_count: Math.min(100000, totals.stall_count + 1), stalled_ms: Math.min(86400000, totals.stalled_ms + Math.round(ms)) };
    }

    private set(state: State): void {
        if (this.grant && state.phase === "playing" && (state.mode === "playing" || state.mode === "paused")) {
            this.grant.stalls = this.stallTotals(this.grant);
            this.grant.stalledSince = undefined;
        }
        this.playedMs = this.stats.playedMs;
        this.state = state;
        this.changed();
    }

    private readonly authorityEnded = (): void => { void this.stop(); };

    /** The viewer already tuned this channel. Only the hidden diagnostic picks a test station. */
    start(channelId?: string, releasing?: Promise<void>, capabilities?: () => LiveTVCapabilities | undefined): void {
        if (this.state.phase !== "idle") return;
        if (releasing) this.releasing = releasing;
        speedRetest.playbackStarting();
        this.session.authoritySignal.addEventListener("abort", this.authorityEnded, { once: true });
        this.set({ phase: "starting", message: "tv.player.tuning" });
        this.capabilities = capabilities;
        void this.select(channelId, releasing).catch(error => this.finish("refused", failure(error).message));
    }

    private async select(channelId?: string, releasing?: Promise<void>): Promise<void> {
        const scope = { profileScoped: true, signal: this.abort.signal };
        if (!this.session.activeProfile) return this.finish("refused", "tv.unavailable.body");
        if (channelId !== undefined) this.channel = channelId;
        else {
            const capabilities = await this.session.call({ ...liveTV.capabilityDetails(), ...scope });
            this.capabilities = () => capabilities;
            if (!supportsLive(capabilities)) {
                return this.finish("refused", "tv.unavailable.body");
            }
            const seen = new Set<string>();
            let cursor: string | undefined;
            for (;;) {
                const page = await this.session.call({ ...liveTV.channels(cursor), ...scope });
                if (page.channelId) { this.channel = page.channelId; break; }
                cursor = page.nextCursor;
                if (!cursor || seen.has(cursor)) return this.finish("refused", "tv.player.channelGone.body");
                seen.add(cursor);
            }
        }
        const [playback, hevc] = await Promise.all([
            this.session.call({ ...operations.playbackCapabilities(), ...scope }), this.readHevc(scope),
        ]);
        if (playback.state !== "available" || !playback.allowed || !playback.installationId) return this.finish("refused", "tv.unavailable.body");
        this.installation = playback.installationId;
        this.hevc = hevc;
        // Scheduled and live streams share the Account limit. open() rechecks cancellation.
        if (releasing) await releasing;
        this.open();
    }

    private async readHevc(scope: { profileScoped: boolean; signal: AbortSignal }): Promise<LiveHevc | undefined> {
        if (!playsLiveHevc(this.platform.tizenVersion)) return undefined;
        try {
            if (!this.capabilities) {
                const details = await this.session.call({ ...liveTV.capabilityDetails(), ...scope });
                this.capabilities = () => details;
            }
            if (!this.capabilities()?.liveHevc) return undefined;
            const probeScope = this.platform.probeScope;
            const hdr = probeHdrPanel(probeScope).hdr10
                && (this.startupSettings?.fresh()?.hdrEnabled ?? await readHdrEnabled(spec => this.session.call({ ...spec, ...scope })));
            return liveHevc(hdr, probeScope);
        } catch { return undefined; }
    }

    private open(attempt = randomHex(this.platform.randomBytes, 16)): void {
        if (this.abort.signal.aborted) return;
        const spec = liveTV.start(this.channel, this.installation, this.playerId, attempt, this.hevc);
        // A lost start replays the same attempt. Keep its events until we learn the session ID.
        this.pendingEnds ??= new Map();
        this.opening = this.session.acquire({ ...spec, profileScoped: true, signal: this.abort.signal },
            value => value.state === "ended" ? undefined : liveTV.stop(value.id)).then(grant => {
            if (this.abort.signal.aborted) return grant.release().catch(() => {});
            const reason = this.pendingEnds?.get(grant.value.id);
            this.pendingEnds = undefined;
            this.grant = { ...grant, since: this.clock.now(), stalls: { stall_count: 0, stalled_ms: 0 } };
            if (reason && grant.value.state !== "ended") this.sessionEnded(grant.value.id, reason);
            else this.follow(this.grant, grant.value);
        }, error => {
            const trouble = failure(error);
            if (trouble.retry !== "network") this.pendingEnds = undefined;
            if (this.hevc && refusesDeclaration(error)) {
                // A Server of a cluster can be older than the one that offered HEVC.
                this.hevc = undefined;
                return this.open();
            }
            this.retry(trouble, () => this.open(trouble.retry === "network" ? attempt : undefined));
        });
    }

    /** One step waits at a time. Two answers can arrive together, and each may ask for the next one. */
    private step(run: () => void, ms: number): void {
        this.cancelStep?.();
        this.retryNow = undefined;
        this.cancelStep = this.clock.schedule(run, ms);
    }

    recover(): void {
        this.retryNow?.();
    }

    private retry(trouble: LiveTrouble, next: () => void): void {
        if (this.abort.signal.aborted) return;
        const now = this.clock.now();
        this.retrySince ??= now;
        const left = GIVE_UP_MS - (now - this.retrySince);
        if (!trouble.retry || left <= 0) return this.finish("refused", trouble.message);
        const delays = trouble.retry === "source" && this.playedMs === 0 ? SOURCE_DELAYS : NETWORK_DELAYS;
        const delay = 1000 * Math.max(trouble.wait ?? 0, delays[Math.min(this.tries++, delays.length - 1)]!);
        const run = () => {
            this.cancelStep?.();
            this.retryNow = undefined;
            if (this.clock.now() - now >= left) this.finish("refused", trouble.message);
            else next();
        };
        this.step(run, Math.min(delay, left));
        this.retryNow = run;
        // Publishing this wait may switch back to the last station and cancel it.
        this.set({ phase: "starting", message: trouble.message });
    }

    private isCurrent(grant: Grant, operation: number): boolean {
        return this.grant === grant && this.sessionOperation === operation;
    }

    private read(grant: Grant): void {
        this.cancelBeat?.();
        const operation = ++this.sessionOperation;
        void this.session.call({ ...liveTV.read(grant.value.id), profileScoped: true, signal: this.abort.signal }).then(
            value => { if (this.isCurrent(grant, operation)) this.follow(grant, value); },
            error => {
                if (!this.isCurrent(grant, operation)) return;
                if (error instanceof ApiError && (error.status === 404 || error.status === 410)) return this.ended(grant, endReason("expired"));
                const trouble = failure(error);
                // The stream still opens or plays. The next heartbeat asks again.
                if (trouble.retry && (grant.loaded || this.state.phase === "playing")) return this.scheduleBeat(grant);
                this.retry(trouble, () => this.read(grant));
            });
    }

    private follow(grant: Grant, value: LiveSession, heartbeat = false): void {
        if (value.channelId !== this.channel || value.id !== grant.value.id) return this.finish("refused", "tv.live.refused.error.body");
        grant.value = value;
        this.format = value.format ?? this.format;
        if (value.state === "ended") return this.ended(grant, value.refusal ? refusal(value.refusal) : endReason(value.endReason));
        if (heartbeat || grant.loaded || this.state.phase === "playing") return this.scheduleBeat(grant);
        if (value.state !== "ready") {
            if (this.clock.now() - grant.since > 50000) {
                this.releasing = this.drop();
                return this.retry(endReason("ingest_ended"), () => { void this.releasing.then(() => this.open()); });
            }
            this.step(() => this.read(grant), 1000);
            return;
        }
        this.scheduleBeat(grant);
        grant.loaded = true;
        void this.prepare(grant).catch(() => { if (this.grant === grant) this.finish("refused", "player.error.couldNotStart"); });
    }

    /** The Server can answer a start that declares HEVC with H.264, and would send the same again. */
    private unprovenHevc(grant: Grant): boolean {
        return this.hevc !== undefined && !grant.pictured && grant.value.format?.video !== "h264";
    }

    /**
     * The stream this start declared HEVC for showed no picture: the channel starts once more without it. AVPlay names a
     * format it cannot play as a failed connection too, so its error does not count.
     */
    private withoutHevc(grant: Grant): boolean {
        if (!this.unprovenHevc(grant)) return false;
        this.hevc = undefined;
        this.set({ phase: "starting", message: "tv.player.tuning" });
        // The Account may allow one stream, so the old session goes first.
        this.releasing = this.drop();
        void this.releasing.then(() => this.open());
        return true;
    }

    private async prepare(grant: Grant): Promise<void> {
        const http = this.session.http;
        const url = grant.value.playlist(http.base.baseUrl);
        if (!url) return this.finish("refused", "detail.trackUnsupported");
        const heads = await http.playlistHeads(url, this.abort.signal);
        if (this.grant !== grant) return;
        if (heads.some(head => !head.startsWith("#EXTM3U") || /#EXT-X-DEFINE|\{\$|#EXT-X-MEDIA:.*TYPE=SUBTITLES/.test(head))
            || (heads[0]?.includes("#EXT-X-STREAM-INF") && heads.length < 2)) return this.finish("refused", "detail.trackUnsupported");
        await this.transport.whenFree();
        if (this.grant !== grant) return;
        const av = this.platform.avplay;
        const failed = (): void => { if (this.grant === grant && !this.withoutHevc(grant)) this.finish("refused", "player.error.couldNotStart"); };
        const interrupted = (): void => {
            if (this.grant !== grant) return;
            if (this.state.phase !== "playing") return failed();
            const paused = this.state.mode === "paused";
            const stalled = this.state.mode === "buffering" && this.clock.now() - this.state.since >= 8000;
            if (!paused && this.withoutHevc(grant)) return;
            // Retain the session, but fence every callback from this AVPlay load.
            void this.drop(false);
            const next = { ...grant, since: this.clock.now(), loaded: false, clock: undefined, started: false };
            this.grant = next;
            if (paused) {
                this.scheduleBeat(next);
                return this.set({ phase: "playing", mode: "interrupted", since: this.state.since });
            }
            if (stalled) {
                this.set({ phase: "starting", message: "tv.live.reconnecting" });
                return this.read(next);
            }
            this.retry({ message: "tv.live.reconnecting", retry: "network" }, () => this.read(next));
        };
        this.transport.open(url);
        av.setDisplayRect(0, 0, 1920, 1080);
        av.setListener({
            onbufferingstart: () => {
                if (this.grant !== grant || this.state.phase !== "playing" || this.state.mode !== "playing") return;
                this.buffering++;
                grant.stalledSince = this.clock.now();
                this.step(interrupted, 8000);
                this.set({ phase: "playing", mode: "buffering", since: this.clock.now() });
            },
            onbufferingprogress: () => {},
            onbufferingcomplete: () => {
                if (this.grant === grant && this.state.phase === "playing" && this.state.mode === "buffering") {
                    this.cancelStep?.();
                    this.set({ phase: "playing", mode: "playing", since: this.clock.now() });
                }
            },
            oncurrentplaytime: ms => {
                if (this.grant !== grant || this.state.phase !== "playing") return;
                grant.clock ??= ms;
                grant.pictured ||= ms !== grant.clock;
                // The first report can be the join position, which AVPlay sends before there is a picture.
                if (!(ms > 0) || ms === grant.clock) return;
                grant.started = true;
                if (this.state.mode === "waiting") this.set({ phase: "playing", mode: "playing", since: this.clock.now() });
                if (this.state.mode !== "playing") return;
                this.cancelStep?.();
                this.cancelStep = undefined;
                if (this.clock.now() - this.state.since >= 30000) { this.tries = 0; this.retrySince = undefined; }
            },
            onevent: () => {},
            onerror: interrupted,
            onstreamcompleted: interrupted,
        });
        this.watchPicture = () => { this.step(interrupted, 20000); };
        this.watchPicture();
        av.prepareAsync(() => {
            if (this.grant !== grant) return;
            try { av.play(); } catch { return failed(); }
            if (this.grant !== grant) return;
            this.set({ phase: "playing", mode: "waiting", load: "new", since: this.clock.now() });
        }, failed);
    }

    pause(paused: boolean): void {
        if (this.state.phase !== "playing") return;
        if (this.state.mode === "expired" || this.state.mode === "interrupted") {
            if (!paused) {
                this.set({ phase: "starting", message: "tv.live.reconnecting" });
                if (this.grant) return this.read(this.grant);
                void this.drop(false);
                this.open();
            }
            return;
        }
        if (!this.grant || paused === (this.state.mode === "paused")) return;
        this.cancelStep?.();
        try {
            if (paused) this.platform.avplay.pause();
            else this.platform.avplay.play();
        } catch { return this.finish("refused", "player.error.couldNotStart"); }
        // Playback progress, not Play, proves that the picture is back.
        if (!paused) this.watchPicture();
        this.set(paused
            ? { phase: "playing", mode: "paused", since: this.clock.now() }
            : { phase: "playing", mode: "waiting", load: this.grant.started ? "resume" : "new", since: this.clock.now() });
        this.beat(this.grant);
    }

    private scheduleBeat(grant: Grant): void {
        this.cancelBeat?.();
        this.cancelBeat = this.clock.schedule(() => this.beat(grant), grant.value.heartbeatSeconds * 1000);
    }

    private beat(grant: Grant): void {
        this.cancelBeat?.();
        const operation = ++this.sessionOperation;
        const paused = this.state.phase === "playing" && (this.state.mode === "paused" || this.state.mode === "interrupted");
        const details = this.capabilities?.();
        const stalls = details?.liveStallReports && supportsLive(details) ? this.stallTotals(grant) : undefined;
        void this.session.call({ ...liveTV.heartbeat(grant.value.id, paused, stalls), profileScoped: true, signal: this.abort.signal }).then(value => {
            if (this.isCurrent(grant, operation)) this.follow(grant, value, true);
        }, error => {
            if (!this.isCurrent(grant, operation)) return;
            if (error instanceof ApiError && (error.status === 404 || error.status === 410)) return this.read(grant);
            const trouble = failure(error);
            if (!trouble.retry) return this.finish("refused", trouble.message);
            // One unanswered heartbeat need not interrupt the picture.
            this.scheduleBeat(grant);
        });
    }

    sessionEnded(id: string, reason: string): void {
        const grant = this.grant;
        if (grant?.value.id === id) this.follow(grant, { ...grant.value, state: "ended", endReason: reason });
        else if (this.pendingEnds && !this.pendingEnds.has(id)) this.pendingEnds.set(id, reason);
    }

    private ended(grant: Grant, trouble: LiveTrouble): void {
        const state = this.state;
        const played = state.phase === "playing";
        // LiveTVStreamPlayer.pictureStands: a paused picture stays when its session ends. Play opens the channel again.
        void this.drop(false, !!trouble.retry && played && state.mode === "paused");
        if (!trouble.retry) return this.finish(grant.value.refusal ? "refused" : "ended", trouble.message);
        if (played && (state.mode === "paused" || state.mode === "interrupted")) {
            const expired = (grant.value.endReason ?? "expired") === "expired" && this.clock.now() - state.since >= grant.value.pauseLimitMs;
            return this.set({ phase: "playing", mode: expired ? "expired" : "interrupted", since: this.clock.now() });
        }
        if (played && this.retrySince === undefined && trouble.wait === undefined) {
            this.retrySince = this.clock.now();
            this.set({ phase: "starting", message: trouble.message });
            this.open();
        } else this.retry(trouble, () => this.open());
    }

    private async drop(release = true, keepsPicture = false): Promise<void> {
        const grant = this.grant;
        this.grant = undefined;
        this.cancelBeat?.();
        this.cancelStep?.();
        this.retryNow = undefined;
        if (!keepsPicture && (grant || this.pictureKept)) this.transport.close();
        this.pictureKept = keepsPicture;
        if (!grant) return;
        if (release) await grant.release().catch(() => {});
    }

    /** The next channel waits for this session, including a late grant, to be released. */
    stop(): Promise<void> {
        this.finish("ended", "tv.live.ended.stopped");
        return this.releasing;
    }

    /** A late live START still owns its slot until the orphan has been released. */
    async released(): Promise<void> {
        await this.opening;
        await this.releasing;
    }

    private finish(phase: "ended" | "refused", message: MessageKey): void {
        if (this.abort.signal.aborted) return;
        this.abort.abort();
        this.pendingEnds = undefined;
        this.session.authoritySignal.removeEventListener("abort", this.authorityEnded);
        this.set({ phase: "ending" });
        this.releasing = Promise.all([this.releasing, this.opening, this.drop()]).then(() => {});
        this.set({ phase, message });
    }
}
