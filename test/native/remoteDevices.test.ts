import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestSpec } from "../../src/api/http.ts";
import { ApiError } from "../../src/api/errors.ts";
import type { PlaybackCapabilities } from "../../src/contracts/v2/playback.ts";
import { decodeRemoteSnapshot } from "../../src/contracts/v2/remotePlayback.ts";
import type { RemoteCommand, RemoteResponseRequest, RemoteSnapshot, RemoteSyncRequest } from "../../src/contracts/v2/remotePlayback.ts";
import type { RemoteDevicesSession, RemoteStartAim } from "../../src/player/remoteDevices.ts";
import { RemoteDevices, remoteDeviceName } from "../../src/player/remoteDevices.ts";
import type { RemoteScreen } from "../../src/player/remoteTiming.ts";
import type { RemoteAimed, RemoteControlName, RemoteControlOutcome, RemotePlaybackPort, RemotePlaybackState, RemoteStopOutcome } from "../../src/player/controller.ts";
import type { AuthorityChange, AuthorityListener } from "../../src/session/session.ts";
import type { PublicStorage } from "../../src/session/deviceIdentity.ts";
import { sleep } from "../../src/api/clock.ts";
import { ManualClock, settle } from "./support/clock.ts";

const capabilities: PlaybackCapabilities = {
    state: "available",
    allowed: true,
    installationId: undefined,
    protocolVersions: [3],
    features: ["remote_devices_v1", "remote_sample_time_v1", "playback_launch_v1", "playback_move_v1", "playback_group_v1"],
    bandwidthProbeUrl: undefined,
    bandwidthProbeTargetKbps: undefined,
    bandwidthProbeAutomatic: undefined,
    bandwidthProbeMaxAgeSeconds: undefined,
};

function snapshot(commands: readonly RemoteCommand[] = [], revision = 1, serverMs = 1_000): RemoteSnapshot {
    return { selfId: "tv", devices: [], revision, serverMs, commands, operations: [] };
}

function command(action: RemoteCommand["action"], operationAction: RemoteCommand["operationAction"], id = "command-1"): RemoteCommand {
    return {
        id,
        operationId: "operation-1",
        operationAction,
        action,
        playbackAttemptId: action === "start" || action === "restore" ? "attempt-1" : undefined,
        sessionId: action === "yield" || action === "stop" ? "session-1" : undefined,
        contentId: action === "start" || action === "restore" ? "movie-1" : undefined,
        fileId: action === "start" || action === "restore" ? "file-1" : undefined,
        position: action === "start" || action === "restore" ? 0 : undefined,
        paused: action === "start" || action === "restore" ? true : undefined,
        audioTrackId: undefined,
        subtitleTrackId: undefined,
        subtitlesOff: undefined,
        executeAtMs: undefined,
        expiresAtMs: 60_000,
        sourceName: undefined,
        requestedBy: "phone",
        requestedByName: "Phone",
    };
}

class FakePlayer implements RemotePlaybackPort {
    setGroupTransport(): void {}
    state: RemotePlaybackState | undefined;
    readonly controls: { name: RemoteControlName; position: number | undefined }[] = [];
    stopResult: RemoteStopOutcome = { accepted: true, sessionId: "session-1", positionSeconds: 12 };
    private readonly listeners = new Set<(state: RemotePlaybackState | undefined) => void>();

    remoteState(): RemotePlaybackState | undefined { return this.state; }
    subscribeRemote(listener: (state: RemotePlaybackState | undefined) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    remoteControl(name: RemoteControlName, position?: number): Promise<RemoteControlOutcome> {
        this.controls.push({ name, position });
        return (this.controlHold ?? Promise.resolve()).then(() => ({ status: "completed" as const }));
    }
    stopHold: Promise<void> | undefined;
    controlHold: Promise<void> | undefined;
    async remoteStop(): Promise<RemoteStopOutcome> {
        await this.stopHold;
        const result = this.stopResult;
        if (result.accepted) {
            this.state = undefined;
            this.emit();
        }
        return result;
    }
    readonly abandoned: string[] = [];
    released: boolean | Promise<boolean> = true;
    async remoteAbandon(playbackAttemptId: string): Promise<boolean> {
        this.abandoned.push(playbackAttemptId);
        this.state = undefined;
        this.emit();
        return this.released;
    }
    emit(): void { for (const listener of [...this.listeners]) listener(this.state); }
    screen: RemoteScreen | undefined;
    readonly moves: string[] = [];
    remoteScreen(): RemoteScreen | undefined { return this.screen; }
    remoteAimed(): RemoteAimed | undefined { return undefined; }
    holdRemote(): void { this.moves.push("hold"); }
    keepHold(): void {}
    parkRemote(position: number): void { this.moves.push(`park ${position}`); }
    startRemote(delay: number): void { this.moves.push(`start ${delay}`); }
}

/** A player with a clock of its own, which takes 0.65 s to park and needs 0.33 s of notice. */
class PacedPlayer extends FakePlayer {
    lateness = 0;
    lead = 0.33;
    aimed: RemoteAimed | undefined;
    readonly parks: number[] = [];
    readonly starts: { readonly at: number; readonly position: number }[] = [];
    private readonly clock: ManualClock;
    private frame: number;
    private rollsFrom: number | undefined;
    private readyAt = 0;
    private cancelStart: (() => void) | undefined;

    constructor(clock: ManualClock, position: number, rolls = true) {
        super();
        this.clock = clock;
        this.frame = position;
        this.rollsFrom = rolls ? this.seconds : undefined;
        this.state = PLAYING;
    }

    get seconds(): number { return this.clock.now() / 1000; }
    get position(): number { return this.frame + (this.rollsFrom === undefined ? 0 : this.seconds - this.rollsFrom); }
    override remoteState(): RemotePlaybackState | undefined {
        return this.state && { ...this.state, positionSeconds: this.position, ...(this.rollsFrom === undefined && !this.state.paused ? { held: true as const } : {}) };
    }
    override remoteScreen(): RemoteScreen { return { position: this.position, isRolling: this.rollsFrom !== undefined, isReady: this.seconds >= this.readyAt, lead: this.lead }; }
    override remoteAimed(): RemoteAimed | undefined { return this.aimed; }
    override remoteControl(name: RemoteControlName, position?: number): Promise<RemoteControlOutcome> {
        if (name === "pause") { this.stand(); this.state = { ...this.state!, paused: true }; }
        if (name === "seek") this.frame = position!;
        return super.remoteControl(name, position);
    }
    override holdRemote(): void { super.holdRemote(); this.stand(); this.state = { ...this.state!, paused: false }; }
    override parkRemote(position: number): void {
        this.holdRemote();
        this.frame = position;
        this.readyAt = this.seconds + 0.65;
        this.parks.push(position);
    }
    override startRemote(delay: number): void {
        this.state = { ...this.state!, paused: false };
        this.cancelStart?.();
        const at = this.seconds + delay;
        this.starts.push({ at, position: this.frame });
        this.cancelStart = this.clock.schedule(() => { this.rollsFrom = at + this.lateness; }, delay * 1000);
    }
    private stand(): void {
        this.cancelStart?.();
        this.frame = this.position;
        this.rollsFrom = undefined;
    }
}

interface Rig {
    readonly clock: ManualClock;
    readonly player: FakePlayer;
    readonly syncs: RemoteSyncRequest[];
    readonly responses: RemoteResponseRequest[];
    readonly answered: number[];
    /** Answers each held poll by its order, also one that was replaced. */
    readonly polls: ((value: RemoteSnapshot) => void)[];
    readonly setSyncSnapshot: (value: RemoteSnapshot) => void;
    readonly failNextResponse: () => void;
    readonly remote: RemoteDevices;
    readonly changeAuthority: () => void;
    readonly destroy: () => void;
}

function rig(options: { readonly storage?: PublicStorage; readonly allowed?: boolean; readonly name?: string; readonly features?: readonly string[]; readonly responseStatus?: number; readonly holdResponse?: Promise<never>; readonly responseError?: unknown; readonly syncError?: (body: RemoteSyncRequest) => unknown; readonly answerAtOnce?: () => RemoteSnapshot; readonly roundTripMs?: number; readonly open?: (command: RemoteCommand, player: FakePlayer, signal: AbortSignal, aim: RemoteStartAim | undefined) => void | Promise<void> } = {}): Rig {
    const clock = new ManualClock(1_000);
    const player = new FakePlayer();
    const syncs: RemoteSyncRequest[] = [];
    const responses: RemoteResponseRequest[] = [];
    const answered: number[] = [];
    const polls: ((value: RemoteSnapshot) => void)[] = [];
    const authority = new AbortController();
    const listeners = new Set<AuthorityListener>();
    let activeSnapshot: RemoteSnapshot | undefined;
    let pendingSync: { readonly resolve: (value: RemoteSnapshot) => void; readonly reject: (error: unknown) => void } | undefined;
    let failResponse = false;
    const session: RemoteDevicesSession = {
        activeProfile: { id: "profile-1", token: undefined },
        authoritySignal: authority.signal,
        onAuthorityChange(listener: AuthorityListener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        async call<T>(spec: RequestSpec<T> & { readonly profileScoped?: boolean }): Promise<T> {
            assert.equal(spec.profileScoped, true);
            if (spec.path === "/playback/capabilities") return { ...capabilities, allowed: options.allowed ?? true, features: options.features ?? capabilities.features } as T;
            if (spec.path === "/playback/remote/responses") {
                responses.push(spec.body as unknown as RemoteResponseRequest);
                if (options.holdResponse !== undefined) await options.holdResponse;
                if (options.responseError !== undefined) throw options.responseError;
                if (options.responseStatus !== undefined) throw new ApiError({ kind: "http", status: options.responseStatus, retryAfterSeconds: undefined });
                if (failResponse) {
                    failResponse = false;
                    throw new ApiError({ kind: "network" });
                }
                return (activeSnapshot ?? snapshot()) as T;
            }
            assert.equal(spec.path, "/playback/remote/sync");
            syncs.push(spec.body as unknown as RemoteSyncRequest);
            const failure = options.syncError?.(spec.body as unknown as RemoteSyncRequest);
            if (failure !== undefined) throw failure;
            if (options.roundTripMs !== undefined && options.answerAtOnce !== undefined) {
                const signal = spec.signal ?? new AbortController().signal;
                // The server looks at the time half way.
                await sleep(clock, options.roundTripMs / 2 + ((spec.body as unknown as RemoteSyncRequest).wait_ms ?? 0), signal, () => new Error("aborted"));
                const answer = options.answerAtOnce();
                await sleep(clock, options.roundTripMs / 2, signal, () => new Error("aborted"));
                answered.push(clock.now());
                return answer as T;
            }
            if (options.answerAtOnce !== undefined) return options.answerAtOnce() as T;
            if (activeSnapshot !== undefined) {
                const result = activeSnapshot;
                activeSnapshot = undefined;
                return result as T;
            }
            return await new Promise<RemoteSnapshot>((resolve, reject) => {
                pendingSync = { resolve, reject };
                polls.push(resolve);
                spec.signal?.addEventListener("abort", () => {
                    if (pendingSync?.reject === reject) pendingSync = undefined;
                    reject(new Error("aborted"));
                }, { once: true });
            }) as T;
        },
    };
    const setSyncSnapshot = (value: RemoteSnapshot): void => {
        if (pendingSync !== undefined) {
            const pending = pendingSync;
            pendingSync = undefined;
            pending.resolve(value);
        } else activeSnapshot = value;
    };
    const remote = new RemoteDevices({
        session,
        name: options.name ?? "Samsung TV",
        ...(options.storage === undefined ? {} : { storage: options.storage }),
        clock,
        open: async (incoming, signal, aim) => { await options.open?.(incoming, player, signal, aim); },
    });
    const changeAuthority = (): void => { authority.abort(); for (const listener of listeners) listener({ reason: "profile_cleared", generation: 2 } as AuthorityChange); };
    const destroy = (): void => { remote.destroy(); changeAuthority(); };
    return { clock, player, syncs, responses, answered, polls, setSyncSnapshot, failNextResponse: () => { failResponse = true; }, remote, changeAuthority, destroy };
}

test("remote presence uses roku, reports playback, and stays quiet when unsupported", async () => {
    const h = rig();
    h.player.state = {
        sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
        positionSeconds: 12.5, durationSeconds: 7_200, paused: false, audioTrackId: "file:file-1:audio:0", subtitleTrackId: undefined, subtitlesOff: true,
        presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
    };
    h.setSyncSnapshot(snapshot([], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.syncs[0]?.platform, "roku");
    assert.equal(h.syncs[0]?.name, "Samsung TV");
    assert.equal(h.syncs[0]?.session_id, "session-1");
    assert.equal(h.syncs[0]?.position, 12.5);
    assert.equal(h.syncs[0]?.subtitles_off, true);
    h.destroy();

    const unsupported = rig({ allowed: false });
    unsupported.remote.setVisible(true);
    await settle();
    await unsupported.clock.advance(60_000);
    assert.equal(unsupported.syncs.length, 0);
    unsupported.destroy();
});

test("a player change interrupts one long poll and sends the new state", async () => {
    const h = rig();
    h.setSyncSnapshot(snapshot([], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.syncs.length, 2);
    assert.equal(h.syncs[1]?.wait_ms, 15_000);
    h.player.state = {
        sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
        positionSeconds: 4, durationSeconds: 7_200, paused: true, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: false,
        presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
    };
    h.player.emit();
    await settle();
    h.setSyncSnapshot(snapshot([], 2, 1_100));
    await settle();
    const interrupted = h.syncs.find((request, index) => index >= 2 && request.wait_ms === 0);
    assert.equal(interrupted?.position, 4);
    h.destroy();
});

test("start is deduplicated, waits for the matching presentation, and resends an unchanged response", async () => {
    const start = command("start", "launch");
    const h = rig({ open: (_command, player) => {
        player.state = {
            sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
            positionSeconds: 0, durationSeconds: 7_200, paused: true, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: true,
            presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
        };
        player.emit();
    } });
    h.failNextResponse();
    h.setSyncSnapshot(snapshot([start, start], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.responses.length, 1);
    assert.equal(h.responses[0]?.result, "started");
    assert.equal(h.responses[0]?.position, 0);
    await h.clock.advance(1_000);
    h.player.emit();
    await settle();
    h.setSyncSnapshot(snapshot([start], 2, 1_100));
    await settle();
    assert.equal(h.responses.length, 2);
    assert.deepEqual(h.responses[0], h.responses[1]);
    h.destroy();
});

test("a failed start stops waiting when its player disappears and answers failed", async () => {
    const start = command("start", "launch", "start-failed-1");
    const h = rig({ open: (_command, player) => {
        player.state = {
            sessionId: undefined, playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
            positionSeconds: 0, durationSeconds: 7_200, paused: true, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: true,
            presented: false, busy: true, hidden: false, watchParty: false, live: false, extra: false,
        };
        player.emit();
        player.state = undefined;
        player.emit();
    } });
    h.setSyncSnapshot(snapshot([start], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["start-failed-1", "failed"]]);
    h.destroy();
});

test("play pause and seek use the shared player port and reject the wrong session", async () => {
    const h = rig();
    h.player.state = {
        sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
        positionSeconds: 12, durationSeconds: 7_200, paused: true, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: false,
        presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
    };
    const play = { ...command("play", "move", "play-1"), sessionId: "session-1" };
    const pause = { ...command("pause", "move", "pause-1"), sessionId: "session-1" };
    const seek = { ...command("seek", "move", "seek-1"), sessionId: "session-1", position: 0 };
    const wrong = { ...command("pause", "move", "wrong-1"), sessionId: "other-session" };
    h.setSyncSnapshot(snapshot([play, pause, seek, wrong], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.player.controls.map(control => [control.name, control.position]), [["unpause", undefined], ["pause", undefined], ["seek", 0]]);
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]).sort((left, right) => left[0]!.localeCompare(right[0]!)), [
        ["pause-1", "applied"], ["play-1", "applied"], ["seek-1", "applied"], ["wrong-1", "failed"],
    ]);
    h.destroy();
});

test("a playing TV turns a join away and yield answers only after durable stop", async () => {
    const h = rig();
    h.player.state = {
        sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
        positionSeconds: 12, durationSeconds: 7_200, paused: false, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: false,
        presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
    };
    const add = command("offer", "add", "add-1");
    const yieldCommand = { ...command("yield", "move", "yield-1"), executeAtMs: 2_000 };
    h.setSyncSnapshot(snapshot([add, yieldCommand], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.responses.some(response => response.command_id === "yield-1"), false);
    await h.clock.advance(1_000);
    await settle();
    const results = new Map(h.responses.map(response => [response.command_id, response.result]));
    assert.equal(results.get("add-1"), "failed");
    assert.equal(results.get("yield-1"), "ended");
    assert.equal(h.player.state, undefined);
    h.destroy();
});

test("busy and expired commands are fenced without opening another player", async () => {
    const h = rig();
    h.player.state = {
        sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
        positionSeconds: 12, durationSeconds: 7_200, paused: false, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: false,
        presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
    };
    const busy = command("offer", "launch", "busy-1");
    const expired = { ...command("offer", "launch", "expired-1"), expiresAtMs: 999 };
    h.setSyncSnapshot(snapshot([busy, expired], 1, 1_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["busy-1", "failed"]]);
    h.destroy();
});

test("authority and hidden changes abort a pending launch without answering the old profile", async () => {
    let release: (() => void) | undefined;
    const h = rig({ open: () => new Promise<void>(resolve => { release = resolve; }) });
    const start = command("start", "launch", "authority-start");
    h.setSyncSnapshot(snapshot([start], 1, 1_000));
    h.remote.setVisible(true);
    await settle();
    h.changeAuthority();
    release?.();
    await settle();
    assert.equal(h.responses.length, 0);
    h.destroy();

    let hiddenRelease: (() => void) | undefined;
    const hidden = rig({ open: () => new Promise<void>(resolve => { hiddenRelease = resolve; }) });
    const hiddenStart = command("start", "launch", "hidden-start");
    hidden.setSyncSnapshot(snapshot([hiddenStart], 1, 1_000));
    hidden.remote.setVisible(true);
    await settle();
    hidden.remote.setVisible(false);
    hiddenRelease?.();
    await settle();
    assert.deepEqual(hidden.responses, []);
    hidden.destroy();
});

test("a group's next episode ends the current player, then opens the new one", async () => {
    const h = rig({ open: (_command, player) => { player.state = { ...PLAYING, sessionId: "session-2", contentId: "movie-1" }; player.emit(); } });
    h.player.state = { ...PLAYING, contentId: "episode-1", playbackAttemptId: "earlier" };
    h.setSyncSnapshot(snapshot([command("yield", "next", "next-yield")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.setSyncSnapshot(snapshot([command("restore", "next", "next-restore")], 2, 1_100));
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["next-yield", "ended"], ["next-restore", "started"]]);
    h.destroy();
});

test("a TV that reached the next episode by itself leaves the group's yield unanswered", async () => {
    const h = rig();
    h.player.state = { ...PLAYING, sessionId: "session-2" };
    h.setSyncSnapshot(snapshot([command("yield", "next", "late-yield")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.responses.length, 0);
    assert.notEqual(h.player.state, undefined);
    h.destroy();
});

test("an unsupported response endpoint quietly stops remote polling", async () => {
    const h = rig({ responseStatus: 403 });
    const offer = command("offer", "launch", "unsupported-response-1");
    h.setSyncSnapshot(snapshot([offer], 1, 1_000));
    h.remote.setVisible(true);
    await settle();
    const syncCount = h.syncs.length;
    await h.clock.advance(60_000);
    assert.equal(h.syncs.length, syncCount);
    h.destroy();
});

const PLAYING: RemotePlaybackState = {
    sessionId: "session-1", playbackAttemptId: "attempt-1", contentId: "movie-1", fileId: "file-1",
    positionSeconds: 10, durationSeconds: 7_200, paused: false, audioTrackId: undefined, subtitleTrackId: undefined, subtitlesOff: false,
    presented: true, busy: false, hidden: false, watchParty: false, live: false, extra: false,
};
const LOADING: RemotePlaybackState = { ...PLAYING, sessionId: undefined, presented: false, busy: true };
const httpError = (code: number): ApiError => new ApiError({ kind: "http", status: code, retryAfterSeconds: undefined });

test("playback ticks leave the long poll alone, and a seek, pause or loading picture is still reported", async () => {
    const h = rig();
    h.player.state = PLAYING;
    h.setSyncSnapshot(snapshot());
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    const before = h.syncs.length;
    for (let second = 1; second <= 10; second++) {
        await h.clock.advance(1_000);
        h.player.state = { ...PLAYING, positionSeconds: 10 + second };
        h.player.emit();
    }
    await settle();
    assert.equal(h.syncs.length, before);
    h.player.state = { ...PLAYING, positionSeconds: 300, busy: true };
    h.player.emit();
    await settle();
    assert.equal(h.syncs.length, before + 1);
    assert.equal(h.syncs.at(-1)?.position, 300);
    assert.equal(h.syncs.at(-1)?.session_id, "session-1");
    h.setSyncSnapshot(snapshot([], 2, 1_100));
    await settle();
    h.player.state = { ...PLAYING, positionSeconds: 300, durationSeconds: 7_200, paused: true };
    h.player.emit();
    await settle();
    assert.equal(h.syncs.at(-1)?.paused, true);
    h.destroy();
});

test("a waiting command is asked about four times a second, not in a tight loop", async () => {
    const start = command("start", "launch", "slow-start");
    const h = rig({
        answerAtOnce: () => snapshot([start], 1, 1_000),
        open: (_command, player) => { player.state = LOADING; player.emit(); },
    });
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    const before = h.syncs.length;
    await h.clock.advance(1_000);
    assert.equal(h.syncs.length, before + 4);
    h.destroy();
});

for (const failure of [httpError(404), httpError(409), httpError(422), new Error("Unexpected response from the server")]) {
    test(`a poll refused with ${failure.message} backs off and keeps the TV in the list`, async () => {
        let broken = true;
        const h = rig({ syncError: () => broken ? failure : undefined });
        h.remote.setVisible(true);
        await settle();
        assert.equal(h.syncs.length, 1);
        await h.clock.advance(1_000);
        assert.equal(h.syncs.length, 2);
        await h.clock.advance(2_000);
        assert.equal(h.syncs.length, 3);
        broken = false;
        await h.clock.advance(4_000);
        assert.equal(h.syncs.length, 4);
        h.destroy();
    });
}

test("a player the server keeps out of the directory leaves the TV listed as idle", async () => {
    const h = rig({ syncError: body => body.session_id === undefined ? undefined : httpError(409) });
    h.player.state = PLAYING;
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.syncs.map(body => body.session_id), ["session-1", undefined]);
    h.destroy();
});

test("an answer the server no longer waits for is dropped, and the TV stays listed", async () => {
    const h = rig({ responseStatus: 404 });
    h.setSyncSnapshot(snapshot([command("offer", "launch", "late-offer")]));
    h.remote.setVisible(true);
    await settle();
    const before = h.syncs.length;
    h.setSyncSnapshot(snapshot([], 2, 1_100));
    await settle();
    assert.equal(h.responses.length, 1);
    assert.ok(h.syncs.length > before);
    h.destroy();
});

test("a start taken back while its title loads closes the player and never answers the start", async () => {
    let opened: AbortSignal | undefined;
    const h = rig({ open: (_command, player, signal) => { opened = signal; player.state = LOADING; player.emit(); } });
    h.setSyncSnapshot(snapshot([command("start", "launch", "taken-back")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.setSyncSnapshot(snapshot([], 2, 1_100));
    await settle();
    assert.equal(opened?.aborted, true);
    assert.deepEqual(h.player.abandoned, ["attempt-1"]);
    assert.equal(h.responses.length, 0);
    h.destroy();
});

test("a stop that replaces a loading start answers ended once the stream is released", async () => {
    let release: (value: boolean) => void = () => undefined;
    const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
    h.player.released = new Promise<boolean>(resolve => { release = resolve; });
    h.setSyncSnapshot(snapshot([command("start", "launch", "start-then-stop")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.setSyncSnapshot(snapshot([command("stop", "stop_all", "stop-it")], 2, 1_100));
    await settle();
    assert.equal(h.responses.length, 0);
    release(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result, response.session_id]), [["stop-it", "ended", "session-1"]]);
    h.destroy();
});

test("a start that runs out of time is closed first, and an uncertain stop is never answered", async () => {
    for (const released of [true, false]) {
        const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
        h.player.released = released;
        h.setSyncSnapshot(snapshot([command("start", "launch", "too-slow")]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        await h.clock.advance(53_999);
        assert.deepEqual(h.player.abandoned, []);
        await h.clock.advance(1);
        assert.deepEqual(h.player.abandoned, ["attempt-1"]);
        assert.deepEqual(h.responses.map(response => response.result), released ? ["failed"] : []);
        h.destroy();
    }
});

for (const action of ["stop", "pause"] as const) {
    test(`a scheduled ${action} the server takes back does not touch the player`, async () => {
        const h = rig();
        h.player.state = PLAYING;
        h.setSyncSnapshot(snapshot([{ ...command(action, "stop_all", "later"), sessionId: "session-1", executeAtMs: 3_000 }]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.setSyncSnapshot(snapshot([], 2, 1_000));
        await h.clock.advance(5_000);
        assert.notEqual(h.player.state, undefined);
        assert.equal(h.player.controls.length, 0);
        assert.equal(h.responses.length, 0);
        h.destroy();
    });
}

test("a scheduled pause fails instead of acting on another title that opened meanwhile", async () => {
    for (const next of [{ ...PLAYING, sessionId: "session-2" }, undefined]) {
        const h = rig();
        h.player.state = PLAYING;
        const pause = { ...command("pause", "pause", "later"), sessionId: "session-1", executeAtMs: 3_000 };
        h.setSyncSnapshot(snapshot([pause]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.player.state = next;
        await h.clock.advance(2_000);
        assert.equal(h.player.controls.length, 0);
        assert.deepEqual(h.responses.map(response => response.result), ["failed"]);
        h.destroy();
    }
});

test("a refused answer stops a poll that is already waiting", async () => {
    let refuse: (error: unknown) => void = () => undefined;
    const h = rig({ holdResponse: new Promise((_resolve, reject) => { refuse = reject; }) });
    h.setSyncSnapshot(snapshot([command("offer", "launch", "refused-later")]));
    h.remote.setVisible(true);
    await settle();
    await h.clock.advance(250);
    const before = h.syncs.length;
    refuse(httpError(403));
    await settle();
    await h.clock.advance(60_000);
    assert.equal(h.syncs.length, before);
    h.destroy();
});

test("a server restored to a lower revision and an older clock is followed without a request loop", async () => {
    let revision = 9;
    const h = rig({ answerAtOnce: () => snapshot([], revision, revision === 9 ? 1_000 : 500) });
    h.remote.setVisible(true);
    await settle();
    revision = 3;
    await h.clock.advance(250);
    const before = h.syncs.length;
    await h.clock.advance(1_000);
    assert.equal(h.syncs.at(-1)?.revision, 3);
    assert.equal(h.syncs.length, before + 4);
    h.destroy();
});

for (const action of ["seek", "stop"] as const) {
    test(`a ${action} under way while the TV is hidden runs once and is answered once it returns`, async () => {
        const h = rig();
        let finish: () => void = () => undefined;
        h.player.controlHold = h.player.stopHold = new Promise(resolve => { finish = resolve; });
        h.player.state = PLAYING;
        const sent = { ...command(action, "stop_all", "once"), sessionId: "session-1", position: 40 };
        h.setSyncSnapshot(snapshot([sent]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.remote.setVisible(false);
        await settle();
        finish();
        await settle();
        assert.equal(h.responses.length, 0);
        h.setSyncSnapshot(snapshot([sent], 2, 1_100));
        h.remote.setVisible(true);
        await settle();
        assert.deepEqual(h.responses.map(response => response.result), [action === "seek" ? "applied" : "ended"]);
        assert.equal(h.player.controls.length, action === "seek" ? 1 : 0);
        h.destroy();
    });
}

test("a start hidden while it opens is not opened twice, and answers for the player it opened", async () => {
    for (const survives of [true, false]) {
        let opens = 0;
        const h = rig({ open: (_command, player) => { opens++; player.state = LOADING; player.emit(); } });
        const start = command("start", "launch", "hidden-open");
        h.setSyncSnapshot(snapshot([start]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.remote.setVisible(false);
        h.player.state = survives ? PLAYING : undefined;
        await settle();
        h.setSyncSnapshot(snapshot([start], 2, 1_100));
        h.remote.setVisible(true);
        await settle();
        assert.equal(opens, 1);
        assert.deepEqual(h.responses.map(response => response.result), [survives ? "started" : "failed"]);
        h.destroy();
    }
});

test("offers are answered ready only for a capability the server has", async () => {
    for (const [operation, feature] of [["launch", "playback_launch_v1"], ["move", "playback_move_v1"], ["add", "playback_group_v1"]] as const) {
        for (const has of [true, false]) {
            const h = rig({ features: has ? ["remote_devices_v1", feature] : ["remote_devices_v1"] });
            h.setSyncSnapshot(snapshot([command("offer", operation, "offer-1")]));
            h.remote.setVisible(true);
            await settle();
            assert.deepEqual(h.responses.map(response => response.result), [has ? "ready" : "failed"]);
            h.destroy();
        }
    }
    const none = rig({ features: ["playback_launch_v1"] });
    none.remote.setVisible(true);
    await settle();
    await none.clock.advance(60_000);
    assert.equal(none.syncs.length, 0);
    none.destroy();
});

test("a restore after a failed move opens the title again", async () => {
    const h = rig({ open: (_command, player) => { player.state = PLAYING; player.emit(); } });
    h.setSyncSnapshot(snapshot([command("restore", "move", "restore-1")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.result, response.position]), [["started", 10]]);
    h.destroy();
});

test("a poll waits as long as Retry-After asks", async () => {
    const h = rig({ syncError: () => new ApiError({ kind: "http", status: 503, retryAfterSeconds: 7 }) });
    h.remote.setVisible(true);
    await settle();
    await h.clock.advance(6_999);
    assert.equal(h.syncs.length, 1);
    await h.clock.advance(1);
    assert.equal(h.syncs.length, 2);
    h.destroy();
});

test("a snapshot decodes its commands, keeps unknown actions apart and rejects a negative position", () => {
    const wire = { id: "c1", operation_id: "o1", operation_action: "launch", action: "start", playback_attempt_id: "a1", content_id: "movie-1", file_id: "42",
        position: 0, paused: false, audio_track_id: "file:42:audio:1", subtitles_off: true, execute_at_ms: 5, expires_at_ms: 9 };
    const decode = (command: Record<string, unknown>): RemoteSnapshot => decodeRemoteSnapshot({ self_id: "tv", revision: 3, server_ms: 4, devices: [{ odd: true }, { id: "d2", position: -1 }, { id: "d3" }, { id: "d1", name: "Phone", group_id: "g1", leader: true, content_id: "movie-1", file_id: "42", position: 7.5 }], groups: [], operations: [], commands: [command] });
    const { revision, serverMs, selfId, devices, commands: [start] } = decode(wire);
    assert.deepEqual([revision, serverMs, selfId], [3, 4, "tv"]);
    assert.deepEqual(devices, [{ id: "d1", name: "Phone", groupId: "g1", leader: true, contentId: "movie-1", fileId: "42", position: 7.5, paused: false }], "an odd device is left out");
    assert.deepEqual([start?.id, start?.operationAction, start?.action, start?.playbackAttemptId, start?.contentId, start?.fileId, start?.position, start?.paused, start?.audioTrackId, start?.subtitlesOff, start?.executeAtMs, start?.expiresAtMs],
        ["c1", "launch", "start", "a1", "movie-1", "42", 0, false, "file:42:audio:1", true, 5, 9]);
    assert.equal(decode({ ...wire, action: "dance", operation_action: "party" }).commands[0]?.action, "unknown");
    assert.throws(() => decode({ ...wire, position: -1 }), /position/);
});

test("a stop for another title does not borrow the answer of a start that failed here", async () => {
    for (const [contentId, result] of [["movie-1", "ended"], ["movie-9", "failed"]] as const) {
        const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
        h.setSyncSnapshot(snapshot([command("start", "launch", "gone")]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.setSyncSnapshot(snapshot([{ ...command("stop", "stop_all", "stop-1"), contentId, fileId: "file-1" }], 2, 1_100));
        await settle();
        assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["stop-1", result]]);
        h.destroy();
    }
});

test("a TV that is opening one title turns another away, and waits for a start the server took back", async () => {
    const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
    const first = command("start", "launch", "first");
    h.setSyncSnapshot(snapshot([first, command("offer", "launch", "second")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["second", "failed"]]);
    h.setSyncSnapshot(snapshot([command("offer", "launch", "third")], 2, 1_100));
    await settle();
    assert.deepEqual(h.player.abandoned, ["attempt-1"]);
    assert.deepEqual(h.responses.slice(1).map(response => [response.command_id, response.result]), [["third", "ready"]]);
    h.destroy();
});

test("returning to the TV ends a backoff, and news from the player does not", async () => {
    const h = rig({ syncError: () => httpError(503) });
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    await h.clock.advance(1_000);
    const before = h.syncs.length;
    h.player.state = PLAYING;
    h.player.emit();
    await settle();
    assert.equal(h.syncs.length, before);
    h.remote.setVisible(false);
    await settle();
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.syncs.length, before + 1);
    h.destroy();
    assert.equal(h.clock.scheduled, 0);
});

test("a server with remote playback turned off is not asked again", async () => {
    const h = rig({ syncError: () => new ApiError({ kind: "problem", problem: { status: 409, id: "capability_disabled" }, retryAfterSeconds: undefined } as ConstructorParameters<typeof ApiError>[0]) });
    h.remote.setVisible(true);
    await settle();
    await h.clock.advance(120_000);
    assert.equal(h.syncs.length, 1);
    h.destroy();
});

test("a sample time goes only with a position, once the server's clock is known", async () => {
    const h = rig();
    h.player.state = PLAYING;
    h.setSyncSnapshot(snapshot([command("offer", "launch", "offer-1")], 1, 5_000));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.syncs[0]?.sampled_at_ms, undefined);
    assert.equal(h.syncs[1]?.sampled_at_ms, 5_000);
    assert.equal(h.responses[0]?.sampled_at_ms, undefined);
    h.destroy();
});

test("the reported name keeps to what the server accepts", async () => {
    for (const [name, sent] of [["Living\u0007room", "Living room"], ["é".repeat(130), "é".repeat(120)], ["\n", "Samsung TV"]] as const) {
        const h = rig({ name });
        h.remote.setVisible(true);
        await settle();
        assert.equal(h.syncs[0]?.name, sent);
        h.destroy();
    }
});

test("a start hidden before its title was handed to the player opens when the TV returns", async () => {
    let opens = 0;
    const h = rig({ open: (_command, player, signal) => {
        opens++;
        if (opens > 1) { player.state = PLAYING; player.emit(); return; }
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    } });
    const start = command("start", "launch", "hidden-early");
    h.setSyncSnapshot(snapshot([start]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.remote.setVisible(false);
    await settle();
    h.setSyncSnapshot(snapshot([start], 2, 1_100));
    h.remote.setVisible(true);
    await settle();
    assert.equal(opens, 2);
    assert.deepEqual(h.responses.map(response => response.result), ["started"]);
    h.destroy();
});

test("a start taken back while the TV was hidden closes the player it opened, even one already showing", async () => {
    for (const state of [LOADING, PLAYING]) {
        const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
        h.setSyncSnapshot(snapshot([command("start", "launch", "gone-while-hidden")]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.remote.setVisible(false);
        await settle();
        h.player.state = state;
        h.setSyncSnapshot(snapshot([], 2, 1_100));
        h.remote.setVisible(true);
        await settle();
        assert.deepEqual(h.player.abandoned, ["attempt-1"]);
        assert.equal(h.responses.length, 0);
        h.destroy();
    }
});

test("a start that waited for an earlier player to close keeps to its own deadline", async () => {
    for (const [waited, opens] of [[1_000, 2], [60_000, 1]] as const) {
        let opened = 0;
        let release: (value: boolean) => void = () => undefined;
        const h = rig({ open: (_command, player) => { opened++; player.state = LOADING; player.emit(); } });
        h.player.released = new Promise<boolean>(resolve => { release = resolve; });
        h.setSyncSnapshot(snapshot([command("start", "launch", "earlier")]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        h.setSyncSnapshot(snapshot([command("start", "launch", "later")], 2, 1_000));
        await settle();
        await h.clock.advance(waited);
        release(true);
        await settle();
        assert.equal(opened, opens);
        h.destroy();
    }
});

test("an answer the server cannot take yet waits as long as it asks, and backs off when it does not say", async () => {
    for (const [retryAfterSeconds, waits] of [[120, [120_000]], [undefined, [1_000, 2_000, 4_000]]] as const) {
        const offer = { ...command("offer", "launch", "busy-server"), expiresAtMs: 900_000 };
        const h = rig({ answerAtOnce: () => snapshot([offer], 1, 1_000), responseError: new ApiError({ kind: "http", status: 429, retryAfterSeconds }) });
        h.remote.setVisible(true);
        await settle();
        let last = h.clock.now();
        for (const wait of waits) {
            const sent = h.responses.length;
            while (h.responses.length === sent && h.clock.now() - last < wait + 1_000) await h.clock.advance(250);
            // It goes with the first poll after the wait, and polls are 250 ms apart.
            assert.ok(h.clock.now() - last >= wait && h.clock.now() - last <= wait + 250, `${h.clock.now() - last} ms after ${wait}`);
            last = h.clock.now();
        }
        h.destroy();
    }
});

test("a stop waiting for a loading start is still answered ended when the TV is hidden meanwhile", async () => {
    let release: (value: boolean) => void = () => undefined;
    const h = rig({ open: (_command, player) => { player.state = LOADING; player.emit(); } });
    h.player.released = new Promise<boolean>(resolve => { release = resolve; });
    h.setSyncSnapshot(snapshot([command("start", "launch", "loading")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    const stop = command("stop", "stop_all", "stop-it");
    h.setSyncSnapshot(snapshot([stop], 2, 1_100));
    await settle();
    h.remote.setVisible(false);
    await settle();
    h.setSyncSnapshot(snapshot([stop], 3, 1_200));
    h.remote.setVisible(true);
    await settle();
    release(true);
    await settle();
    assert.deepEqual(h.responses.map(response => [response.command_id, response.result]), [["stop-it", "ended"]]);
    h.destroy();
});

test("a scheduled pause that arrives during a seek runs once the player is free", async () => {
    const h = rig();
    h.player.state = { ...PLAYING, busy: true };
    h.setSyncSnapshot(snapshot([{ ...command("pause", "pause", "soon"), sessionId: "session-1", executeAtMs: 1_500 }]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.player.state = PLAYING;
    await h.clock.advance(500);
    assert.deepEqual(h.player.controls.map(control => control.name), ["pause"]);
    assert.deepEqual(h.responses.map(response => response.result), ["applied"]);
    h.destroy();
});

function grouped(position: number, serverMs: number, options: { readonly leads?: boolean; readonly paused?: boolean; readonly fileId?: string; readonly commands?: readonly RemoteCommand[] } = {}): RemoteSnapshot {
    const device = { groupId: "group-1", contentId: "movie-1", fileId: "file-1", position, paused: options.paused ?? false };
    return { ...snapshot(options.commands ?? [], 2, serverMs), devices: [
        { ...device, id: "tv", leader: options.leads === true, position: 10 },
        { ...device, id: "phone", leader: options.leads !== true, fileId: options.fileId ?? "file-1" },
    ] };
}

/** The server with a phone that leads at `position(now)`, and this TV in its group once `joined`. */
function together(h: () => Rig, options: { readonly position: (now: number) => number; readonly paused?: () => boolean; readonly joined?: () => boolean; readonly commands?: () => readonly RemoteCommand[]; readonly alone?: boolean }): () => RemoteSnapshot {
    let revision = 1;
    return () => {
        const now = h().clock.now(), joined = options.joined?.() ?? true;
        const phone = { id: "phone", sessionId: "session-9", groupId: joined ? "group-1" : undefined, leader: true, contentId: "movie-1", fileId: "file-1", // No two reports of a playing screen are quite the same.
            position: options.position(now / 1000) + (options.paused?.() || revision % 2 === 0 ? 0 : 0.0001), paused: options.paused?.() ?? false };
        const tv = { ...phone, id: "tv", sessionId: "session-1", leader: false, position: 0 };
        return { ...snapshot(options.commands?.() ?? [], ++revision, now), devices: options.alone ? [] : joined ? [tv, phone] : [phone] };
    };
}

const within = (actual: number, expected: number, by: number, message = ""): void => assert.ok(Math.abs(actual - expected) <= by, `${message} ${actual} is not within ${by} of ${expected}`);

test("a TV that follows corrects a gap of 0.4 s with one stop, and then keeps within 50 ms", async () => {
    const leader = (now: number): number => now + 99.4;
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: leader }) });
    const player = new PacedPlayer(h.clock, 100);
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(5_000);
    assert.equal(player.parks.length, 1);
    assert.equal(player.starts.length, 1);
    within(player.position, leader(player.seconds), 0.05);
    await h.clock.advance(60_000);
    assert.equal(player.parks.length, 1);
    h.destroy();
    assert.equal(h.clock.scheduled, 0);
});

test("a TV that keeps starting late never stops correcting, but waits 8, 16, 32 and then 60 seconds", async () => {
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: now => now + 99.4 }) });
    const player = new PacedPlayer(h.clock, 100);
    player.lateness = 1;
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(260_000);
    const gaps = player.starts.slice(1).map((start, index) => start.at - player.starts[index]!.at);
    assert.ok(gaps.length >= 5, `${gaps.length} corrections`);
    for (const [index, least] of [8, 16, 32, 60, 60].entries()) within(gaps[index]!, least + 1.5, 1.5, `try ${index + 2}`);
    h.destroy();
});

test("a TV that joins opens ahead of the phone, holds its first frame and starts as the phone gets there", async () => {
    const leader = (now: number): number => now + 99;
    const join: RemoteCommand = { ...command("start", "add", "join"), position: 100.02, paused: false };
    let joined = false, player: PacedPlayer | undefined, aim: unknown;
    const h: Rig = rig({
        roundTripMs: 40, answerAtOnce: together(() => h, { position: leader, joined: () => joined, commands: () => joined ? [] : [join] }),
        open: (_command, _player, _signal, at) => { aim = at; player!.state = LOADING; player!.emit(); },
    });
    player = new PacedPlayer(h.clock, 105, false);
    player.state = undefined;
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(100);
    assert.deepEqual(aim, { line: 99, setup: 2 });
    await h.clock.advance(1_900);
    player.state = PLAYING;
    player.emit();
    await h.clock.advance(1_000);
    assert.equal(h.responses.length, 0, "its first frame waits");
    assert.ok(h.syncs.every(sync => sync.session_id === undefined), "nobody is told of a start that is not answered yet");
    await h.clock.advance(3_500);
    joined = true;
    assert.deepEqual(h.responses.map(response => response.result), ["started"]);
    assert.deepEqual(player.parks, []);
    assert.equal(player.starts.length, 1);
    within(player.position, leader(player.seconds), 0.002);
    await h.clock.advance(5_000);
    assert.deepEqual(player.parks, [], "nothing is left to correct");
    h.destroy();
    assert.equal(h.clock.scheduled, 0);
});

test("a TV that opens behind the phone moves on to a frame ahead of it before it starts", async () => {
    const leader = (now: number): number => now + 99;
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: leader, joined: () => h.responses.length > 0, commands: () => h.responses.length > 0 ? [] : [{ ...command("start", "add", "join"), position: 100, paused: false }] }),
        open: () => { player.state = PLAYING; player.emit(); } });
    const player = new PacedPlayer(h.clock, 99, false);
    player.state = undefined;
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(6_000);
    assert.equal(player.parks.length, 1);
    assert.ok(player.parks[0]! > 101, `${player.parks[0]}`);
    assert.deepEqual(h.responses.map(response => response.result), ["started"]);
    within(player.position, leader(player.seconds), 0.002);
    h.destroy();
});

test("a TV that joins gives up its hold after 1.5 s with nobody to wait for, and 10 s with a phone that never gets there", async () => {
    for (const [alone, held] of [[true, 1.5], [false, 10]] as const) {
        // This phone says that it plays but never gets any further.
        const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { alone, position: () => 100, joined: () => h.responses.length > 0, commands: () => h.responses.length > 0 ? [] : [{ ...command("start", "add", "join"), position: 100, paused: false }] }),
            open: () => { player.state = PLAYING; player.emit(); } });
        const player = new PacedPlayer(h.clock, alone ? 130 : 105, false);
        player.state = undefined;
        h.remote.attachPlayer(player);
        h.remote.setVisible(true);
        await h.clock.advance((held - 0.2) * 1000);
        assert.equal(h.responses.length, 0, String(held));
        await h.clock.advance(700);
        assert.deepEqual(h.responses.map(response => response.result), ["started"], String(held));
        assert.ok(player.remoteScreen().isRolling);
        h.destroy();
    }
});

test("a TV that joins a phone which pauses meanwhile stands on its frame, and goes on with it", async () => {
    let paused = false, stopped = 0;
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { paused: () => paused, position: now => paused ? stopped : now + 99, joined: () => h.responses.length > 0, commands: () => h.responses.length > 0 ? [] : [{ ...command("start", "add", "join"), position: 100, paused: false }] }),
        open: () => { player.state = PLAYING; player.emit(); } });
    const player = new PacedPlayer(h.clock, 105, false);
    player.state = undefined;
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(1_000);
    stopped = h.clock.now() / 1000 + 99;
    paused = true;
    await h.clock.advance(1_500);
    assert.deepEqual(h.responses.map(response => response.result), ["started"]);
    assert.deepEqual([player.remoteState()?.paused, player.position], [true, stopped]);
    paused = false;
    await h.clock.advance(100);
    await h.clock.advance(8_000);
    assert.equal(player.remoteState()?.paused, false);
    within(player.position, player.seconds + 99, 0.05);
    h.destroy();
});

test("a viewer's pause during the hold answers the start and is not undone", async () => {
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: now => now + 99, joined: () => h.responses.length > 0, commands: () => h.responses.length > 0 ? [] : [{ ...command("start", "add", "join"), position: 100, paused: false }] }),
        open: () => { player.state = PLAYING; player.emit(); } });
    const player = new PacedPlayer(h.clock, 108, false);
    player.state = undefined;
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(1_000);
    await player.remoteControl("pause");
    await h.clock.advance(10_000);
    assert.deepEqual(h.responses.map(response => response.result), ["started"]);
    assert.deepEqual([player.remoteState()?.paused, player.position, player.starts.length], [true, 108, 0]);
    h.destroy();
});

test("a TV that follows waits 1.5 s ahead of a group seek, and starts as the phone gets there", async () => {
    let seeked: number | undefined, commands: readonly RemoteCommand[] = [];
    // The phone says 600 until its picture moves, 1.1 s later.
    const leader = (now: number): number => seeked === undefined || now < seeked ? now + 99 : 600 + Math.max(0, now - seeked - 1.1);
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: leader, commands: () => h.responses.length > 0 ? [] : commands }) });
    const player = new PacedPlayer(h.clock, 100);
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(6_000);
    seeked = h.clock.now() / 1000 + 0.5;
    commands = [{ ...command("seek", "seek", "jump"), sessionId: "session-1", position: 600, executeAtMs: seeked * 1000 }];
    player.state = { ...PLAYING, subtitleTrackId: "file:1:subtitle:1" };
    player.emit();
    await h.clock.advance(6_000);
    assert.deepEqual(player.parks, [601.5]);
    assert.equal(player.starts.length, 1);
    within(player.position, leader(player.seconds), 0.002);
    assert.deepEqual(h.responses.map(response => [response.result, response.position]), [["applied", 600]], "it says where it was sent, not where it waits");
    h.destroy();
});

test("a TV learns what a start takes, half from each new one", async () => {
    const stored = new Map<string, string>();
    const aims: number[] = [];
    for (const [took, expected] of [[4, 2], [9, 3]] as const) {
        const h: Rig = rig({ storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); }, removeItem: key => { stored.delete(key); } },
            roundTripMs: 40, answerAtOnce: together(() => h, { position: now => now + 99, joined: () => h.responses.length > 0, commands: () => h.responses.length > 0 ? [] : [{ ...command("start", "add", "join"), position: 100, paused: false }] }),
            open: (_command, _player, _signal, aim) => { aims.push(aim!.setup); player.state = PLAYING; player.emit(); } });
        const player = new PacedPlayer(h.clock, 103, false);
        player.aimed = { loadTime: 0, setup: took };
        player.state = undefined;
        h.remote.attachPlayer(player);
        h.remote.setVisible(true);
        await h.clock.advance(5_000);
        assert.equal(aims.at(-1), expected);
        h.destroy();
    }
    assert.equal(stored.get("auger.remote.setupTime"), "4", "no start counts for more than 5 s");
});

test("the lead that passes to a TV on hold does not end its wait for the phone", async () => {
    let leads = false;
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: () => {
        const result = together(() => h, { position: now => now + 99.4 })();
        return leads ? { ...result, devices: result.devices.map(device => ({ ...device, leader: device.id === "tv" })) } : result;
    } });
    const player = new PacedPlayer(h.clock, 100);
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    for (let turn = 0; turn < 250 && player.parks.length === 0; turn++) await h.clock.advance(20);
    leads = true;
    await h.clock.advance(4_000);
    assert.equal(player.starts.length, 1);
    within(player.position, player.seconds + 99.4, 0.002);
    h.destroy();
});

test("a group's Play starts the same frame as the others at the moment it names, also when Play takes long here", async () => {
    for (const lead of [0.33, 0.63]) {
        let commands: readonly RemoteCommand[] = [], playsFrom: number | undefined;
        const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { paused: () => playsFrom === undefined, position: now => playsFrom === undefined ? 200 : 200 + Math.max(0, now - playsFrom), commands: () => h.responses.length > 0 ? [] : commands }) });
        // It stopped 30 ms further along than the phone.
        const player = new PacedPlayer(h.clock, 200.03, false);
        player.lead = lead;
        player.state = { ...PLAYING, paused: true };
        h.remote.attachPlayer(player);
        h.remote.setVisible(true);
        await h.clock.advance(2_000);
        playsFrom = h.clock.now() / 1000 + 0.9;
        commands = [{ ...command("play", "play", "go"), sessionId: "session-1", position: 200, executeAtMs: playsFrom * 1000 }];
        player.state = { ...player.state, subtitleTrackId: "file:1:subtitle:1" };
        player.emit();
        await h.clock.advance(3_000);
        assert.equal(player.starts.length, 1);
        within(player.starts[0]!.at, playsFrom + 0.03, 0.002);
        assert.deepEqual(player.parks, []);
        within(player.position, 200 + player.seconds - playsFrom, 0.002);
        assert.deepEqual(h.responses.map(response => response.result), ["applied"]);
        h.destroy();
    }
});

test("a group's Play with less notice than this TV needs still ends in step", async () => {
    let commands: readonly RemoteCommand[] = [], playsFrom: number | undefined;
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { paused: () => playsFrom === undefined, position: now => playsFrom === undefined ? 200 : 200 + Math.max(0, now - playsFrom), commands: () => h.responses.length > 0 ? [] : commands }) });
    const player = new PacedPlayer(h.clock, 200, false);
    player.lead = 0.63;
    player.state = { ...PLAYING, paused: true };
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(2_000);
    playsFrom = h.clock.now() / 1000 + 0.5;
    commands = [{ ...command("play", "play", "go"), sessionId: "session-1", position: 200, executeAtMs: playsFrom * 1000 }];
    player.state = { ...player.state, subtitleTrackId: "file:1:subtitle:1" };
    player.emit();
    await h.clock.advance(4_000);
    assert.equal(player.parks.length, 1, "it waits a little further along");
    within(player.position, 200 + player.seconds - playsFrom, 0.002);
    assert.deepEqual(h.responses.map(response => response.result), ["applied"]);
    h.destroy();
});

test("a TV does not seek for a leader it cannot or need not match", async () => {
    for (const [label, value, state] of [
        ["it leads", grouped(100, 1_000, { leads: true }), PLAYING],
        ["the leader is paused", grouped(100, 1_000, { paused: true }), PLAYING],
        ["the viewer paused here", grouped(100, 1_000), { ...PLAYING, paused: true }],
        ["another version", grouped(100, 1_000, { fileId: "file-2" }), PLAYING],
        ["a control is under way", grouped(100, 1_000, { commands: [{ ...command("pause", "pause", "p"), sessionId: "session-1", executeAtMs: 9_000 }] }), PLAYING],
    ] as const) {
        const h = rig();
        h.player.state = state;
        h.player.screen = { position: 10, isRolling: !state.paused, isReady: true, lead: 0.33 };
        h.setSyncSnapshot(value);
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await h.clock.advance(3_000);
        assert.deepEqual([h.player.controls, h.player.moves], [[], []], label);
        h.destroy();
    }
});

test("the TV is named by its series, not its model code", () => {
    assert.deepEqual(["QA77S95CAWXXY", "QN65QN90BAFXZA", "UN55TU7000FXZA", "QE55LS03BAUXXU", "Samsung TV", "Kitchen", ""].map(remoteDeviceName),
        ["Samsung S95C", "Samsung QN90B", "Samsung TU7000", "Samsung LS03B", "Samsung TV", "Kitchen Samsung TV", "Samsung TV"]);
});

test("a stall of 0.2 seconds is news to a group, and not to a TV on its own", async () => {
    for (const [value, extra] of [[grouped(10, 1_000, { leads: true }), 1], [snapshot([], 2, 1_000), 0]] as const) {
        const h = rig();
        h.player.state = PLAYING;
        h.setSyncSnapshot(value);
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        const before = h.syncs.length;
        h.player.state = { ...PLAYING, positionSeconds: 9.8 };
        h.player.emit();
        await settle();
        assert.equal(h.syncs.length - before, extra);
        h.destroy();
    }
});

test("a server without groups cannot start the next episode here", async () => {
    let opens = 0;
    const h = rig({ features: ["remote_devices_v1", "playback_launch_v1", "playback_move_v1"], open: () => { opens++; } });
    h.setSyncSnapshot(snapshot([command("restore", "next", "next-1")]));
    h.remote.setVisible(true);
    await settle();
    assert.deepEqual(h.responses.map(response => response.result), ["failed"]);
    assert.equal(opens, 0);
    h.destroy();
});

test("a shared pause that comes during a seek waits for it instead of being missed", async () => {
    for (const [free, results, controls] of [[true, ["applied"], ["pause"]], [false, [], []]] as const) {
        const h = rig();
        h.player.state = { ...PLAYING, busy: true };
        h.setSyncSnapshot(snapshot([{ ...command("pause", "pause", "mid-seek"), sessionId: "session-1", expiresAtMs: 16_000 }]));
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        assert.equal(h.player.controls.length, 0);
        if (free) { h.player.state = PLAYING; h.player.emit(); await settle(); }
        else await h.clock.advance(15_000);
        assert.deepEqual(h.player.controls.map(control => control.name), controls);
        assert.deepEqual(h.responses.map(response => response.result), results);
        h.destroy();
        assert.equal(h.clock.scheduled, 0);
    }
});

test("a leading TV that stalls keeps reporting, and a TV on its own does not", async () => {
    for (const leads of [true, false]) {
        const value = leads ? grouped(10, 1_000, { leads: true }) : snapshot([], 2, 1_000);
        const h = rig();
        h.player.state = PLAYING;
        h.setSyncSnapshot(value);
        h.remote.attachPlayer(h.player);
        h.remote.setVisible(true);
        await settle();
        let sent = 0;
        for (let turn = 0; turn < 4; turn++) {
            const before = h.syncs.length;
            await h.clock.advance(500);
            sent += h.syncs.length > before ? 1 : 0;
            if (leads) h.setSyncSnapshot(grouped(10, h.clock.now(), { leads: true }));
            await settle();
        }
        assert.equal(sent, leads ? 4 : 0);
        h.destroy();
        assert.equal(h.clock.scheduled, 0);
    }
});

test("a group seek in a title of unknown length waits ahead like any other", async () => {
    let commands: readonly RemoteCommand[] = [];
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: now => now + 99, commands: () => h.responses.length > 0 ? [] : commands }) });
    const player = new PacedPlayer(h.clock, 100);
    player.state = { ...PLAYING, durationSeconds: 0 };
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(6_000);
    commands = [{ ...command("seek", "seek", "jump"), sessionId: "session-1", position: 600, executeAtMs: h.clock.now() + 500 }];
    player.state = { ...player.state, subtitleTrackId: "file:1:subtitle:1" };
    player.emit();
    await h.clock.advance(700);
    assert.deepEqual(player.parks, [601.5]);
    assert.equal(h.responses[0]?.position, 600);
    h.destroy();
});

test("a TV does not stop for the last two seconds of a title", async () => {
    const h: Rig = rig({ roundTripMs: 40, answerAtOnce: together(() => h, { position: now => now + 7_197 }) });
    const player = new PacedPlayer(h.clock, 7_190);
    h.remote.attachPlayer(player);
    h.remote.setVisible(true);
    await h.clock.advance(5_000);
    assert.deepEqual(player.parks, []);
    h.destroy();
});

test("a stalled leader still hears a server that takes longer to answer than its own beat", async () => {
    const h = rig({ roundTripMs: 700, answerAtOnce: () => grouped(10, 1_000, { leads: true }) });
    h.player.state = PLAYING;
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await h.clock.advance(20_000);
    assert.ok(h.answered.length >= 10, `${h.answered.length} answers in 20 s`);
    h.destroy();
});

test("a leader in step sends nothing on its beat", async () => {
    const h = rig();
    h.player.state = PLAYING;
    h.setSyncSnapshot(grouped(10, 1_000, { leads: true }));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    const before = h.syncs.length;
    for (let beat = 1; beat <= 8; beat++) {
        h.player.state = { ...PLAYING, positionSeconds: 10 + beat / 2 };
        await h.clock.advance(500);
    }
    assert.equal(h.syncs.length, before);
    h.destroy();
});

test("an answer from before the TV was hidden does not run its command after the TV returns", async () => {
    let opens = 0;
    const h = rig({ open: () => { opens++; } });
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    assert.equal(h.syncs.at(-1)?.wait_ms, 0);
    h.remote.setVisible(false);
    h.remote.setVisible(true);
    await settle();
    h.polls[0]!(snapshot([command("start", "launch", "withdrawn-meanwhile")]));
    await settle();
    assert.equal(opens, 0);
    assert.equal(h.syncs.length, 2, "the TV asks again when it returns");
    h.destroy();
});

test("an answer that arrives after the server refused the TV does not run its command", async () => {
    let opens = 0;
    let refuse: (error: unknown) => void = () => undefined;
    const h = rig({ open: () => { opens++; }, holdResponse: new Promise((_resolve, reject) => { refuse = reject; }) });
    h.setSyncSnapshot(snapshot([command("offer", "launch", "offer-1")]));
    h.remote.attachPlayer(h.player);
    h.remote.setVisible(true);
    await settle();
    h.player.state = PLAYING;
    h.player.emit();
    await settle();
    h.player.state = undefined;
    assert.equal(h.syncs.at(-1)?.wait_ms, 0, "news goes in a request that does not wait");
    refuse(httpError(403));
    await settle();
    h.polls.at(-1)!(snapshot([command("start", "launch", "too-late")], 2, 1_100));
    await settle();
    assert.equal(opens, 0);
    h.destroy();
});
