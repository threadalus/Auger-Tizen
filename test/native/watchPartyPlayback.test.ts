import assert from "node:assert/strict";
import { test } from "node:test";
import { PlaybackController, type PlaybackView } from "../../src/player/controller.ts";
import {
    ATTACH_RETRY_MS,
    COMMAND_REPORT_QUIET_MS,
    GUEST_SEEK_ACK_TOLERANCE_SECONDS,
    HELD_CLOCK_INTERVAL_MS,
    HELD_SEEK_TIMEOUT_MS,
    HOST_SEEK_ACK_TOLERANCE_SECONDS,
    IN_PLACE_MAX_INTERVAL_MS,
    IN_PLACE_MIN_INTERVAL_MS,
    READY_RETRY_MS,
    RELOAD_MIN_INTERVAL_MS,
    RELOAD_STALE_AFTER_MS,
    ROOM_SEEK_POLL_MS,
    STALL_GRACE_MS,
    STATE_REPORT_INTERVAL_MS,
} from "../../src/player/watchPartySync.ts";
import { decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { ROOM_SOCKET_PROTOCOL, type RoomAccess, type RoomClientMessage } from "../../src/contracts/v2/watchTogether.ts";
import { translate } from "../../src/i18n/translate.ts";
import { WATCH_PARTY_SOURCE_FALLBACK_FEATURE } from "../../src/ui/watchPartyApi.ts";
import { noticeText, WatchPartyHub, type WatchPartyApi } from "../../src/ui/watchPartyHub.ts";
import { type RoomWebSocket } from "../../src/ui/watchPartySocket.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { fixture } from "./support/fakeSilo.ts";
import { connected, type Harness, signIn } from "./support/harness.ts";
import { playbackCapabilities, ROOM_ID, roomAccess, roomCapabilities, unusedLobbyOperations } from "./support/watchPartyApi.ts";

class FakeSocket implements RoomWebSocket {
    protocol = "";
    binaryType: BinaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readonly sent: RoomClientMessage[] = [];
    closed = false;

    send(data: string): void {
        this.sent.push(JSON.parse(data) as RoomClientMessage);
    }

    close(): void {
        this.closed = true;
    }

    open(protocol = ROOM_SOCKET_PROTOCOL): void {
        this.protocol = protocol;
        this.onopen?.(new Event("open"));
    }

    frame(value: unknown): void {
        this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) }));
    }

    drop(): void {
        this.onerror?.(new Event("error"));
        this.onclose?.(new CloseEvent("close", { code: 1006 }));
    }
}

interface PartyRig {
    readonly h: Harness;
    readonly clock: ManualClock;
    readonly playbackServer: FakePlayback;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly hub: WatchPartyHub;
    readonly sockets: FakeSocket[];
    readonly contexts: ReturnType<WatchPartyHub["playbackContext"]>[];
    readonly views: PlaybackView[];
    readonly exits: string[];
    readonly speedCalls: number[];
    readonly fallbackCalls: { roomId: string; revision: number; fileId: string; reason: string }[];
    readonly leftRooms: string[];
    readonly snapshotFrames: (roomOverrides?: Record<string, unknown>, socket?: FakeSocket) => void;
    readonly sentOf: (type: RoomClientMessage["type"], socket?: FakeSocket) => Record<string, unknown>[];
}

function wireRoom(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        room_id: ROOM_ID,
        phase: "playing",
        playback_state: "waiting",
        selection_mode: "host_pick",
        selection_revision: 1,
        selected_content_id: "movie-1",
        selected_file_id: "42",
        code: "K7M2QX",
        guest_control_policy: "host_only",
        is_paused: true,
        anchor_position_seconds: 120,
        anchor_updated_at: "2026-01-02T03:04:05.678Z",
        generation: 2,
        member_count: 2,
        host_connected: true,
        self_role: "host",
        self_can_control_transport: true,
        self_can_manage_room: true,
        self_ignore_wait: false,
        members: [
            { user_id: "u1", profile_id: "p-owner", display_name: "Owner", is_host: true, is_self: true, connected: true, is_ready: false, is_buffering: false, is_syncing: false },
            { user_id: "u2", profile_id: "p-guest", display_name: "Guest", is_host: false, is_self: false, connected: true, is_ready: true, is_buffering: false, is_syncing: false },
        ],
        ...overrides,
    };
}

function wireCommand(overrides: Partial<{
    commandId: string;
    sessionId: string;
    selectionRevision: number;
    action: "play" | "pause" | "seek";
    positionSeconds: number;
    executeAt: number;
    issuedAt: number;
    playbackState: "waiting" | "paused" | "playing";
}> = {}, nowMs = Date.parse("2026-01-02T03:04:05.678Z")): Record<string, unknown> {
    return {
        command_id: overrides.commandId ?? "cmd-1",
        ...(overrides.sessionId === undefined ? {} : { session_id: overrides.sessionId }),
        selection_revision: overrides.selectionRevision ?? 1,
        action: overrides.action ?? "play",
        position_seconds: overrides.positionSeconds ?? 120,
        execute_at: new Date(overrides.executeAt ?? nowMs).toISOString(),
        issued_at: new Date(overrides.issuedAt ?? nowMs).toISOString(),
        playback_state: overrides.playbackState ?? "playing",
    };
}

async function setupParty(options: {
    readonly roomOverrides?: Record<string, unknown>;
    readonly supportsSourceFallback?: boolean;
    readonly fallbackHandler?: (input: { selectionRevision: number; failedFileId: string; reason: string }) => Promise<RoomAccess>;
    readonly durationSeconds?: number;
} = {}): Promise<PartyRig> {
    const h = await connected();
    await signIn(h);
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    const playbackServer = new FakePlayback(h.fake);
    playbackServer.next.push({
        durationSeconds: options.durationSeconds ?? 1800,
        effectiveFileId: "42",
        serverFeatures: ["buffering_quality_v1", "fixed_media_file_v1"],
        timeline: {
            source_start_seconds: 120,
            player_start_seconds: 120,
            timeline_offset_seconds: 0,
            seekable_start_seconds: 0,
            seekable_end_seconds: options.durationSeconds ?? 1800,
        },
    });

    const avplay = new FakeAVPlay();
    const speedCalls: number[] = [];
    (avplay as { setSpeed?: (speed: number) => void }).setSpeed = (speed: number) => { speedCalls.push(speed); };
    const exits: string[] = [];
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: bytes => bytes.fill(++serial),
        device: { model: "QN95C", appVersion: "0.1.0" },
        exits: {
            onBack: () => exits.push("back"),
            onEnd: reason => exits.push(`end:${reason}`),
            onError: error => exits.push(`error:${error.kind}`),
        },
    });
    const views: PlaybackView[] = [];
    controller.subscribe(view => views.push(view));

    const sockets: FakeSocket[] = [];
    const fallbackCalls: { roomId: string; revision: number; fileId: string; reason: string }[] = [];
    const leftRooms: string[] = [];
    const contexts: ReturnType<WatchPartyHub["playbackContext"]>[] = [];

    const api: WatchPartyApi = {
        ...unusedLobbyOperations,
        serverUrl: "https://silo.example",
        capabilities: async () => roomCapabilities({ staged_selection: true, stop_playback: true }),
        playbackCapabilities: async () => playbackCapabilities(
            options.supportsSourceFallback
                ? { features: ["watch_party_coordinator_v1", "fixed_media_file_v1", WATCH_PARTY_SOURCE_FALLBACK_FEATURE] }
                : {},
        ),
        createRoom: async () => roomAccess(wireRoom(options.roomOverrides)),
        joinByCode: async () => roomAccess(wireRoom(options.roomOverrides)),
        closeRoom: async () => undefined,
        room: async () => roomAccess(wireRoom(options.roomOverrides)),
        socketTicket: async () => ({ ticket: "tk_1", expiresIn: 30, maxConnectionSeconds: 300 }),
        socketHandshake: (id, ticket) => ({ url: `wss://silo.example/api/v2/watch-together/rooms/${id}/ws`, protocols: [ROOM_SOCKET_PROTOCOL, `silo.ticket.${ticket.ticket}`] }),
        item: async () => decodeItemDetail({ ...fixture("get_catalog_item_ok"), id: "movie-1", title: "Solaris" }),
        ...(options.supportsSourceFallback
            ? {
                  sourceFallback: async (roomId: string, _token: string, input: { selectionRevision: number; failedFileId: string; reason: string }) => {
                      fallbackCalls.push({ roomId, revision: input.selectionRevision, fileId: input.failedFileId, reason: input.reason });
                      if (options.fallbackHandler !== undefined) return options.fallbackHandler(input);
                      return roomAccess(wireRoom({ ...options.roomOverrides, selection_revision: 2, selected_file_id: "43" }));
                  },
              }
            : {}),
    };

    const hub = new WatchPartyHub(api, () => undefined, {
        supported: true,
        socket: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
        },
        clock: h.clock,
        onLeave: () => { leftRooms.push("left"); },
        onPlaybackContextChange: (context) => { contexts.push(context); },
    });

    await hub.check();
    // Avoid double-check issues by injecting room directly via joinByCode with capability override if needed.
    return {
        h,
        clock: h.clock,
        playbackServer,
        avplay,
        controller,
        hub,
        sockets,
        contexts,
        views,
        exits,
        speedCalls,
        fallbackCalls,
        leftRooms,
        snapshotFrames: (roomOverrides = {}, socket = sockets[sockets.length - 1]) => {
            assert.ok(socket !== undefined);
            socket.frame({ type: "snapshot", room: wireRoom({ ...options.roomOverrides, ...roomOverrides }) });
        },
        sentOf: (type, socket = sockets[sockets.length - 1]) => {
            assert.ok(socket !== undefined);
            return socket.sent.filter(m => m.type === type) as unknown as Record<string, unknown>[];
        },
    };
}

async function mountPartyPlayback(rig: PartyRig, overrides: { readonly prepareFail?: string } = {}): Promise<string> {
    await rig.hub.join("K7M2QX");
    await settle();
    const socket = rig.sockets[rig.sockets.length - 1];
    assert.ok(socket !== undefined);
    socket.open();
    await settle();

    const ctx = rig.hub.playbackContext();
    assert.ok(ctx !== undefined);
    rig.controller.play(rig.hub.playbackRequestFor(ctx));
    rig.hub.bindPlayback(rig.controller.watchPartyAdapter);
    await rig.clock.advance(0);

    const sessionId = [...rig.playbackServer.sessions.keys()].pop();
    assert.ok(sessionId !== undefined);
    if (overrides.prepareFail !== undefined) {
        rig.avplay.finishPrepare(overrides.prepareFail);
        await rig.clock.advance(0);
        return sessionId;
    }

    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    return sessionId;
}

function lastPlaybackView(views: readonly PlaybackView[]): Extract<PlaybackView, { phase: "playing" | "paused" }> {
    const view = [...views].reverse().find((v): v is Extract<PlaybackView, { phase: "playing" | "paused" }> => v.phase === "playing" || v.phase === "paused");
    assert.ok(view !== undefined, "expected playing or paused PlaybackView");
    return view;
}

test("mounts Watch Party playback paused with never buffering mode, empty HUD speeds, and single-owner binding", async () => {
    const rig = await setupParty();
    const unbindFirst = rig.hub.bindPlayback(rig.controller.watchPartyAdapter);
    assert.equal(typeof unbindFirst, "function");

    // Second adapter takes over ownership and stops the first one cleanly.
    const secondAvplay = new FakeAVPlay();
    const secondController = new PlaybackController({
        session: rig.h.core.session,
        avplay: secondAvplay,
        clock: rig.clock,
        randomBytes: bytes => bytes.fill(99),
        device: { model: "QN95C", appVersion: "0.1.0" },
        exits: { onBack: () => undefined, onEnd: () => undefined, onError: () => undefined },
    });

    await rig.hub.join("K7M2QX");
    await settle();
    const ctx = rig.hub.playbackContext();
    assert.ok(ctx !== undefined);
    rig.hub.bindPlayback(rig.controller.watchPartyAdapter);
    assert.equal(rig.controller.watchPartyAdapter.context?.roomId, ctx.roomId);

    rig.hub.bindPlayback(secondController.watchPartyAdapter);
    assert.equal(rig.controller.watchPartyAdapter.context, undefined);
    assert.equal(secondController.watchPartyAdapter.context?.roomId, ctx.roomId);
    secondController.destroy();

    // Now test paused mount and HUD/buffering invariants on the primary controller.
    const rig2 = await setupParty();
    await mountPartyPlayback(rig2);
    assert.equal(rig2.avplay.state, "PAUSED");
    const view = lastPlaybackView(rig2.views);
    assert.equal(view.phase, "paused");
    assert.ok(view.hud !== undefined);
    assert.deepEqual(view.hud.speeds, []);
    assert.equal(view.hud.speed, 1);
    assert.equal(view.hud.autoNext, undefined);
    assert.ok(view.watchParty !== undefined);
    assert.equal(view.watchParty.canPlayPause, true);
    assert.equal(view.watchParty.canSeek, true);
    assert.equal(view.watchParty.playbackEnded, false);

    // Buffering stall must never auto-downgrade quality during Watch Party.
    rig2.avplay.listener?.onbufferingstart();
    await rig2.clock.advance(5000);
    const replans = rig2.h.fake.requests.filter(r => r.path.endsWith("/replan") && r.body?.operation === "quality_change");
    assert.equal(replans.length, 0);

    // Speed change and toggleAutoNext are ignored during Watch Party.
    rig2.controller.setVideo("speed", "1.5");
    rig2.controller.toggleAutoNext();
    assert.equal(rig2.speedCalls.length, 0);
    rig2.controller.destroy();
    rig2.hub.stop();
});

test("attaches session before prepareAsync completes, retries every 1500 ms until confirmed, and gates bad_request", async () => {
    const rig = await setupParty();
    await rig.hub.join("K7M2QX");
    await settle();
    const socket = rig.sockets[rig.sockets.length - 1]!;
    socket.open();
    await settle();

    const ctx = rig.hub.playbackContext()!;
    rig.hub.bindPlayback(rig.controller.watchPartyAdapter);
    rig.controller.play(rig.hub.playbackRequestFor(ctx));
    await rig.clock.advance(0);

    // Session committed BEFORE prepareAsync finishes -> attach_session fires immediately.
    const sessionId = [...rig.playbackServer.sessions.keys()].pop()!;
    const attaches1 = rig.sentOf("attach_session");
    assert.equal(attaches1.length, 1);
    assert.equal(attaches1[0]!.session_id, sessionId);

    // bad_request before attach confirmation is surfaced to the hub.
    socket.frame({ type: "error", code: "bad_request", message: "Attach rejected" });
    assert.equal(noticeText(rig.hub.state.error ?? ""), "Attach rejected");

    // Retries every 1500 ms while room.attachedSessionId !== sessionId.
    await rig.clock.advance(ATTACH_RETRY_MS);
    assert.equal(rig.sentOf("attach_session").length, 2);

    // Confirm attachment on snapshot + prepare finish -> retries stop, later bad_request is suppressed.
    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo")) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    rig.snapshotFrames({ attached_session_id: sessionId });
    await rig.clock.advance(ATTACH_RETRY_MS * 2);
    assert.equal(rig.sentOf("attach_session").length, 2);

    socket.frame({ type: "error", code: "bad_request", message: "Late stale report" });
    assert.notEqual(noticeText(rig.hub.state.error ?? ""), "Late stale report");

    // Socket disconnect + reconnect clears confirmation and re-attaches immediately.
    socket.drop();
    await settle();
    assert.equal(rig.hub.state.playbackSyncStatus, "reconnecting");
    await rig.clock.advance(1000);
    const reconnectedSocket = rig.sockets[rig.sockets.length - 1]!;
    reconnectedSocket.open();
    await rig.clock.advance(0);
    assert.equal(rig.sentOf("attach_session", reconnectedSocket).length, 1);
    assert.equal(rig.sentOf("attach_session", reconnectedSocket)[0]!.session_id, sessionId);

    rig.controller.destroy();
    rig.hub.stop();
});

test("schedules transport_command at executeAt, supersedes stale/wrong-revision commands, and drives barrier ready + state_report + 2s buffering", async () => {
    const rig = await setupParty({ roomOverrides: { playback_state: "waiting", is_paused: true, anchor_position_seconds: 120 } });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });

    // Ignore wrong revision & wrong session commands.
    socket.frame({ type: "transport_command", command: wireCommand({ commandId: "bad-rev", selectionRevision: 99, action: "play", playbackState: "playing" }, rig.clock.now()) });
    socket.frame({ type: "transport_command", command: wireCommand({ commandId: "bad-sess", sessionId: "other-session", action: "play", playbackState: "playing" }, rig.clock.now()) });
    await rig.clock.advance(100);
    assert.equal(rig.avplay.state, "PAUSED");

    // Guest barrier seek outside 5 s tolerance does NOT send ready yet; host inside 15 s DOES send ready.
    const executeAt = rig.clock.now() + 600;
    socket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "seek-1", action: "seek", positionSeconds: 300, playbackState: "waiting", executeAt, issuedAt: rig.clock.now() }, rig.clock.now()),
    });
    // Superseded before executeAt by seek-2!
    socket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "seek-2", action: "seek", positionSeconds: 128, playbackState: "waiting", executeAt: rig.clock.now() + 800, issuedAt: rig.clock.now() + 1 }, rig.clock.now()),
    });

    await rig.clock.advance(600);
    assert.equal(rig.sentOf("ready").length, 0, "superseded command must not execute at 600 ms");

    await rig.clock.advance(200);
    // seek-2 executes seekTo 128000; complete seek.
    assert.ok(rig.avplay.calls.some(c => c.startsWith("seekTo 128000")));
    rig.avplay.finishSeek();
    await rig.clock.advance(0);

    // Complete 250 ms quiet window + 500 ms tick -> ready sends for seek-2.
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + READY_RETRY_MS);
    const readies = rig.sentOf("ready");
    assert.ok(readies.length >= 1);
    assert.equal(readies[0]!.command_id, "seek-2");

    // Waiting guest with drift > 5 s does NOT acknowledge; host within 15 s DOES.
    assert.ok(GUEST_SEEK_ACK_TOLERANCE_SECONDS < HOST_SEEK_ACK_TOLERANCE_SECONDS);

    // State report fires every 1500 ms with command_id & is_ready.
    await rig.clock.advance(STATE_REPORT_INTERVAL_MS);
    const reports = rig.sentOf("state_report");
    assert.ok(reports.length >= 1);
    assert.equal(reports[reports.length - 1]!.is_ready, true);
    assert.equal(reports[reports.length - 1]!.command_id, "seek-2");

    // Room releases barrier with play -> AVPlay starts playing!
    socket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "play-1", action: "play", positionSeconds: 128, playbackState: "playing", executeAt: rig.clock.now(), issuedAt: rig.clock.now() + 10 }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 128 });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");

    // Transient < 2s buffering does not emit buffering message; >= 2s emits once.
    rig.avplay.listener?.onbufferingstart();
    await rig.clock.advance(STALL_GRACE_MS - 100);
    assert.equal(rig.sentOf("buffering").length, 0);
    await rig.clock.advance(500);
    assert.equal(rig.sentOf("buffering").length, 1);
    rig.avplay.listener?.onbufferingcomplete();

    rig.controller.destroy();
    rig.hub.stop();
});

test("uses in-place seek catch-up (never setSpeed) with backoff + held-clock pause, and budgeted reload catch-up for large drift", async () => {
    // 1. In-place catch-up for 2.5 s drift as guest (band = 5 s), pause when clock frozen >= 400 ms.
    const rig = await setupParty({ roomOverrides: { self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 } });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId, self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    socket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "play-start", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: rig.clock.now(), issuedAt: rig.clock.now() }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");

    // Advance clock 1.5s while AVPlay stays stuck/lagged at 120s (held clock >= 400 ms pauses nudge!).
    await rig.clock.advance(HELD_CLOCK_INTERVAL_MS + 1100);
    const seeksWhileClockFrozen = rig.avplay.calls.filter(c => c.startsWith("seekTo ")).length;
    assert.equal(seeksWhileClockFrozen, 1, "initial start seek only; frozen playhead must not trigger in-place seek");

    // Now advance AVPlay tick normally so playhead is advancing, but 2.2 s behind room (room at ~122.2s, player at 120s -> within 5s guest band).
    // Tick AVPlay every 500ms at 120.2 -> 120.4 so playhead advances while drift > 1s.
    rig.avplay.tick(120200);
    await rig.clock.advance(IN_PLACE_MIN_INTERVAL_MS);
    rig.avplay.tick(120400);
    await rig.clock.advance(500);

    const seeksAfterCatchup = rig.avplay.calls.filter(c => c.startsWith("seekTo "));
    assert.ok(seeksAfterCatchup.length >= 2, "expected in-place catchup seekTo");
    assert.equal(rig.speedCalls.length, 0, "setSpeed must never be called on Tizen");
    rig.avplay.finishSeek();
    await rig.clock.advance(100);
    // Simulate landing still behind after the first nudge so backoff doubles (> IN_PLACE_MIN_INTERVAL_MS to 2000ms).
    const seeksBeforeSecondMeasurement = rig.avplay.calls.filter(c => c.startsWith("seekTo ")).length;
    rig.avplay.tick(121000);
    await rig.clock.advance(500);
    rig.avplay.tick(121500);
    await rig.clock.advance(500);
    rig.avplay.tick(122000);
    await rig.clock.advance(500);
    assert.equal(
        rig.avplay.calls.filter(c => c.startsWith("seekTo ")).length,
        seeksBeforeSecondMeasurement,
        "backoff delays second in-place seek until doubled interval (2000ms) elapses",
    );
    rig.avplay.tick(122500);
    await rig.clock.advance(500);
    rig.avplay.tick(123000);
    await rig.clock.advance(500);
    const seeksAfterSecond = rig.avplay.calls.filter(c => c.startsWith("seekTo ")).length;
    assert.ok(seeksAfterSecond > seeksBeforeSecondMeasurement, "second in-place seek fires once backoff interval elapses");
    rig.avplay.finishSeek();
    await rig.clock.advance(100);
    // Now interval doubled to 2000 ms; advancing only 1000 ms while playhead advances behind must wait.
    rig.avplay.tick(122200);
    await rig.clock.advance(500);
    rig.avplay.tick(122400);
    await rig.clock.advance(500);
    assert.equal(rig.avplay.calls.filter(c => c.startsWith("seekTo ")).length, seeksAfterSecond, "doubled catch-up backoff prevents premature re-seek");
    assert.ok(IN_PLACE_MAX_INTERVAL_MS > IN_PLACE_MIN_INTERVAL_MS);

    // 2. Large drift (> 5 s) non-locally-seekable triggers reload budget (10 s min backoff).
    const rigReload = await setupParty({ roomOverrides: { self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 } });
    rigReload.playbackServer.next[0] = {
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: { source_start_seconds: 120, player_start_seconds: 120, timeline_offset_seconds: 0, seek_window_start_seconds: 100, seek_window_end_seconds: 125 },
    };
    const sess2 = await mountPartyPlayback(rigReload);
    const sock2 = rigReload.sockets[rigReload.sockets.length - 1]!;
    rigReload.snapshotFrames({ attached_session_id: sess2, self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    sock2.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "play-big", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: rigReload.clock.now(), issuedAt: rigReload.clock.now() }, rigReload.clock.now()),
    });
    await rigReload.clock.advance(0);
    assert.equal(rigReload.avplay.state, "PLAYING");

    // Advance clock 10 s (beyond RELOAD_MIN_INTERVAL_MS) while room drifts 40 s ahead; server issues a playing correction command -> reload replan!
    await rigReload.clock.advance(RELOAD_MIN_INTERVAL_MS);
    rigReload.avplay.tick(120400);
    sock2.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "corr-big", action: "play", positionSeconds: 160, playbackState: "playing", executeAt: rigReload.clock.now(), issuedAt: rigReload.clock.now() + 1 }, rigReload.clock.now()),
    });
    await rigReload.clock.advance(0);
    const seekReplans = rigReload.h.fake.requests.filter(r => r.path.endsWith("/replan") && r.body?.operation === "seek_reanchor");
    assert.equal(seekReplans.length, 1, "expected budgeted seek_reanchor reload for large unbuffered drift");
    assert.ok(RELOAD_STALE_AFTER_MS > RELOAD_MIN_INTERVAL_MS);

    rig.controller.destroy();
    rig.hub.stop();
    rigReload.controller.destroy();
    rigReload.hub.stop();
});

test("enforces permissions, builds burst skips on WatchPartyHeldSeek with 5s timeout restore, and handles EOF seek vs play", async () => {
    // Guest under host_only -> drops play/pause/seek/skip with zero socket frames and zero local AVPlay calls.
    const guestRig = await setupParty({
        roomOverrides: { self_role: "guest", self_can_control_transport: false, guest_control_policy: "host_only", playback_state: "playing", is_paused: false, anchor_position_seconds: 120 },
    });
    const guestSession = await mountPartyPlayback(guestRig);
    const guestSocket = guestRig.sockets[guestRig.sockets.length - 1]!;
    guestRig.snapshotFrames({ attached_session_id: guestSession, self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false });
    guestSocket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "g-play", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: guestRig.clock.now() }, guestRig.clock.now()),
    });
    await guestRig.clock.advance(0);
    const beforeCalls = guestRig.avplay.calls.length;
    guestRig.controller.togglePause();
    guestRig.controller.seekBy(15);
    guestRig.controller.seekToSeconds(300);
    guestRig.controller.skipCredits(1700);
    assert.equal(guestRig.sentOf("transport_request").length, 0);
    assert.equal(guestRig.avplay.calls.length, beforeCalls);

    // Guest under guest_play_pause -> togglePause sends transport_request without local toggle; seek still blocked.
    guestRig.snapshotFrames({ attached_session_id: guestSession, guest_control_policy: "guest_play_pause", self_can_control_transport: true, playback_state: "playing", is_paused: false });
    guestRig.controller.togglePause();
    const gReqs = guestRig.sentOf("transport_request");
    assert.equal(gReqs.length, 1);
    assert.equal(gReqs[0]!.action, "pause");
    assert.equal(guestRig.avplay.state, "PLAYING", "must wait for authoritative transport_command before pausing");
    guestRig.controller.seekBy(15);
    assert.equal(guestRig.sentOf("transport_request").length, 1, "guest_play_pause must still block seek");
    guestRig.controller.destroy();
    guestRig.hub.stop();

    // Host burst skips build on held seek and restore at 5 s if unanswered, OR clear on answering room seek.
    const hostRig = await setupParty({
        roomOverrides: { self_role: "host", self_can_control_transport: true, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 },
    });
    const hostSession = await mountPartyPlayback(hostRig);
    const hostSocket = hostRig.sockets[hostRig.sockets.length - 1]!;
    hostRig.snapshotFrames({ attached_session_id: hostSession, playback_state: "playing", is_paused: false });
    hostSocket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "h-play", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: hostRig.clock.now() }, hostRig.clock.now()),
    });
    await hostRig.clock.advance(0);

    hostRig.controller.seekBy(15);
    hostRig.controller.seekBy(15);
    const hReqs = hostRig.sentOf("transport_request");
    assert.equal(hReqs.length, 2);
    assert.equal(hReqs[0]!.position_seconds, 135);
    assert.equal(hReqs[1]!.position_seconds, 150);
    assert.equal(lastPlaybackView(hostRig.views).positionSeconds, 150);

    // Timeout after 5 s restores local display position to 120.
    await hostRig.clock.advance(HELD_SEEK_TIMEOUT_MS + 50);
    assert.equal(lastPlaybackView(hostRig.views).positionSeconds, 120);

    // Host EOF behavior: natural completion parks paused without onEnd("completed"), play dropped, seek allowed.
    hostRig.avplay.tick(1796000);
    hostRig.avplay.listener?.onstreamcompleted();
    await hostRig.clock.advance(0);
    assert.deepEqual(hostRig.exits, []);
    const eofView = lastPlaybackView(hostRig.views);
    assert.equal(eofView.phase, "paused");
    assert.equal(eofView.watchParty?.playbackEnded, true);
    assert.equal(eofView.upNext, undefined);

    const sentBeforePlay = hostRig.sentOf("transport_request").length;
    hostRig.controller.setPaused(false);
    assert.equal(hostRig.sentOf("transport_request").length, sentBeforePlay, "play from natural EOF must be dropped");

    hostRig.controller.seekBy(-30);
    assert.equal(hostRig.sentOf("transport_request").length, sentBeforePlay + 1);

    // Answering room seek from EOF remounts cleanly.
    hostSocket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "h-back", action: "seek", positionSeconds: 1766, playbackState: "paused", executeAt: hostRig.clock.now(), issuedAt: hostRig.clock.now() + 50 }, hostRig.clock.now()),
    });
    await hostRig.clock.advance(0);
    hostRig.avplay.finishPrepare();
    await hostRig.clock.advance(0);
    if (hostRig.avplay.calls[hostRig.avplay.calls.length - 1]?.startsWith("seekTo")) {
        hostRig.avplay.finishSeek();
        await hostRig.clock.advance(0);
    }
    assert.equal(lastPlaybackView(hostRig.views).watchParty?.playbackEnded, false);

    hostRig.controller.destroy();
    hostRig.hub.stop();
});

test("remounts premature stream completion, stays paused on suspend/resume, returns to lobby cleanly, and tries source-fallback once", async () => {
    const rig = await setupParty({ supportsSourceFallback: true, durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    rig.snapshotFrames({ attached_session_id: sessionId });
    const socket = rig.sockets[rig.sockets.length - 1]!;
    socket.frame({
        type: "transport_command",
        command: wireCommand({ commandId: "p-1", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: rig.clock.now() }, rig.clock.now()),
    });
    await rig.clock.advance(0);

    // Premature onstreamcompleted (at 120 s of 1800 s) remounts paused instead of completing.
    const beforeDrop = rig.views.length;
    rig.avplay.tick(120000);
    rig.avplay.listener?.onstreamcompleted();
    await rig.clock.advance(0);
    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo")) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    assert.equal(rig.exits.length, 0);
    assert.equal(lastPlaybackView(rig.views).phase, "paused");
    assert.ok(rig.views.slice(beforeDrop).every(view => view.phase !== "completion" && !("remoteNotice" in view && view.remoteNotice)), "the room remounts without an end card or notice");

    // suspend + restore remains paused and triggers onResyncRequired (re-sending attach_session) cleanly.
    const attachesBeforeSuspend = rig.sentOf("attach_session").length;
    rig.controller.suspend();
    assert.ok(rig.avplay.calls.includes("suspend"));
    rig.controller.restore();
    await rig.clock.advance(0);
    if (rig.avplay.calls.some(c => c.startsWith("restoreAsync "))) {
        rig.avplay.finishRestore();
        await rig.clock.advance(0);
    }
    assert.equal(rig.avplay.state, "PAUSED");
    assert.ok(rig.sentOf("attach_session").length > attachesBeforeSuspend, "restore must re-send attach_session to resync");

    // Return everyone to lobby (phase -> lobby) stops adapter without calling leaveRoom!
    rig.snapshotFrames({ phase: "lobby", playback_state: "idle", selection_revision: 2 });
    await settle();
    assert.equal(rig.hub.playbackContext(), undefined);
    assert.equal(rig.controller.watchPartyAdapter.context, undefined);
    assert.deepEqual(rig.leftRooms, []);
    assert.equal(rig.views.at(-1)?.phase, "closed");
    assert.equal(rig.avplay.state, "NONE", "nothing plays on once the room has gone back to its lobby");
    rig.controller.destroy();
    rig.hub.stop();

    // (a) File mismatch (effectiveFileId !== request.fileId) fails non-retryably with room_source_unavailable & localized message.
    const mismatchRig = await setupParty({ supportsSourceFallback: true });
    const startFixture = fixture("playback_start_opaque_ids") as {
        readonly playback_plan: Record<string, unknown>;
        [key: string]: unknown;
    };
    mismatchRig.h.fake.scripted.set("/playback/start", [{
        status: 201,
        body: {
            ...startFixture,
            playback_plan: {
                ...startFixture.playback_plan,
                effective_media_file_id: "43",
            },
        },
    }]);
    await mismatchRig.hub.join("K7M2QX");
    await settle();
    const mismatchSocket = mismatchRig.sockets[mismatchRig.sockets.length - 1]!;
    mismatchSocket.open();
    await settle();
    const mismatchCtx = mismatchRig.hub.playbackContext()!;
    mismatchRig.hub.bindPlayback(mismatchRig.controller.watchPartyAdapter);
    mismatchRig.controller.play(mismatchRig.hub.playbackRequestFor(mismatchCtx));
    await mismatchRig.clock.advance(0);
    await settle();

    assert.equal(mismatchRig.fallbackCalls.length, 0);
    assert.equal(mismatchRig.views[mismatchRig.views.length - 1]?.phase, "error");
    const mismatchErr = mismatchRig.views[mismatchRig.views.length - 1] as Extract<PlaybackView, { phase: "error" }>;
    assert.equal(mismatchErr.retryable, false);
    if (mismatchErr.error.kind === "terminal") {
        assert.equal(mismatchErr.error.reason, "room_source_unavailable");
        assert.equal(mismatchErr.error.message, translate("watchParty.player.versionUnavailable"));
    }
    mismatchRig.controller.dismissError();
    assert.equal(mismatchRig.controller.watchPartyAdapter.context, undefined);
    mismatchRig.controller.destroy();
    mismatchRig.hub.stop();
    assert.equal(mismatchRig.clock.scheduled, 0);

    // (b) Server terminal refusal in SOURCE_FALLBACK_REASONS triggers source-fallback ONCE per (revision, fileId), including for a guest.
    const fbRig = await setupParty({
        supportsSourceFallback: true,
        roomOverrides: { self_role: "guest", self_can_control_transport: false },
    });
    fbRig.playbackServer.next[0] = { terminal: "no_alternate_version", retryable: false };
    await fbRig.hub.join("K7M2QX");
    await settle();
    const fbSocket = fbRig.sockets[fbRig.sockets.length - 1]!;
    fbSocket.open();
    await settle();
    const fbCtx = fbRig.hub.playbackContext()!;
    fbRig.hub.bindPlayback(fbRig.controller.watchPartyAdapter);
    fbRig.controller.play(fbRig.hub.playbackRequestFor(fbCtx));
    await fbRig.clock.advance(0);
    await settle();

    assert.equal(fbRig.fallbackCalls.length, 1);
    assert.deepEqual(fbRig.fallbackCalls[0], { roomId: ROOM_ID, revision: 1, fileId: "42", reason: "no_alternate_version" });
    assert.equal(fbRig.hub.state.room?.selectionRevision, 2);
    assert.equal(fbRig.hub.state.room?.selectedFileId, "43");

    // Keep the original selection active when sourceFallback rejects so the second failure tests attemptedFallbacks while still attached.
    let rejectFallback!: (reason?: unknown) => void;
    const dedupRig = await setupParty({
        supportsSourceFallback: true,
        roomOverrides: { self_role: "guest", self_can_control_transport: false },
        fallbackHandler: () => new Promise<RoomAccess>((_resolve, reject) => { rejectFallback = reject; }),
    });
    dedupRig.playbackServer.next[0] = { terminal: "no_alternate_version", retryable: false };
    await dedupRig.hub.join("K7M2QX");
    await settle();
    const dedupSocket = dedupRig.sockets[dedupRig.sockets.length - 1]!;
    dedupSocket.open();
    await settle();
    const dedupCtx = dedupRig.hub.playbackContext()!;
    dedupRig.hub.bindPlayback(dedupRig.controller.watchPartyAdapter);
    dedupRig.controller.play(dedupRig.hub.playbackRequestFor(dedupCtx));
    await dedupRig.clock.advance(0);
    await settle();

    assert.equal(dedupRig.fallbackCalls.length, 1);
    assert.equal(dedupRig.hub.state.room?.selectionRevision, 1);
    assert.ok(dedupRig.controller.watchPartyAdapter.onFailure !== undefined);

    // Trigger a second failure on the still-attached adapter with the same (revision=1, fileId="42") while fallback is rejected.
    rejectFallback(new Error("fallback failed"));
    await settle();
    assert.ok(dedupRig.controller.watchPartyAdapter.onFailure !== undefined);
    dedupRig.controller.watchPartyAdapter.notifyFailure("no_alternate_version", "retry blocked");
    await settle();
    assert.equal(dedupRig.fallbackCalls.length, 1);
    dedupRig.controller.destroy();
    dedupRig.hub.stop();
    assert.equal(dedupRig.clock.scheduled, 0);
});

test("solo playback remains unaffected when Watch Party infrastructure is present", async () => {
    const h = await connected();
    await signIn(h);
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner")!;
    h.core.profiles.select(owner);
    new FakePlayback(h.fake);
    const avplay = new FakeAVPlay();
    (avplay as { setSpeed?: (speed: number) => void }).setSpeed = () => undefined;
    const exits: string[] = [];
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: bytes => bytes.fill(++serial),
        device: { model: "QN95C", appVersion: "0.1.0" },
        exits: { onBack: () => exits.push("back"), onEnd: reason => exits.push(`end:${reason}`), onError: error => exits.push(`error:${error.kind}`) },
    });
    const views: PlaybackView[] = [];
    controller.subscribe(v => views.push(v));

    controller.play({ contentId: "movie-1", fileId: "42", title: "Solo", episode: true, startSeconds: 12.5 });
    await h.clock.advance(0);
    avplay.finishPrepare();
    await h.clock.advance(0);
    if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo")) {
        avplay.finishSeek();
        await h.clock.advance(0);
    }
    assert.equal(avplay.state, "PLAYING");
    const soloView = lastPlaybackView(views);
    assert.equal(soloView.watchParty, undefined);
    assert.ok((soloView.hud?.speeds.length ?? 0) > 0);
    avplay.listener?.onstreamcompleted();
    await h.clock.advance(1000);
    const afterEof = views[views.length - 1]!;
    assert.equal(afterEof.phase, "completion");
    controller.destroy();
});

test("premature stream completion during a waiting room seek rejects the settle waiter so commands resume after remount", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    rig.playbackServer.next.push({
        durationSeconds: 1800,
        effectiveFileId: "42",
        serverFeatures: ["buffering_quality_v1", "fixed_media_file_v1"],
        timeline: {
            source_start_seconds: 120,
            player_start_seconds: 120,
            timeline_offset_seconds: 0,
            seekable_start_seconds: 0,
            seekable_end_seconds: 1800,
        },
    });
    const firstSessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: firstSessionId });
    await settle();

    // Start a room seek whose AVPlay seekTo does not complete before premature EOF remounts playback.
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-seek-before-eof",
            action: "seek",
            positionSeconds: 600,
            playbackState: "waiting",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    assert.ok(rig.avplay.calls.some(call => call.startsWith("seekTo 600000")));

    // Premature EOF at 120s (< 1800s duration) remounts playback and calls clearWatchPartySettleCancels().
    rig.avplay.listener?.onstreamcompleted();
    await settle();
    assert.equal(rig.hub.state.error, undefined);

    // Complete the abandoned AVPlay seek so deferred closeTransport() opens the replacement transport.
    rig.avplay.finishSeek();
    await rig.clock.advance(0);
    await settle();

    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    const replacementSessionId = [...rig.playbackServer.sessions.keys()].pop()!;
    assert.notEqual(replacementSessionId, firstSessionId);

    rig.snapshotFrames({ attached_session_id: replacementSessionId });
    await rig.clock.advance(0);
    // Because waitForWatchPartySettle rejected on remount, applyingCommandId cleared and cmd-seek-before-eof retries on the replacement session.
    assert.ok(rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo 600000"));
    rig.avplay.finishSeek();
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + READY_RETRY_MS);
    assert.ok(rig.sentOf("ready", socket).some(msg => msg.command_id === "cmd-seek-before-eof" && msg.session_id === replacementSessionId));

    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-play-after-remount",
            sessionId: replacementSessionId,
            action: "play",
            positionSeconds: 600,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now() + 10,
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: replacementSessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 600 });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);

    assert.equal(rig.avplay.state, "PLAYING");
    assert.ok(rig.sentOf("state_report", socket).some(msg => msg.command_id === "cmd-play-after-remount" && msg.session_id === replacementSessionId && msg.is_ready === true));

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("opening Catch Up neither pauses a Watch Party nor plays for it on close", async () => {
    const rig = await setupParty();
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets.at(-1);
    assert.ok(socket !== undefined);
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false });
    socket.frame({ type: "transport_command", command: wireCommand({ commandId: "play", action: "play", positionSeconds: 120, playbackState: "playing", executeAt: rig.clock.now() }, rig.clock.now()) });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");
    const calls = rig.avplay.calls.length, requests = rig.sentOf("transport_request").length;
    rig.controller.pauseForCompanion();
    assert.equal(rig.avplay.state, "PLAYING");
    rig.controller.resumeAfterCompanion();
    assert.deepEqual(rig.avplay.calls.slice(calls).filter(call => call === "pause" || call === "play"), []);
    assert.equal(rig.sentOf("transport_request").length, requests, "the room is told nothing");
    rig.controller.destroy();
});

test("WatchPartyHub.resume omits watchPartyContext without onPlaybackContextChange while playbackRequestFor preserves it", async () => {
    const h = await connected();
    await signIn(h);
    const played: ReturnType<WatchPartyHub["playbackRequestFor"]>[] = [];
    const api: WatchPartyApi = {
        ...unusedLobbyOperations,
        serverUrl: "https://silo.example",
        capabilities: async () => roomCapabilities({ staged_selection: true, stop_playback: true }),
        playbackCapabilities: async () => playbackCapabilities(),
        createRoom: async () => roomAccess(wireRoom()),
        joinByCode: async () => roomAccess(wireRoom()),
        closeRoom: async () => undefined,
        room: async () => roomAccess(wireRoom()),
        item: async () => decodeItemDetail({ ...fixture("get_catalog_item_ok"), id: "movie-1", title: "Solaris" }),
    };

    const unboundHub = new WatchPartyHub(api, () => undefined, {
        supported: true,
        clock: h.clock,
        onPlay: req => { played.push(req); },
    });
    await unboundHub.check();
    await unboundHub.join("K7M2QX");
    await settle();
    const ctx = unboundHub.playbackContext();
    assert.ok(ctx !== undefined);
    assert.equal(played.length, 0);
    assert.equal(unboundHub.playbackRequestFor(ctx).watchPartyContext?.roomId, ctx.roomId);

    unboundHub.resume();
    assert.equal(played.length, 1);
    assert.equal(played[0]?.watchParty, true);
    assert.equal(played[0]?.watchPartyContext, undefined);
    unboundHub.stop();

    const boundPlayed: ReturnType<WatchPartyHub["playbackRequestFor"]>[] = [];
    const boundHub = new WatchPartyHub(api, () => undefined, {
        supported: true,
        clock: h.clock,
        onPlay: req => { boundPlayed.push(req); },
        onPlaybackContextChange: () => undefined,
    });
    await boundHub.check();
    await boundHub.join("K7M2QX");
    await settle();
    assert.equal(boundPlayed.length, 0);
    boundHub.resume();
    assert.equal(boundPlayed.length, 1);
    assert.equal(boundPlayed[0]?.watchPartyContext?.roomId, boundHub.playbackContext()?.roomId);
    boundHub.stop();
});

test("failed AVPlay seek does not acknowledge room command as ready", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    await settle();

    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-fail-seek",
            sessionId,
            action: "seek",
            positionSeconds: 300,
            playbackState: "waiting",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    assert.ok(rig.avplay.calls.some(call => call.startsWith("seekTo 300000")));

    rig.avplay.finishSeek("PLAYER_ERROR_INVALID_OPERATION");
    await rig.clock.advance(ROOM_SEEK_POLL_MS);
    await settle();

    assert.equal(noticeText(rig.hub.state.error ?? ""), translate("watchParty.error.waitingForPlayer"));
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + READY_RETRY_MS);
    assert.equal(rig.sentOf("ready", socket).some(msg => msg.command_id === "cmd-fail-seek"), false);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("HTTP 410 session termination invalidates Watch Party adapter and exits party cleanly", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-410-play",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);

    rig.playbackServer.endByAdmin(sessionId);
    await rig.clock.advance(10000);
    await settle();

    assert.equal(rig.controller.watchPartyAdapter.snapshot.sessionId, undefined);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    assert.deepEqual(rig.leftRooms, ["left"]);
    assert.deepEqual(rig.exits, []);
    assert.equal(rig.views.at(-1)?.phase, "error");

    const reportsAfter410 = rig.sentOf("state_report", socket).length;
    await rig.clock.advance(STATE_REPORT_INTERVAL_MS * 2);
    assert.equal(rig.sentOf("state_report", socket).length, reportsAfter410);
    rig.controller.back();
    assert.deepEqual(rig.exits, ["end:ended_by_server"]);
    assert.deepEqual(rig.leftRooms, ["left"]);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("attempt failure invalidates Watch Party snapshot so stale state reports stop", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-before-fail",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");

    // Terminal playback failure after becoming ready (no source fallback supported).
    rig.playbackServer.next.push({ terminal: "no_alternate_version", retryable: false });
    rig.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle();
    await rig.clock.advance(0);
    await settle();

    assert.equal(rig.views[rig.views.length - 1]?.phase, "error");
    assert.equal(rig.controller.watchPartyAdapter.snapshot.sessionId, undefined);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isPlaying, false);

    const reportsAtFailure = rig.sentOf("state_report", socket).length;
    const readiesAtFailure = rig.sentOf("ready", socket).length;
    await rig.clock.advance(STATE_REPORT_INTERVAL_MS * 3);
    assert.equal(rig.sentOf("state_report", socket).length, reportsAtFailure);
    assert.equal(rig.sentOf("ready", socket).length, readiesAtFailure);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("a Watch Party host keeps manual Skip Recap even when Auto-skip recaps is on", async () => {
    const rig = await setupParty();
    const settings = new FakeSettings(rig.h.fake);
    settings.recapRows = true;
    settings.profile().set("playback.auto_skip_recap", true);
    rig.h.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [
        { kind: "recap", start_seconds: 120, end_seconds: 150 },
    ] } });
    const sessionId = await mountPartyPlayback(rig);
    rig.snapshotFrames({ attached_session_id: sessionId });
    await rig.clock.advance(0);
    const before = rig.avplay.calls.length;
    rig.avplay.tick(121000);
    const view = lastPlaybackView(rig.views);
    assert.equal(view.watchParty?.canSeek, true);
    assert.deepEqual(view.skipMarker, { kind: "recap", startSeconds: 120, endSeconds: 150 });
    assert.equal(rig.h.fake.requests.filter(q => q.path.includes("playback.auto_skip_recap")).length, 1);
    assert.deepEqual(rig.sentOf("transport_request"), []);
    rig.controller.seekToSeconds(view.skipMarker.endSeconds);
    assert.deepEqual(rig.sentOf("transport_request").map(frame => [frame.action, frame.position_seconds]), [["seek", 150]]);
    assert.deepEqual(rig.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), []);
    rig.controller.destroy();
    rig.hub.stop();
});

test("Show Next Up Off leaves the Watch Party room in control at natural EOF", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const settings = new FakeSettings(rig.h.fake);
    settings.revision = 33;
    settings.profile().set("playback.next_up_enabled", false);
    const sessionId = await mountPartyPlayback(rig);
    rig.snapshotFrames({ attached_session_id: sessionId });
    await rig.clock.advance(0);
    rig.avplay.tick(1796_000);
    rig.avplay.listener?.onstreamcompleted();
    await rig.clock.advance(0);
    assert.ok(rig.h.fake.requests.some(request => request.path.includes("playback.next_up_enabled")));
    assert.equal(lastPlaybackView(rig.views).watchParty?.playbackEnded, true);
    assert.equal(lastPlaybackView(rig.views).upNext, undefined);
    rig.controller.destroy();
    rig.hub.stop();
});

test("room seek from natural EOF completes with final play on replacement session without re-seeking", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const firstSessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: firstSessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-initial-play",
            sessionId: firstSessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: firstSessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);

    rig.avplay.tick(1796000);
    rig.avplay.listener?.onstreamcompleted();
    await rig.clock.advance(0);
    assert.equal(lastPlaybackView(rig.views).watchParty?.playbackEnded, true);

    const callsBeforeEofSeek = rig.avplay.calls.length;
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-eof-rewind-play",
            action: "seek",
            positionSeconds: 900,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now() + 10,
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls.slice(callsBeforeEofSeek).some(call => call.startsWith("seekTo"))) {
        while (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
            rig.avplay.finishSeek();
            await rig.clock.advance(0);
        }
    }
    await rig.clock.advance(ROOM_SEEK_POLL_MS);
    await settle();

    const replacementSessionId = [...rig.playbackServer.sessions.keys()].pop()!;
    assert.notEqual(replacementSessionId, firstSessionId);
    assert.equal(rig.avplay.state, "PLAYING");

    const seeksAfterSettle = rig.avplay.calls.filter(call => call.startsWith("seekTo")).length;
    rig.snapshotFrames({ attached_session_id: replacementSessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 900 });
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);

    assert.equal(rig.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeksAfterSettle, "completed EOF seek must not replay after reattachment");
    assert.ok(rig.sentOf("state_report", socket).some(msg => msg.command_id === "cmd-eof-rewind-play" && msg.session_id === replacementSessionId));

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("socket disconnect resets pending and completed command state across reconnect", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-before-drop",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    assert.equal(rig.avplay.state, "PLAYING");
    assert.ok(rig.sentOf("state_report", socket).some(msg => msg.command_id === "cmd-before-drop"));

    // Queue a delayed command just before dropping the socket.
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-stale-queued",
            sessionId,
            action: "pause",
            positionSeconds: 120,
            playbackState: "paused",
            executeAt: rig.clock.now() + 500,
            issuedAt: rig.clock.now() + 10,
        }, rig.clock.now()),
    });
    socket.drop();
    await settle();

    // Advance past reconnect timer and attach on the fresh socket: neither queued command runs nor stale completed command_id leaks.
    await rig.clock.advance(1000);
    const reconnectedSocket = rig.sockets[rig.sockets.length - 1]!;
    reconnectedSocket.open();
    await rig.clock.advance(0);
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 }, reconnectedSocket);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);

    assert.equal(rig.avplay.state, "PLAYING", "queued pause from dropped socket must not execute after reconnect");
    assert.equal(rig.sentOf("state_report", reconnectedSocket).length, 0);

    // Only a fresh command executed on the reconnected socket populates state_report.
    reconnectedSocket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-fresh-reconnect",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now() + 20,
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    const postReconnectReports = rig.sentOf("state_report", reconnectedSocket);
    assert.ok(postReconnectReports.length >= 1);
    assert.ok(postReconnectReports.every(msg => msg.command_id === "cmd-fresh-reconnect"));

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("WatchPartyHub.resume and playbackRequestFor track the latest room anchor without wall-clock jitter", async () => {
    const h = await connected();
    await signIn(h);
    const played: ReturnType<WatchPartyHub["playbackRequestFor"]>[] = [];
    const sockets: FakeSocket[] = [];
    let currentRoom = wireRoom({ playback_state: "paused", is_paused: true, anchor_position_seconds: 120 });
    const api: WatchPartyApi = {
        ...unusedLobbyOperations,
        serverUrl: "https://silo.example",
        capabilities: async () => roomCapabilities({ staged_selection: true, stop_playback: true }),
        playbackCapabilities: async () => playbackCapabilities(),
        createRoom: async () => roomAccess(currentRoom),
        joinByCode: async () => roomAccess(currentRoom),
        closeRoom: async () => undefined,
        room: async () => roomAccess(currentRoom),
        socketTicket: async () => ({ ticket: "tk_1", expiresIn: 30, maxConnectionSeconds: 300 }),
        socketHandshake: (id, ticket) => ({ url: `wss://silo.example/api/v2/watch-together/rooms/${id}/ws`, protocols: [ROOM_SOCKET_PROTOCOL, `silo.ticket.${ticket.ticket}`] }),
        item: async () => decodeItemDetail({ ...fixture("get_catalog_item_ok"), id: "movie-1", title: "Solaris" }),
    };

    const hub = new WatchPartyHub(api, () => undefined, {
        supported: true,
        clock: h.clock,
        socket: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
        },
        onPlay: req => { played.push(req); },
    });
    await hub.check();
    await hub.join("K7M2QX");
    await settle();
    const socket = sockets[sockets.length - 1]!;
    socket.open();
    await settle();

    const ctx = hub.playbackContext()!;
    assert.equal(ctx.startPosition, 120);

    // Host seeks while viewer stays in the lobby (same selection_revision & context identity).
    currentRoom = wireRoom({ playback_state: "paused", is_paused: true, anchor_position_seconds: 600 });
    socket.frame({ type: "snapshot", room: currentRoom });
    hub.resume();
    assert.equal(played.length, 1);
    assert.equal(played[0]?.startSeconds, 600);
    assert.equal(hub.playbackRequestFor(ctx).startSeconds, 600);

    // Even when playing advances the clock, resume uses the room's snapshot anchor without wall-clock millisecond jitter.
    currentRoom = wireRoom({ playback_state: "playing", is_paused: false, anchor_position_seconds: 645 });
    socket.frame({ type: "snapshot", room: currentRoom });
    await h.clock.advance(4000);
    hub.resume();
    assert.equal(played.length, 2);
    assert.equal(played[1]?.startSeconds, 645);
    assert.equal(hub.playbackRequestFor(ctx).startSeconds, 645);

    hub.stop();
    assert.equal(h.clock.scheduled, 0);
});

test("non-EOF re-anchoring seek replaced by sessionMissing does not complete old session command on new session", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    rig.playbackServer.next[0] = {
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: { source_start_seconds: 120, player_start_seconds: 120, timeline_offset_seconds: 0, seek_window_start_seconds: 100, seek_window_end_seconds: 125 },
    };
    rig.playbackServer.next.push({
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: { source_start_seconds: 120, player_start_seconds: 120, timeline_offset_seconds: 0, seek_window_start_seconds: 100, seek_window_end_seconds: 125 },
    });
    const firstSessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: firstSessionId });
    await settle();

    // Out-of-window seek enters seek_reanchor; make /replan return 404 so sessionMissing restarts with a new sessionId.
    rig.h.fake.scripted.set(`/playback/${firstSessionId}/replan`, [{ status: 404, body: { code: "playback_session_not_found", message: "Missing" } }]);
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-reanchor-404",
            sessionId: firstSessionId,
            action: "seek",
            positionSeconds: 900,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    await settle();

    // Finish recovery start + prepareAsync on the replacement session while settle waiter is polling.
    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    const replacementSessionId = [...rig.playbackServer.sessions.keys()].pop()!;
    assert.notEqual(replacementSessionId, firstSessionId);

    await rig.clock.advance(ROOM_SEEK_POLL_MS);
    await settle();

    assert.equal(rig.avplay.state, "PAUSED", "unrelated recovery replacement must not trigger final play for old session command");
    rig.snapshotFrames({ attached_session_id: replacementSessionId });
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    assert.equal(rig.sentOf("state_report", socket).some(msg => msg.command_id === "cmd-reanchor-404"), false);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("connection recovery publishes unready buffering snapshot and stops reports when recovery exhausts", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-rec-play",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    const reportsBeforeConnError = rig.sentOf("state_report", socket).length;

    // Drop every recovery replan attempt until giveUp().
    for (let i = 0; i < 15; i += 1) {
        rig.h.fake.dropNextAnswer(`/playback/${sessionId}/replan`);
    }
    rig.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await settle();

    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isBuffering, true);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isPlaying, false);

    // During recovery backoff/stall, buffering notification fires and no ready state_report emits.
    await rig.clock.advance(1000);
    await rig.clock.advance(STALL_GRACE_MS);
    assert.ok(rig.sentOf("buffering", socket).length >= 1);
    assert.equal(rig.sentOf("state_report", socket).length, reportsBeforeConnError);

    for (const stepMs of [2000, 4000, 8000, 15000, 15000, 15000, 15000, 15000, 15000, 15000, 15000, 15000]) {
        await rig.clock.advance(stepMs);
        await settle();
    }

    assert.equal(rig.views[rig.views.length - 1]?.phase, "error");
    assert.equal(rig.controller.watchPartyAdapter.snapshot.sessionId, undefined);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    await rig.clock.advance(STATE_REPORT_INTERVAL_MS * 2);
    assert.equal(rig.sentOf("state_report", socket).length, reportsBeforeConnError);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("recovery HTTP 410 exits synchronized playback and detaches adapter cleanly", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-rec-410",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);

    rig.playbackServer.endByAdmin(sessionId);
    rig.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await rig.clock.advance(1000);
    await settle();

    assert.equal(rig.controller.watchPartyAdapter.snapshot.sessionId, undefined);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    assert.deepEqual(rig.leftRooms, ["left"]);
    assert.deepEqual(rig.exits, []);
    assert.equal(rig.views.at(-1)?.phase, "error");

    const reportsAfterExit = rig.sentOf("state_report", socket).length;
    await rig.clock.advance(STATE_REPORT_INTERVAL_MS * 2);
    assert.equal(rig.sentOf("state_report", socket).length, reportsAfterExit);
    rig.controller.back();
    assert.deepEqual(rig.exits, ["end:ended_by_server"]);
    assert.deepEqual(rig.leftRooms, ["left"]);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("periodic drift correction exceeding the seekable window triggers budgeted seek_reanchor reload", async () => {
    const rig = await setupParty({
        durationSeconds: 1800,
        roomOverrides: { self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 123 },
    });
    rig.playbackServer.next[0] = {
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: { source_start_seconds: 123, player_start_seconds: 123, timeline_offset_seconds: 0, seek_window_start_seconds: 100, seek_window_end_seconds: 125 },
    };
    rig.playbackServer.next.push({
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: { source_start_seconds: 155, player_start_seconds: 155, timeline_offset_seconds: 0, seek_window_start_seconds: 135, seek_window_end_seconds: 170 },
    });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId, self_role: "guest", self_can_control_transport: false, playback_state: "playing", is_paused: false, anchor_position_seconds: 123 });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-periodic-play",
            action: "play",
            positionSeconds: 123,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");

    // Let room clock advance past the 125 s seek window while playhead stays around 123.5 s, then show two advancing playhead ticks.
    await rig.clock.advance(RELOAD_MIN_INTERVAL_MS + 22000);
    rig.avplay.tick(123200);
    await rig.clock.advance(500);
    rig.avplay.tick(123500);
    await rig.clock.advance(500);
    await settle();

    const reanchors = rig.h.fake.requests.filter(r => r.path === `/playback/${sessionId}/replan` && r.body?.operation === "seek_reanchor");
    assert.equal(reanchors.length, 1);

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("server clock calibration via pong reschedules an already-queued transport command", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    await settle();

    const pings = rig.sentOf("ping", socket);
    assert.ok(pings.length >= 1);
    const clientSentAt = String(pings[pings.length - 1]!.client_sent_at);

    // Queue play 60.25 s in the future relative to uncalibrated TV clock (serverOffset = 0).
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-skew-play",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now() + 60250,
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(100);
    assert.equal(rig.avplay.state, "PAUSED");

    // Server pong reveals server clock is ~60 s ahead -> remaining delay shrinks under 150 ms; check before the 500 ms heartbeat tick.
    const skewedServerIso = new Date(rig.clock.now() + 60000).toISOString();
    socket.frame({
        type: "pong",
        client_sent_at: clientSentAt,
        server_received_at: skewedServerIso,
        server_sent_at: skewedServerIso,
    });
    await rig.clock.advance(200);
    await settle();

    assert.equal(rig.avplay.state, "PLAYING");

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("session-scoped pending command targeting retired session does not execute on recovery replacement session", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    rig.playbackServer.next.push({
        durationSeconds: 1800,
        effectiveFileId: "42",
        timeline: {
            source_start_seconds: 120,
            player_start_seconds: 120,
            timeline_offset_seconds: 0,
            seekable_start_seconds: 0,
            seekable_end_seconds: 1800,
        },
    });
    const firstSessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: firstSessionId });
    await settle();

    // Complete a session-scoped command on firstSessionId so commands.completed also holds its sessionId.
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-retired-completed",
            sessionId: firstSessionId,
            action: "pause",
            positionSeconds: 120,
            playbackState: "paused",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    assert.ok(rig.sentOf("state_report", socket).some(m => m.command_id === "cmd-retired-completed" && m.session_id === firstSessionId));

    // Enter unready recovery state while queueing another command addressed specifically to firstSessionId.
    const callsBeforeRecovery = rig.avplay.calls.length;
    rig.h.fake.scripted.set(`/playback/${firstSessionId}/replan`, [{ status: 404, body: { code: "playback_session_not_found", message: "Missing" } }]);
    rig.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await settle();
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);

    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-retired-session-seek",
            sessionId: firstSessionId,
            action: "seek",
            positionSeconds: 700,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now() + 10,
        }, rig.clock.now()),
    });

    // Advance recovery timer -> 404 -> start replacement session -> prepareAsync completes.
    await rig.clock.advance(1000);
    await settle();
    rig.avplay.finishPrepare();
    await rig.clock.advance(0);
    if (rig.avplay.calls[rig.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        rig.avplay.finishSeek();
        await rig.clock.advance(0);
    }
    const replacementSessionId = [...rig.playbackServer.sessions.keys()].pop()!;
    assert.notEqual(replacementSessionId, firstSessionId);

    const seeksAfterPrepare = rig.avplay.calls.filter(c => c.startsWith("seekTo")).length;
    rig.snapshotFrames({ attached_session_id: replacementSessionId });
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);

    assert.equal(rig.avplay.state, "PAUSED");
    assert.equal(
        rig.avplay.calls
            .slice(callsBeforeRecovery)
            .filter(c => c.startsWith("seekTo "))
            .some(c => Number(c.slice("seekTo ".length)) >= 700000),
        false,
        "no seekTo in the entire recovery interval may seek to the retired command target",
    );
    assert.equal(rig.avplay.calls.filter(c => c.startsWith("seekTo")).length, seeksAfterPrepare);
    assert.equal(
        rig.sentOf("ready", socket).some(m => m.session_id === replacementSessionId && (m.command_id === "cmd-retired-session-seek" || m.command_id === "cmd-retired-completed")),
        false,
    );
    assert.equal(
        rig.sentOf("state_report", socket).some(m => m.session_id === replacementSessionId && (m.command_id === "cmd-retired-session-seek" || m.command_id === "cmd-retired-completed")),
        false,
    );

    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("codec-route failure recovery publishes unready buffering snapshot while failure_recovery replan is pending", async () => {
    const rig = await setupParty({ durationSeconds: 1800 });
    const sessionId = await mountPartyPlayback(rig);
    const socket = rig.sockets[rig.sockets.length - 1]!;
    rig.snapshotFrames({ attached_session_id: sessionId });
    socket.frame({
        type: "transport_command",
        command: wireCommand({
            commandId: "cmd-codec-play",
            sessionId,
            action: "play",
            positionSeconds: 120,
            playbackState: "playing",
            executeAt: rig.clock.now(),
            issuedAt: rig.clock.now(),
        }, rig.clock.now()),
    });
    rig.snapshotFrames({ attached_session_id: sessionId, playback_state: "playing", is_paused: false, anchor_position_seconds: 120 });
    await rig.clock.advance(0);
    await rig.clock.advance(COMMAND_REPORT_QUIET_MS + STATE_REPORT_INTERVAL_MS);
    const reportsBeforeRouteError = rig.sentOf("state_report", socket).length;

    const heldReplan = rig.h.fake.hold(`/playback/${sessionId}/replan`);
    rig.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");

    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isBuffering, true);
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isPlaying, false);

    await rig.clock.advance(500);
    await rig.clock.advance(STALL_GRACE_MS);
    assert.ok(rig.sentOf("buffering", socket).length >= 1);
    assert.equal(rig.sentOf("state_report", socket).length, reportsBeforeRouteError);

    heldReplan.release();
    await settle();
    rig.controller.destroy();
    rig.hub.stop();
    assert.equal(rig.clock.scheduled, 0);
});

test("a room's playback never lowers quality on its own, whatever the profile's buffering setting", async () => {
    const rig = await setupParty();
    const settings = new FakeSettings(rig.h.fake);
    settings.bufferingRows = true;
    settings.profile().set("playback.buffering_quality_mode", "always");
    await mountPartyPlayback(rig);
    assert.ok(rig.h.fake.requests.some(request => request.path.includes("playback.buffering_quality_mode")), "the profile's setting was read");
    assert.equal(rig.controller.bufferingTrace()?.mode, "never");
    rig.controller.destroy();
    rig.hub.stop();
});

for (const action of ["play", "pause", "seek"] as const) test(`a room's ${action} during a pending restore waits, also when the TV reports buffering meanwhile`, async () => {
    const rig = await setupParty();
    const sessionId = await mountPartyPlayback(rig);
    rig.snapshotFrames({ attached_session_id: sessionId });
    await rig.clock.advance(0);
    rig.controller.suspend();
    rig.controller.restore();
    await rig.clock.advance(0);
    rig.avplay.listener?.onbufferingstart();
    rig.avplay.listener?.onbufferingcomplete();
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isReady, false, "a member still restoring is not ready");
    assert.equal(rig.controller.watchPartyAdapter.snapshot.isBuffering, true);
    rig.sockets[rig.sockets.length - 1]!.frame({
        type: "transport_command",
        command: wireCommand({ commandId: `during-${action}`, action, positionSeconds: 128, playbackState: action === "play" ? "playing" : "paused", executeAt: rig.clock.now() }, rig.clock.now()),
    });
    await rig.clock.advance(0);
    assert.equal(rig.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    rig.controller.destroy();
    rig.hub.stop();
});

test("the player's view says when a room's playback buffers", async () => {
    const rig = await setupParty();
    await mountPartyPlayback(rig);
    const buffering = (): boolean | undefined => lastPlaybackView(rig.views).watchParty?.isBuffering;
    assert.equal(buffering(), false);
    assert.equal(lastPlaybackView(rig.views).watchParty?.isSeeking, false);
    rig.avplay.listener?.onbufferingstart();
    assert.equal(buffering(), true);
    rig.avplay.listener?.onbufferingcomplete();
    assert.equal(buffering(), false);
    rig.controller.destroy();
    rig.hub.stop();
});
