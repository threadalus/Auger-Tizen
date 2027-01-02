import assert from "node:assert/strict";
import type { PublicStorage } from "../../src/session/deviceIdentity.ts";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { operations } from "../../src/api/operations.ts";
import { playbackControlOperations } from "../../src/api/playbackControlOperations.ts";
import {
    decodePlaybackControlCapabilities,
    decodePlaybackControlFrame,
    decodePlaybackControlTicket,
    encodePlaybackControlAck,
    encodePlaybackControlHello,
    encodePlaybackControlResult,
    PLAYBACK_CONTROL_CLOSE_ACCESS_CHANGED,
    PLAYBACK_CONTROL_CLOSE_AUTHORITY_UNAVAILABLE,
    PLAYBACK_CONTROL_CLOSE_CREDENTIAL_INVALID,
    PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED,
    PLAYBACK_CONTROL_SOCKET_PROTOCOL,
    playbackControlSocketHandshake,
    readNoticePayload,
    readSeekPosition,
    SUPPORTED_PLAYBACK_CONTROL_COMMANDS,
} from "../../src/contracts/v2/playbackControl.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";
import { playbackIncident } from "../../src/diagnosticsIncident.ts";
import { PlaybackController, type PlaybackError, type PlaybackView, type PlayRequest } from "../../src/player/controller.ts";
import { PlaybackControlSocket } from "../../src/player/playbackControlSocket.ts";
import { RemoteDevices } from "../../src/player/remoteDevices.ts";
import type { RoomWebSocket } from "../../src/ui/watchPartySocket.ts";
import { ManualClock } from "./support/clock.ts";
import { registerSourceCatalogs } from "./support/catalogs.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { FakeSilo, problem } from "./support/fakeSilo.ts";
import { connected, type Harness, signIn } from "./support/harness.ts";

class FakeControlSocket implements RoomWebSocket {
    protocol = "";
    binaryType: BinaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readonly sent: Record<string, unknown>[] = [];
    closedWith: { code: number | undefined; reason: string | undefined } | undefined;
    readonly url: string;
    readonly protocols: string[];

    constructor(url: string, protocols: string[]) {
        this.url = url;
        this.protocols = protocols;
    }

    send(data: string): void {
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }

    close(code?: number, reason?: string): void {
        if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
            throw new DOMException("Invalid close code", "InvalidAccessError");
        }
        this.closedWith = { code, reason };
    }

    open(protocol = PLAYBACK_CONTROL_SOCKET_PROTOCOL): void {
        this.protocol = protocol;
        this.onopen?.(new Event("open"));
    }

    frame(value: unknown): void {
        const data = typeof value === "string" ? value : JSON.stringify(value);
        this.onmessage?.(new MessageEvent("message", { data }));
    }

    closeFromServer(code = 1006, reason = ""): void {
        this.onclose?.(new CloseEvent("close", { code, reason }));
    }
}

const TICKET_VALUE = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const MOVIE: PlayRequest = { contentId: "movie-1", fileId: "42", title: "Movie", startSeconds: 12.5 };

interface ControlRig {
    readonly h: Harness;
    readonly server: FakePlayback;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly sockets: FakeControlSocket[];
    readonly exits: string[];
    readonly errors: PlaybackError[];
    readonly views: PlaybackView[];
    ticketCount: number;
}

async function controlRig(options: { publicStorage?: PublicStorage; available?: boolean; allowed?: boolean; watchParty?: boolean } = {}): Promise<ControlRig> {
    const clock = new ManualClock();
    const h = await connected({ clock, fake: new FakeSilo(clock) });
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    if (owner.hasPin) assert.deepEqual(await h.core.profiles.verifyPin(owner.id, "2468"), { status: "verified" });
    const server = new FakePlayback(h.fake);
    const avplay = new FakeAVPlay();
    const sockets: FakeControlSocket[] = [];
    const exits: string[] = [];
    const errors: PlaybackError[] = [];
    const views: PlaybackView[] = [];
    const rig: ControlRig = {
        h,
        server,
        avplay,
        controller: undefined as unknown as PlaybackController,
        sockets,
        exits,
        errors,
        views,
        ticketCount: 0,
    };

    const available = options.available ?? true;
    const allowed = options.allowed ?? available;
    h.fake.extraRoutes.unshift((method, path) => {
        if (method === "GET" && path === "/playback/sessions/control/capabilities") {
            return {
                status: 200,
                body: {
                    state: available ? "available" : "not_configured",
                    available,
                    allowed,
                    protocol: available ? PLAYBACK_CONTROL_SOCKET_PROTOCOL : "",
                },
            };
        }
        if (method === "POST" && path.startsWith("/playback/sessions/") && path.endsWith("/control/ws-ticket")) {
            rig.ticketCount += 1;
            return {
                status: 200,
                body: {
                    ticket: `${TICKET_VALUE.slice(0, 40)}_${String(rig.ticketCount).padStart(2, "0")}`,
                    expires_in: 30,
                    max_connection_seconds: 14_400,
                    protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
                },
            };
        }
        return undefined;
    });

    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        ...(options.publicStorage === undefined ? {} : { publicStorage: options.publicStorage }),
        randomBytes: (bytes) => bytes.fill(++serial),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.27.0" },
        exits: {
            onBack: () => exits.push("back"),
            onEnd: (reason) => exits.push(`end:${reason}`),
            onError: (error) => {
                errors.push(error);
                exits.push(`error:${error.kind}`);
            },
        },
        controlSocket: (url, protocols) => {
            const socket = new FakeControlSocket(url, protocols);
            sockets.push(socket);
            return socket;
        },
    });
    controller.subscribe((view) => views.push(view));
    return { ...rig, controller };
}

async function startMovie(rig: ControlRig, request: PlayRequest = MOVIE): Promise<FakeControlSocket> {
    rig.controller.play(request);
    await rig.h.clock.advance(0);
    rig.avplay.finishPrepare();
    await rig.h.clock.advance(0);
    if (rig.avplay.calls.at(-1)?.startsWith("seekTo")) {
        rig.avplay.finishSeek();
        await rig.h.clock.advance(0);
    }
    const socket = rig.sockets.at(-1);
    assert.ok(socket !== undefined, "expected control socket to connect");
    socket.open();
    await rig.h.clock.advance(0);
    return socket;
}

test("playback control contract decoders validate capabilities, ticket, handshake, frames, and payloads", () => {
    assert.deepEqual(decodePlaybackControlCapabilities({
        available: true,
        allowed: true,
        protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
        state: "available",
    }), {
        available: true,
        allowed: true,
        protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
        state: "available",
    });
    assert.throws(() => decodePlaybackControlCapabilities({ available: "yes" }), WireError);

    const ticket = decodePlaybackControlTicket({
        ticket: TICKET_VALUE,
        expires_in: 30,
        max_connection_seconds: 14_400,
        protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
    });
    assert.equal(ticket.ticket, TICKET_VALUE);
    assert.equal(ticket.maxConnectionSeconds, 14_400);
    assert.throws(() => decodePlaybackControlTicket({
        ticket: TICKET_VALUE,
        expires_in: 30,
        max_connection_seconds: 14_400,
        protocol: "silo.events.v2",
    }), WireError);
    assert.throws(() => decodePlaybackControlTicket({
        ticket: "bad ticket!",
        expires_in: 30,
        max_connection_seconds: 300,
        protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
    }), WireError);

    const handshake = playbackControlSocketHandshake("https://silo.example/sub/api/v2/", "sess/1", ticket);
    assert.equal(handshake.url, "wss://silo.example/sub/api/v2/playback/sessions/sess%2F1/control/ws");
    assert.equal(handshake.url.includes(TICKET_VALUE), false, "ticket never appears in URL query");
    assert.deepEqual(handshake.protocols, [PLAYBACK_CONTROL_SOCKET_PROTOCOL, `silo.ticket.${TICKET_VALUE}`]);
    assert.throws(() => playbackControlSocketHandshake("https://silo.example/api/v2?token=x", "sess-1", ticket), RangeError);

    const hello = JSON.parse(encodePlaybackControlHello("s1", "Auger-Tizen", "0.27.0")) as Record<string, unknown>;
    assert.equal(hello.type, "hello");
    assert.equal(hello.session_id, "s1");
    assert.deepEqual((hello.capabilities as { commands: string[] }).commands, [...SUPPORTED_PLAYBACK_CONTROL_COMMANDS]);
    assert.equal((hello.capabilities as { commands: string[] }).commands.includes("set_volume"), false);

    assert.deepEqual(JSON.parse(encodePlaybackControlAck("s1", "c1")), {
        type: "ack",
        command_id: "c1",
        session_id: "s1",
        status: "accepted",
    });
    assert.deepEqual(JSON.parse(encodePlaybackControlResult("s1", "c1", "rejected", "watch_party_active")), {
        type: "result",
        command_id: "c1",
        session_id: "s1",
        status: "rejected",
        error: "watch_party_active",
    });

    assert.deepEqual(decodePlaybackControlFrame("not json"), { type: "ignored" });
    assert.deepEqual(decodePlaybackControlFrame(JSON.stringify({ type: "event", name: "markers_updated" })), { type: "ignored" });
    const parsed = decodePlaybackControlFrame(JSON.stringify({
        type: "command",
        command_id: "cmd-1",
        session_id: "s1",
        name: "seek",
        reason: "  admin seek ",
        issued_by: { kind: "admin" },
        deadline_ms: 5000,
        payload: { position_seconds: 42.5 },
    }));
    assert.equal(parsed.type, "command");
    assert.equal(parsed.issuedByKind, "admin");
    assert.equal(parsed.reason, "  admin seek ");
    assert.equal(readSeekPosition(parsed.payload), 42.5);
    assert.equal(readSeekPosition({ position: 0 }), 0);
    assert.equal(readSeekPosition({ seconds: 19 }), 19);
    assert.equal(readSeekPosition({ position: -5 }), undefined);
    assert.equal(readSeekPosition({}), undefined);
    assert.deepEqual(readNoticePayload({ title: "  Notice ", message: " Restarting " }), { title: "  Notice ", message: " Restarting " });
    assert.deepEqual(readNoticePayload({ title: "   ", message: 123 }), { title: undefined, message: undefined });

    assert.equal(playbackControlOperations.playbackControlCapabilities().path, "/playback/sessions/control/capabilities");
    assert.equal(playbackControlOperations.playbackControlTicket("s1", "inst-1").path, "/playback/sessions/s1/control/ws-ticket");
    assert.deepEqual(playbackControlOperations.playbackControlTicket("s1", "inst-1").body, { installation_id: "inst-1" });
    assert.equal(typeof operations.playbackControlTicket, "function");
});

test("PlaybackController connects control socket, sends hello, executes transport and notices, and deduplicates commands", async () => {
    const rig = await controlRig();
    const socket = await startMovie(rig);
    const sessionId = rig.server.sessions.keys().next().value as string;

    const ticketReq = rig.h.fake.requests.find((request) => request.path === `/playback/sessions/${sessionId}/control/ws-ticket`);
    assert.ok(ticketReq !== undefined);
    assert.equal(typeof ticketReq.body?.installation_id, "string");
    assert.equal(socket.protocols[0], PLAYBACK_CONTROL_SOCKET_PROTOCOL);
    assert.ok(socket.protocols[1]?.startsWith("silo.ticket."));
    assert.equal(socket.sent[0]?.type, "hello");
    assert.equal(socket.sent[0]?.session_id, sessionId);

    // Pause + duplicate command_id is ignored.
    socket.frame({ type: "command", command_id: "cmd-pause", session_id: sessionId, name: "pause", payload: {} });
    socket.frame({ type: "command", command_id: "cmd-pause", session_id: sessionId, name: "pause", payload: {} });
    await rig.h.clock.advance(0);
    assert.equal(rig.views.at(-1)?.phase, "paused");
    assert.equal(socket.sent.filter((m) => m.command_id === "cmd-pause" && m.type === "ack").length, 1);
    assert.equal(socket.sent.filter((m) => m.command_id === "cmd-pause" && m.type === "result" && m.status === "completed").length, 1);

    // Unpause + play_pause.
    socket.frame({ type: "command", command_id: "cmd-unpause", session_id: sessionId, name: "unpause", payload: {} });
    await rig.h.clock.advance(0);
    assert.equal(rig.views.at(-1)?.phase, "playing");
    socket.frame({ type: "command", command_id: "cmd-toggle", session_id: sessionId, name: "play_pause", payload: {} });
    await rig.h.clock.advance(0);
    assert.equal(rig.views.at(-1)?.phase, "paused");

    // Seek valid & invalid, plus unsupported set_volume.
    socket.frame({ type: "command", command_id: "cmd-bad-seek", session_id: sessionId, name: "seek", payload: {} });
    socket.frame({ type: "command", command_id: "cmd-vol", session_id: sessionId, name: "set_volume", payload: { volume: 0.5 } });
    socket.frame({ type: "command", command_id: "cmd-seek", session_id: sessionId, name: "seek", payload: { position_seconds: 120 } });
    await rig.h.clock.advance(0);
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-bad-seek" && m.type === "result"),
        { type: "result", command_id: "cmd-bad-seek", session_id: sessionId, status: "rejected", error: "missing_seek_position" },
    );
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-vol" && m.type === "result"),
        { type: "result", command_id: "cmd-vol", session_id: sessionId, status: "rejected", error: "unsupported_command" },
    );
    assert.ok(rig.avplay.calls.some((call) => call.startsWith("seekTo")));
    assert.equal(socket.sent.some((m) => m.command_id === "cmd-seek" && m.type === "result"), false, "seek waits for AVPlay settlement");
    // Overlapping remote pause and seek while a seek is already in flight are rejected; a local queued seek cannot clobber cmd-seek's outcome.
    socket.frame({ type: "command", command_id: "cmd-pause-busy", session_id: sessionId, name: "pause", payload: {} });
    socket.frame({ type: "command", command_id: "cmd-seek-busy", session_id: sessionId, name: "seek", payload: { position: 200 } });
    rig.controller.seekToSeconds(150);
    await rig.h.clock.advance(0);
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-pause-busy" && m.type === "result"),
        { type: "result", command_id: "cmd-pause-busy", session_id: sessionId, status: "rejected", error: "playback_not_ready" },
    );
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-seek-busy" && m.type === "result"),
        { type: "result", command_id: "cmd-seek-busy", session_id: sessionId, status: "rejected", error: "seek_unavailable" },
    );
    rig.avplay.finishSeek();
    await rig.h.clock.advance(0);
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-seek" && m.type === "result"),
        { type: "result", command_id: "cmd-seek", session_id: sessionId, status: "completed" },
    );
    rig.avplay.finishSeek();
    await rig.h.clock.advance(0);

    // Failed AVPlay pause and failed seek report rejected instead of completed.
    socket.frame({ type: "command", command_id: "cmd-resume-before-fail", session_id: sessionId, name: "unpause", payload: {} });
    await rig.h.clock.advance(0);
    const originalPause = rig.avplay.pause.bind(rig.avplay);
    rig.avplay.pause = () => { throw new Error("AVPlay refused pause"); };
    socket.frame({ type: "command", command_id: "cmd-pause-fail", session_id: sessionId, name: "pause", payload: {} });
    await rig.h.clock.advance(0);
    rig.avplay.pause = originalPause;
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-pause-fail" && m.type === "result"),
        { type: "result", command_id: "cmd-pause-fail", session_id: sessionId, status: "rejected", error: "transport_failed" },
    );
    socket.frame({ type: "command", command_id: "cmd-seek-fail", session_id: sessionId, name: "seek", payload: { position: 240 } });
    await rig.h.clock.advance(0);
    rig.avplay.finishSeek("PLAYER_ERROR_INVALID_OPERATION");
    await rig.h.clock.advance(0);
    assert.deepEqual(
        socket.sent.find((m) => m.command_id === "cmd-seek-fail" && m.type === "result"),
        { type: "result", command_id: "cmd-seek-fail", session_id: sessionId, status: "rejected", error: "seek_failed" },
    );

    // Display message & server restarting notice overlay + auto-dismiss.
    socket.frame({ type: "command", command_id: "cmd-msg", session_id: sessionId, name: "display_message", payload: { title: "Admin", message: "Dinner is ready" } });
    await rig.h.clock.advance(0);
    const withInfo = rig.views.at(-1);
    assert.ok(withInfo?.phase === "paused" || withInfo?.phase === "playing");
    assert.deepEqual(withInfo.remoteNotice, { title: "Admin", message: "Dinner is ready", tone: "info" });

    socket.frame({ type: "command", command_id: "cmd-restart", session_id: sessionId, name: "server_restarting", payload: {} });
    await rig.h.clock.advance(0);
    const withWarn = rig.views.at(-1);
    assert.ok(withWarn?.phase === "paused" || withWarn?.phase === "playing");
    assert.equal(withWarn.remoteNotice?.tone, "warning");
    assert.equal(withWarn.remoteNotice?.title, "Server restarting");

    await rig.h.clock.advance(10_000);
    const afterDismiss = rig.views.at(-1);
    assert.ok(afterDismiss?.phase === "paused" || afterDismiss?.phase === "playing");
    assert.equal(afterDismiss.remoteNotice, undefined);

    rig.controller.destroy();
});

test("chapter pictures update only the matching session, file and server index without transport commands", async () => {
    const rig = await controlRig();
    rig.h.fake.extraRoutes.unshift((method, path) => method === "GET" && path === "/watch/movie-1?file_id=42"
        ? { status: 200, body: { versions: [{ file_id: "42", chapters: [
            { index: 7, start_seconds: 0, end_seconds: 5 }, { index: 6, start_seconds: 5, end_seconds: 20 },
        ] }] } } : undefined);
    const socket = await startMovie(rig);
    const session_id = rig.server.sessions.keys().next().value as string;
    const payload = { session_id, file_id: 42, chapter_index: 6, thumbnail_url: "/art/ready", thumbnail_thumbhash: "AQID" };
    const frame = { type: "event", session_id, name: "chapter_thumbnail_ready", payload };
    const before = rig.views.length;
    const commands = [...rig.avplay.calls];
    for (const bad of [{ session_id: "old" }, { file_id: 43 }, { file_id: "42" }, { chapter_index: 1 }, { thumbnail_url: true }, { thumbnail_url: "javascript:foo" }]) {
        socket.frame({ ...frame, payload: { ...payload, ...bad } });
    }
    socket.frame({ ...frame, session_id: "old", payload: { ...payload, session_id: "old" } });
    assert.equal(rig.views.length, before);
    socket.frame(frame);
    const view = rig.views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.deepEqual(view.hud?.chapters, [
        { index: 7, title: undefined, seconds: 0 },
        { index: 6, title: undefined, seconds: 5, thumbnailUrl: "/art/ready", thumbnailThumbhash: "AQID" },
    ]);
    assert.deepEqual(rig.avplay.calls, commands);
    assert.equal(socket.sent.length, 1, "events have no acknowledgement");
    rig.controller.destroy();
});

test("remote starts preserve the server attempt, exact position, alternate-version refusal, and pause", async () => {
    const rig = await controlRig();
    await startMovie(rig, {
        ...MOVIE,
        startSeconds: 0,
        allowAlternateVersions: false,
        remotePlaybackAttemptId: "remote-attempt-1",
        remoteStartPaused: true,
        subtitle: { kind: "auto" },
        subtitleTrackId: "file:42:subtitle:1",
    });
    const start = rig.h.fake.requests.find(request => request.path === "/playback/start");
    assert.equal(start?.body?.playback_attempt_id, "remote-attempt-1");
    assert.equal(start?.body?.start_position, 0);
    assert.equal(start?.body?.allow_alternate_versions, false);
    assert.equal(start?.body?.subtitle_track_id, "file:42:subtitle:1");
    assert.equal(rig.controller.remoteState()?.subtitleTrackId, "file:42:subtitle:1");
    assert.equal(rig.h.fake.requests.some(request => request.path.endsWith("/replan")), false);
    assert.equal(rig.controller.remoteState()?.playbackAttemptId, "remote-attempt-1");
    assert.equal(rig.controller.remoteState()?.paused, true);
    rig.controller.destroy();
});

test("abandoning a remote start waits for the late stream it created to stop, and Try Again uses a new attempt id", async () => {
    const rig = await controlRig();
    const request = { ...MOVIE, allowAlternateVersions: false as const, remotePlaybackAttemptId: "remote-attempt-2", remoteStartPaused: true };
    const hold = rig.h.fake.hold("/playback/start");
    rig.controller.play(request);
    await rig.h.clock.advance(0);
    let released: boolean | undefined;
    void rig.controller.remoteAbandon("remote-attempt-2").then(value => { released = value; });
    await rig.h.clock.advance(0);
    assert.equal(rig.controller.remoteState(), undefined);
    assert.equal(released, undefined);
    hold.release();
    await rig.h.clock.advance(0);
    assert.equal(released, true);
    assert.equal(rig.h.fake.requests.filter(entry => entry.method === "DELETE").length, 1);

    rig.controller.play(request);
    await rig.h.clock.advance(0);
    const ids = rig.h.fake.requests.filter(entry => entry.path === "/playback/start").map(entry => entry.body?.playback_attempt_id);
    assert.equal(ids[0], "remote-attempt-2");
    assert.notEqual(ids[1], "remote-attempt-2");
    rig.controller.destroy();
});

test("a start whose answer cannot be read is not reported as released, and a refused one is", async () => {
    for (const [reply, released] of [[{ status: 200, body: { nonsense: true } }, false], [{ status: 404, body: {} }, true]] as const) {
        const rig = await controlRig();
        rig.h.fake.script("/playback/start", reply);
        rig.controller.play({ ...MOVIE, allowAlternateVersions: false, remotePlaybackAttemptId: "remote-attempt-3" });
        await rig.h.clock.advance(0);
        assert.equal(await rig.controller.remoteAbandon("remote-attempt-3"), released);
        rig.controller.destroy();
    }
});

test("a remote stop closes the player at its final position, and is accepted only once the server confirms it", async () => {
    for (const refused of [false, true]) {
        const rig = await controlRig();
        await startMovie(rig);
        const id = rig.controller.remoteState()?.sessionId;
        assert.ok(id !== undefined);
        rig.avplay.tick(42_000);
        const position = 42;
        if (refused) rig.h.fake.script(`/playback/${id}`, { status: 403, body: {} });
        assert.deepEqual(await rig.controller.remoteStop(), { accepted: !refused, sessionId: id, positionSeconds: position });
        assert.equal(rig.controller.remoteState(), undefined);
        assert.equal(rig.exits.length, 1);
        assert.equal(rig.h.fake.requests.filter(entry => entry.method === "DELETE").at(-1)?.body?.position, position);
        rig.controller.destroy();
    }
});

test("remote control pauses, resumes and seeks the real player, and is rejected with nothing playing", async () => {
    const rig = await controlRig();
    assert.deepEqual(await rig.controller.remoteControl("pause"), { status: "rejected", error: "no_active_session" });
    await startMovie(rig, { ...MOVIE, subtitle: { kind: "off" } });
    assert.equal(rig.controller.remoteState()?.subtitlesOff, true);
    assert.equal((await rig.controller.remoteControl("pause")).status, "completed");
    assert.equal(rig.avplay.state, "PAUSED");
    assert.equal((await rig.controller.remoteControl("unpause")).status, "completed");
    assert.equal(rig.avplay.state, "PLAYING");
    const seek = rig.controller.remoteControl("seek", 30);
    await rig.h.clock.advance(0);
    assert.equal(rig.avplay.calls.at(-1), "seekTo 30000");
    rig.avplay.finishSeek();
    assert.equal((await seek).status, "completed");
    rig.controller.destroy();
});

test("a start refused after the player closed leaves no stream, and Try Again does not open paused", async () => {
    const rig = await controlRig();
    const request = { ...MOVIE, allowAlternateVersions: false as const, remotePlaybackAttemptId: "remote-attempt-4", remoteStartPaused: true };
    rig.h.fake.script("/playback/start", { status: 403, body: {} });
    const held = rig.h.fake.hold("/playback/start");
    rig.controller.play(request);
    await rig.h.clock.advance(0);
    assert.equal(rig.controller.remoteState()?.paused, true);
    rig.controller.back();
    held.release();
    await rig.h.clock.advance(0);
    assert.equal(await rig.controller.remoteAbandon("remote-attempt-4"), true);
    rig.controller.play(request);
    assert.equal(rig.controller.remoteState()?.paused, false);
    rig.controller.destroy();
});

test("other screens get what the viewer sees now, not the last callback", async () => {
    const rig = await controlRig();
    rig.server.next.push({ durationSeconds: 5400 });
    await startMovie(rig);
    rig.avplay.tick(42_000);
    const shown = rig.controller.remoteState()?.positionSeconds;
    assert.ok(shown !== undefined);
    assert.equal(rig.controller.remoteState()?.durationSeconds, 5400, "catching up stops short of the end");
    const base = shown + 0.3;
    rig.avplay.positionMs = 42_480;
    assert.ok(Math.abs((rig.controller.remoteState()?.positionSeconds ?? 0) - base - 0.18) < 0.001, "0.48 s on, less the 0.3 s it takes to reach the viewer");
    rig.avplay.positionMs = 90_000;
    assert.ok(Math.abs((rig.controller.remoteState()?.positionSeconds ?? 0) - base) < 0.001, "a load or a seek keeps its own position");
    rig.avplay.positionMs = 42_480;
    assert.equal((await rig.controller.remoteControl("pause")).status, "completed");
    assert.ok(Math.abs((rig.controller.remoteState()?.positionSeconds ?? 0) - base) < 0.001);
    rig.controller.destroy();
});

/** AVPlay's own clock, which moves `delay` ms after Play. */
function run(rig: Awaited<ReturnType<typeof controlRig>>, delay = 0): (ms: number) => Promise<void> {
    let wait = delay;
    return async ms => {
        for (let passed = 0; passed < ms; passed += 10) {
            await rig.h.clock.advance(10);
            if (rig.avplay.state !== "PLAYING") wait = delay;
            else if (wait > 0) wait -= 10;
            else rig.avplay.positionMs += 10;
            if (rig.avplay.positionMs % 500 === 0 && rig.avplay.state === "PLAYING") rig.avplay.listener?.oncurrentplaytime?.(rig.avplay.positionMs);
        }
    };
}

test("a screen held for others stands on its frame without being paused, and starts when it is told to", async () => {
    const rig = await controlRig();
    await startMovie(rig);
    const pass = run(rig, 100);
    await pass(2_000);
    rig.controller.holdRemote();
    assert.equal(rig.avplay.state, "PAUSED");
    assert.deepEqual([rig.controller.remoteState()?.paused, rig.controller.remoteState()?.held, rig.views.at(-1)?.phase], [false, true, "playing"]);
    assert.equal(rig.controller.remoteScreen()?.isReady, false);
    await pass(340);
    rig.controller.keepHold();
    assert.equal(rig.controller.remoteScreen()?.isReady, false, "its frame may still be on its way");
    await pass(10);
    const parked = rig.controller.remoteScreen()!;
    assert.deepEqual([parked.isReady, parked.isRolling, parked.lead], [true, false, 0.38]);
    rig.controller.parkRemote(600);
    assert.equal(rig.avplay.calls.at(-1), "seekTo 600000");
    assert.equal(rig.controller.remoteScreen()?.isReady, false);
    rig.avplay.positionMs = 600_000;
    rig.avplay.finishSeek();
    assert.equal(rig.avplay.state, "PAUSED", "it waits for its start");
    rig.controller.keepHold();
    await pass(350);
    assert.deepEqual([rig.controller.remoteScreen()?.position, rig.controller.remoteScreen()?.isReady], [600, true]);
    const due = rig.h.clock.now() + 550;
    rig.controller.startRemote(0.55);
    await pass(240);
    assert.equal(rig.avplay.state, "PAUSED");
    await pass(20);
    assert.equal(rig.avplay.state, "PLAYING", "0.3 s before the start is due");
    assert.equal(rig.controller.remoteState()?.held, undefined);
    await pass(1_000);
    // It takes 0.1 s to move and 0.3 s to reach the viewer, so the next Play goes a little earlier.
    const screen = rig.controller.remoteScreen()!;
    assert.ok(Math.abs(screen.lead - 0.08 - 0.4) < 0.025, `${screen.lead}`);
    assert.ok(Math.abs(screen.position - 600 - (rig.h.clock.now() - due) / 1000 + 0.1) < 0.025, `${screen.position}`);
    rig.controller.destroy();
});

test("what a Play takes here is kept for the next launch, and forgotten once a start is half a second off", async () => {
    const stored = new Map<string, string>();
    const publicStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
    for (const [delay, before, after] of [[300, 0.3, 0.6], [900, 0.6, 0.3], [100, 0.3, 0.4]] as const) {
        const rig = await controlRig({ publicStorage });
        await startMovie(rig);
        const pass = run(rig, delay);
        await pass(1_000 + delay);
        rig.controller.holdRemote();
        await pass(400);
        assert.ok(Math.abs(rig.controller.remoteScreen()!.lead - 0.08 - before) < 0.03, `${delay}: ${rig.controller.remoteScreen()!.lead}`);
        rig.controller.startRemote(1.1);
        for (let turn = 0; turn < 10; turn++) { rig.controller.keepHold(); await pass(200); }
        assert.ok(Math.abs(rig.controller.remoteScreen()!.lead - 0.08 - after) < 0.03, `${delay}: ${rig.controller.remoteScreen()!.lead}`);
        rig.controller.destroy();
    }
    assert.ok(Math.abs(Number(stored.get("auger.remote.playDelay")) - 0.4) < 0.03);
});

test("a hold that nobody renews plays on after a second, also in the middle of its seek", async () => {
    for (const seeks of [false, true]) {
        const rig = await controlRig();
        await startMovie(rig);
        const pass = run(rig);
        await pass(1_000);
        if (seeks) rig.controller.parkRemote(600);
        else rig.controller.holdRemote();
        await pass(1_000);
        assert.equal(rig.avplay.state, "PAUSED");
        await pass(200);
        if (seeks) {
            assert.equal(rig.avplay.state, "PAUSED", "AVPlay takes no Play during a seek");
            rig.avplay.finishSeek();
        }
        assert.equal(rig.avplay.state, "PLAYING");
        assert.equal(rig.controller.remoteState()?.held, undefined);
        rig.controller.destroy();
    }
});

test("a seek that freezes the TV does not end the hold", async () => {
    const rig = await controlRig();
    await startMovie(rig);
    await run(rig)(1_000);
    rig.controller.parkRemote(600);
    // No timer runs for three seconds, and then the seek is over.
    (rig.h.clock as unknown as { time: number }).time += 3_000;
    rig.avplay.finishSeek();
    await rig.h.clock.advance(300);
    assert.deepEqual([rig.avplay.state, rig.controller.remoteState()?.held], ["PAUSED", true]);
    await rig.h.clock.advance(1_200);
    assert.equal(rig.avplay.state, "PLAYING", "and without a leader it still plays on");
    rig.controller.destroy();
});

test("a pause ends a hold, and the start that was to follow does not undo it", async () => {
    const rig = await controlRig();
    await startMovie(rig);
    const pass = run(rig);
    await pass(1_000);
    rig.controller.holdRemote();
    await pass(400);
    rig.controller.startRemote(0.5);
    assert.equal((await rig.controller.remoteControl("pause")).status, "completed");
    await pass(3_000);
    assert.deepEqual([rig.avplay.state, rig.controller.remoteState()?.paused, rig.controller.remoteState()?.held], ["PAUSED", true, undefined]);
    rig.controller.destroy();
});

test("a TV that is left during a hold comes back playing", async () => {
    const rig = await controlRig();
    await startMovie(rig);
    rig.controller.holdRemote();
    assert.equal(rig.avplay.state, "PAUSED");
    rig.controller.suspend();
    assert.equal(rig.controller.remoteScreen(), undefined);
    assert.deepEqual([rig.controller.remoteState()?.paused, rig.controller.remoteState()?.held], [false, undefined]);
    await rig.h.clock.advance(3_000);
    rig.controller.restore();
    await rig.h.clock.advance(0);
    rig.avplay.finishRestore();
    await rig.h.clock.advance(0);
    assert.equal(rig.avplay.state, "PLAYING");
    rig.controller.destroy();
});

test("a seek queued behind a hold's own plays on when the hold ends meanwhile", async () => {
    const rig = await controlRig();
    await startMovie(rig);
    rig.controller.parkRemote(600);
    rig.controller.seekToSeconds(700);
    await rig.h.clock.advance(1_200);
    rig.avplay.finishSeek();
    await rig.h.clock.advance(0);
    assert.equal(rig.avplay.calls.at(-1), "seekTo 700000");
    rig.avplay.finishSeek();
    assert.equal(rig.avplay.state, "PLAYING");
    rig.controller.destroy();
});

test("a start that joins others opens where they will be and holds its first frame", async () => {
    const rig = await controlRig();
    const line = 100 - rig.h.clock.now() / 1000;
    await startMovie(rig, { ...MOVIE, startSeconds: 100, allowAlternateVersions: false, remotePlaybackAttemptId: "remote-join", remoteStartPaused: false, remoteAim: { line, setup: 2, bitrateKbps: 8_000 } });
    const start = rig.h.fake.requests.find(request => request.path === "/playback/start");
    assert.ok(Math.abs(start?.body?.start_position as number - 102.4) < 0.05, `${start?.body?.start_position}`);
    assert.equal(rig.avplay.state, "PAUSED");
    assert.deepEqual([rig.controller.remoteState()?.paused, rig.controller.remoteState()?.held], [false, true]);
    assert.ok(rig.views.every(view => view.phase !== "paused"), "nothing says that it was paused");
    rig.controller.destroy();
});

test("the player's clock is mapped to the original file on a stream that starts later in it", async () => {
    const rig = await controlRig();
    rig.server.next.push({ timeline: { source_start_seconds: 600, player_start_seconds: 0, timeline_offset_seconds: 600 } });
    await startMovie(rig, { ...MOVIE, startSeconds: 600 });
    rig.avplay.tick(6_000);
    rig.avplay.positionMs = 6_480;
    assert.ok(Math.abs((rig.controller.remoteState()?.positionSeconds ?? 0) - 606.18) < 0.001);
    rig.controller.destroy();
});

test("plain stop sends result before closing and exits; admin terminate stops reconnecting and shows reason", async () => {
    const rig1 = await controlRig();
    const socket1 = await startMovie(rig1);
    const sessionId1 = rig1.server.sessions.keys().next().value as string;
    socket1.frame({ type: "command", command_id: "cmd-stop", session_id: sessionId1, name: "stop", payload: {} });
    await rig1.h.clock.advance(0);
    assert.equal(socket1.sent.some((m) => m.command_id === "cmd-stop" && m.type === "result" && m.status === "completed"), true);
    assert.equal(socket1.closedWith?.code, 1000);
    assert.deepEqual(rig1.exits, ["end:ended_by_server"]);
    rig1.controller.destroy();

    const rig2 = await controlRig();
    const socket2 = await startMovie(rig2);
    const sessionId2 = rig2.server.sessions.keys().next().value as string;
    socket2.frame({
        type: "command",
        command_id: "cmd-term",
        session_id: sessionId2,
        name: "terminate",
        issued_by: { kind: "admin" },
        reason: "Server maintenance",
        payload: {},
    });
    await rig2.h.clock.advance(0);
    assert.equal(socket2.sent.some((m) => m.command_id === "cmd-term" && m.type === "result" && m.status === "completed"), true);
    const errorView = rig2.views.at(-1);
    assert.equal(errorView?.phase, "error");
    assert.deepEqual(errorView.error, {
        kind: "terminal",
        reason: "session_terminated",
        message: "Server maintenance",
        retryable: false,
    });
    assert.equal(rig2.h.fake.requests.some((req) => req.method === "DELETE" && req.path === `/playback/${sessionId2}`), false);
    const socketsBefore = rig2.sockets.length;
    await rig2.h.clock.advance(60_000);
    assert.equal(rig2.sockets.length, socketsBefore, "terminated session does not reconnect");
    rig2.controller.destroy();
});

test("Watch Party rejects transport commands while still honoring notices and admin stop/terminate", async () => {
    const rig = await controlRig();
    const socket = await startMovie(rig, {
        ...MOVIE,
        watchParty: true,
        watchPartyContext: { roomId: "room-1", selectionRevision: 1, contentId: MOVIE.contentId, fileId: MOVIE.fileId, startPosition: 0 },
    });
    const sessionId = rig.server.sessions.keys().next().value as string;

    for (const [id, name, payload] of [
        ["wp-pause", "pause", {}],
        ["wp-unpause", "unpause", {}],
        ["wp-toggle", "play_pause", {}],
        ["wp-seek", "seek", { position: 60 }],
    ] as const) {
        socket.frame({ type: "command", command_id: id, session_id: sessionId, name, payload });
    }
    await rig.h.clock.advance(0);
    for (const id of ["wp-pause", "wp-unpause", "wp-toggle", "wp-seek"]) {
        assert.deepEqual(
            socket.sent.find((m) => m.command_id === id && m.type === "result"),
            { type: "result", command_id: id, session_id: sessionId, status: "rejected", error: "watch_party_active" },
        );
    }

    socket.frame({ type: "command", command_id: "wp-shutdown", session_id: sessionId, name: "server_shutting_down", payload: { message: "Shutting down in 1m" } });
    await rig.h.clock.advance(0);
    const view = rig.views.at(-1);
    assert.ok(view?.phase === "playing" || view?.phase === "paused");
    assert.equal(view.remoteNotice?.message, "Shutting down in 1m");

    socket.frame({ type: "command", command_id: "wp-term", session_id: sessionId, name: "terminate", issued_by: { kind: "admin" }, payload: {} });
    await rig.h.clock.advance(0);
    assert.equal(rig.views.at(-1)?.phase, "error");
    rig.controller.destroy();
});

test("PlaybackControlSocket handles capabilities unavailable, close codes 4001-4004, 410 paused timeout, 503 Retry-After, visibility, and authority", async () => {
    // Capabilities unavailable skips socket completely.
    const unavailableRig = await controlRig({ available: false });
    unavailableRig.controller.play(MOVIE);
    await unavailableRig.h.clock.advance(0);
    unavailableRig.avplay.finishPrepare();
    await unavailableRig.h.clock.advance(0);
    assert.equal(unavailableRig.sockets.length, 0);
    unavailableRig.controller.destroy();

    // Direct PlaybackControlSocket lifecycle checks with ManualClock.
    const clock = new ManualClock();
    const h = await connected({ clock, fake: new FakeSilo(clock) });
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    if (owner.hasPin) assert.deepEqual(await h.core.profiles.verifyPin(owner.id, "2468"), { status: "verified" });

    let capStep = 0;
    let ticketStep = 0;
    h.fake.extraRoutes.unshift((method, path) => {
        if (method === "GET" && path === "/playback/sessions/control/capabilities") {
            capStep += 1;
            if (capStep <= 2) {
                return { status: 503, headers: { "retry-after": "30" }, body: { title: "Busy", status: 503 } };
            }
            return {
                status: 200,
                body: { state: "available", available: true, allowed: true, protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL },
            };
        }
        if (method === "POST" && path === "/playback/sessions/s1/control/ws-ticket") {
            ticketStep += 1;
            if (ticketStep === 1) {
                return { status: 503, headers: { "retry-after": "5" }, body: { title: "Resuming", status: 503 } };
            }
            if (ticketStep === 7) {
                return problem(410, "playback_session_paused_timeout", "Paused too long");
            }
            return {
                status: 200,
                body: {
                    ticket: `${TICKET_VALUE.slice(0, 40)}_${String(ticketStep).padStart(2, "0")}`,
                    expires_in: 30,
                    max_connection_seconds: 120,
                    protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL,
                },
            };
        }
        if (method === "POST" && (path === "/playback/sessions/s2/control/ws-ticket" || path === "/playback/sessions/s3/control/ws-ticket")) {
            return {
                status: 200,
                body: { ticket: TICKET_VALUE, expires_in: 30, max_connection_seconds: 120, protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL },
            };
        }
        return undefined;
    });

    const sockets: FakeControlSocket[] = [];
    const endedSessions: { reason: string; status: number | undefined }[] = [];
    const control = new PlaybackControlSocket({
        session: h.core.session,
        client: { name: "Auger-Tizen", version: "0.27.0" },
        clock,
        socket: (url, protocols) => {
            const ws = new FakeControlSocket(url, protocols);
            sockets.push(ws);
            return ws;
        },
        onCommand: () => ({ status: "completed" }),
        onSessionEnded: (reason, error) => endedSessions.push({ reason, status: error.status }),
    });

    // Step 0: Two 503 Retry-After: 30 capabilities responses each wait 30s on the socket retry loop before retrying.
    control.attach({ sessionId: "s1", installationId: "inst-1" });
    await clock.advance(0);
    assert.equal(capStep, 1);
    await clock.advance(29_000);
    assert.equal(capStep, 1);
    assert.equal(ticketStep, 0);
    await clock.advance(1_000);
    assert.equal(capStep, 2);
    assert.equal(ticketStep, 0);
    await clock.advance(29_000);
    assert.equal(capStep, 2);
    assert.equal(ticketStep, 0);
    await clock.advance(1_000);
    assert.equal(capStep, 3);
    assert.equal(ticketStep, 1);
    assert.equal(sockets.length, 0);

    // Step 1: 503 Retry-After: 5 on ticket waits 5s before retrying.
    await clock.advance(4_000);
    assert.equal(sockets.length, 0);
    await clock.advance(1_000);
    assert.equal(sockets.length, 1);

    // Step 2: 4001 access_changed reconnects immediately.
    sockets[0]!.open();
    await clock.advance(0);
    sockets[0]!.closeFromServer(PLAYBACK_CONTROL_CLOSE_ACCESS_CHANGED, "access_changed");
    await clock.advance(0);
    assert.equal(sockets.length, 2);

    // Step 3: 4003 lifetime_ended reconnects immediately.
    sockets[1]!.open();
    await clock.advance(0);
    sockets[1]!.closeFromServer(PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED, "lifetime_ended");
    await clock.advance(0);
    assert.equal(sockets.length, 3);

    // Step 4: Consecutive 4004 authority_unavailable closes back off exponentially (1s, 2s) instead of resetting on open.
    sockets[2]!.open();
    await clock.advance(0);
    sockets[2]!.closeFromServer(PLAYBACK_CONTROL_CLOSE_AUTHORITY_UNAVAILABLE, "authority_unavailable");
    await clock.advance(500);
    assert.equal(sockets.length, 3);
    await clock.advance(500);
    assert.equal(sockets.length, 4);
    sockets[3]!.open();
    await clock.advance(0);
    sockets[3]!.closeFromServer(PLAYBACK_CONTROL_CLOSE_AUTHORITY_UNAVAILABLE, "authority_unavailable");
    await clock.advance(1_500);
    assert.equal(sockets.length, 4);
    await clock.advance(500);
    assert.equal(sockets.length, 5);

    // Step 5: suspend/restore closes and reconnects, hitting 410 paused_timeout.
    sockets[4]!.open();
    await clock.advance(0);
    control.setVisible(false);
    await clock.advance(0);
    assert.equal(sockets[4]!.closedWith?.code, 1000);
    control.setVisible(true);
    await clock.advance(0);
    assert.deepEqual(endedSessions, [{ reason: "paused_timeout", status: 410 }]);

    // Step 6: 4002 credential_invalid stops reconnecting permanently for that session.
    control.attach({ sessionId: "s2", installationId: "inst-1" });
    await clock.advance(0);
    const s2Socket = sockets.at(-1)!;
    s2Socket.open();
    await clock.advance(0);
    s2Socket.closeFromServer(PLAYBACK_CONTROL_CLOSE_CREDENTIAL_INVALID, "credential_invalid");
    const countAfter4002 = sockets.length;
    await clock.advance(60_000);
    assert.equal(sockets.length, countAfter4002);

    // Step 7: Authority change tears down active connection immediately.
    control.attach({ sessionId: "s3", installationId: "inst-1" });
    await clock.advance(0);
    const s3Socket = sockets.at(-1)!;
    s3Socket.open();
    await clock.advance(0);
    await h.core.session.logout();
    assert.equal(s3Socket.closedWith?.code, 1000);
    control.stop();
});

test("PlaybackController rebinds control socket after recovery mints a replacement session and handles suspend/restore", async () => {
    const rig = await controlRig();
    const firstSocket = await startMovie(rig);
    const firstSession = rig.server.sessions.keys().next().value as string;
    assert.ok(firstSocket.url.includes(`/playback/sessions/${firstSession}/control/ws`));

    // Suspend closes socket; restore reconnects, rejecting transport commands until AVPlay warmRestore completes.
    rig.controller.suspend();
    await rig.h.clock.advance(0);
    assert.equal(firstSocket.closedWith?.code, 1000);
    rig.controller.restore();
    await rig.h.clock.advance(0);
    const restoredSocket = rig.sockets.at(-1)!;
    assert.notEqual(restoredSocket, firstSocket);
    restoredSocket.open();
    await rig.h.clock.advance(0);
    restoredSocket.frame({ type: "command", command_id: "cmd-during-restore", session_id: firstSession, name: "seek", payload: { position: 120 } });
    await rig.h.clock.advance(0);
    assert.deepEqual(
        restoredSocket.sent.find((m) => m.command_id === "cmd-during-restore" && m.type === "result"),
        { type: "result", command_id: "cmd-during-restore", session_id: firstSession, status: "rejected", error: "seek_unavailable" },
    );
    rig.avplay.finishRestore();
    await rig.h.clock.advance(0);

    // Trigger session loss (404 on progress) so recovery starts a fresh replacement session.
    rig.h.fake.script(`/playback/${firstSession}/progress`, problem(404, "not_found", "Gone"));
    await rig.h.clock.advance(10_000);
    await rig.h.clock.advance(5_000);
    rig.avplay.finishPrepare();
    await rig.h.clock.advance(0);

    const sessions = [...rig.server.sessions.keys()];
    assert.ok(sessions.length >= 2, "expected recovery to mint a replacement session");
    const replacementSession = sessions.at(-1)!;
    const reboundSocket = rig.sockets.at(-1)!;
    assert.ok(reboundSocket.url.includes(`/playback/sessions/${replacementSession}/control/ws`));
    assert.equal(restoredSocket.closedWith?.code, 1000);
    rig.controller.destroy();
});

test("a control ticket refused after a long pause records HTTP 410 and ends playback without retrying", async () => {
    registerSourceCatalogs();
    const rig = await controlRig();
    try {
        const socket = await startMovie(rig);
        const sessionId = rig.server.sessions.keys().next().value as string;
        const ticketPath = `/playback/sessions/${sessionId}/control/ws-ticket`;
        rig.controller.setPaused(true);
        await rig.h.clock.advance(0);
        assert.equal(rig.views.at(-1)?.phase, "paused");

        const requestCount = rig.h.fake.requests.length;
        rig.h.fake.script(ticketPath, problem(410, "playback_session_paused_timeout", "Paused too long"));
        socket.closeFromServer(PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED, "lifetime_ended");
        await rig.h.clock.advance(60_000);

        const view = rig.views.at(-1);
        assert.ok(view?.phase === "error");
        assert.deepEqual(view.error, {
            kind: "terminal",
            reason: "playback_session_paused_timeout",
            message: "Playback stopped because it was paused for too long. Start playing again.",
            retryable: false,
        });
        assert.equal(view.retryable, false);
        assert.deepEqual(
            rig.h.fake.requests.slice(requestCount).map((request) => request.path)
                .filter((path) => path.startsWith("/playback/")),
            [ticketPath],
        );
        assert.equal(rig.h.fake.requests.filter((request) => request.path === "/playback/start").length, 1);
        const trace = rig.controller.incidentTrace();
        assert.ok(trace !== undefined);
        assert.equal(playbackIncident(trace, view.error)?.http, 410);
    } finally {
        rig.controller.destroy();
    }
});

test("a pause timeout on the control ticket supersedes an earlier replan status in the incident", async () => {
    const rig = await controlRig();
    try {
        const socket = await startMovie(rig);
        const sessionId = rig.server.sessions.keys().next().value as string;
        const ticketPath = `/playback/sessions/${sessionId}/control/ws-ticket`;
        rig.controller.setPaused(true);
        await rig.h.clock.advance(0);
        rig.h.fake.script(`/playback/${sessionId}/replan`, {
            ...problem(503, "unavailable", "Busy"),
            headers: { "retry-after": "30" },
        });
        rig.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await rig.h.clock.advance(2_000);
        assert.equal(rig.controller.incidentTrace()?.http, 503);

        const requestCount = rig.h.fake.requests.length;
        rig.h.fake.script(ticketPath, problem(410, "playback_session_paused_timeout", "Paused too long"));
        socket.closeFromServer(PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED, "lifetime_ended");
        await rig.h.clock.advance(60_000);

        const view = rig.views.at(-1);
        assert.ok(view?.phase === "error" && view.error.kind === "terminal");
        assert.equal(view.error.reason, "playback_session_paused_timeout");
        assert.equal(view.retryable, false);
        const trace = rig.controller.incidentTrace();
        assert.ok(trace !== undefined);
        assert.equal(playbackIncident(trace, view.error)?.http, 410);
        assert.deepEqual(
            rig.h.fake.requests.slice(requestCount).map((request) => request.path)
                .filter((path) => path.startsWith("/playback/")),
            [ticketPath],
        );
    } finally {
        rig.controller.destroy();
    }
});

test("a retired control socket drops a late pause timeout after replacement playback starts", async () => {
    const rig = await controlRig();
    try {
        const socket = await startMovie(rig);
        const sessionId = rig.server.sessions.keys().next().value as string;
        const ticketPath = `/playback/sessions/${sessionId}/control/ws-ticket`;
        rig.h.fake.script(ticketPath, problem(410, "playback_session_paused_timeout", "Paused too long"));
        const held = rig.h.fake.hold(ticketPath, true);
        socket.closeFromServer(PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED, "lifetime_ended");
        await rig.h.clock.advance(0);
        assert.equal(rig.h.fake.heldReplies, 1);

        const replacement = await startMovie(rig, { ...MOVIE, title: "Replacement movie" });
        assert.notEqual(replacement.url, socket.url);
        const traceBeforeReply = rig.controller.incidentTrace();
        assert.ok(traceBeforeReply !== undefined);
        assert.equal(rig.views.at(-1)?.phase, "playing");

        held.release();
        await rig.h.clock.advance(0);

        assert.equal(rig.h.fake.heldReplies, 0);
        assert.equal(rig.views.at(-1)?.phase, "playing");
        assert.deepEqual(rig.controller.incidentTrace(), traceBeforeReply);
        assert.equal(rig.h.fake.requests.filter((request) => request.path === "/playback/start").length, 2);
    } finally {
        rig.controller.destroy();
    }
});

test("advertises paused_timeout_v1, handles 410 paused timeout on progress, localizes fallback notices, and reconnects after transient restore failure", async () => {
    registerSourceCatalogs();
    setAppLanguage("de");
    try {
        const rig = await controlRig();
        const socket = await startMovie(rig);
        const sessionId = rig.server.sessions.keys().next().value as string;

        // S1: paused_timeout_v1 advertised on start.
        const startReq = rig.h.fake.requests.find((req) => req.path === "/playback/start");
        assert.ok(Array.isArray(startReq?.body?.client_features) && startReq.body.client_features.includes("paused_timeout_v1"));

        // S4: fallback notice uses selected language while server-supplied text stays intact.
        socket.frame({ type: "command", command_id: "cmd-de-restart", session_id: sessionId, name: "server_restarting", payload: {} });
        await rig.h.clock.advance(0);
        const deView = rig.views.at(-1);
        assert.ok(deView?.phase === "playing" || deView?.phase === "paused");
        assert.notEqual(deView.remoteNotice?.title, "Server restarting");
        socket.frame({ type: "command", command_id: "cmd-custom", session_id: sessionId, name: "display_message", payload: { title: "Custom", message: "Keep verbatim" } });
        await rig.h.clock.advance(0);
        const customView = rig.views.at(-1);
        assert.ok(customView?.phase === "playing" || customView?.phase === "paused");
        assert.equal(customView.remoteNotice?.title, "Custom");
        assert.equal(customView.remoteNotice?.message, "Keep verbatim");

        // S3: transient 503s during foreground restore fail revalidation, recover under the same session ID, and re-enable control socket.
        rig.controller.suspend();
        await rig.h.clock.advance(0);
        const countBeforeRestore = rig.sockets.length;
        const busy503 = { status: 503, body: { title: "Busy", status: 503 } };
        rig.h.fake.script("/playback/capabilities", busy503, busy503);
        rig.controller.restore();
        await rig.h.clock.advance(5_000);
        rig.avplay.finishPrepare();
        await rig.h.clock.advance(0);
        if (rig.avplay.calls.at(-1)?.startsWith("seekTo")) {
            rig.avplay.finishSeek();
            await rig.h.clock.advance(0);
        }
        assert.ok(rig.sockets.length > countBeforeRestore, "control socket reconnects after same-session recovery");
        assert.ok(rig.sockets.at(-1)!.url.includes(`/playback/sessions/${sessionId}/control/ws`));

        // S1: 410 playback_session_paused_timeout on progress surfaces localized paused-timeout error.
        rig.h.fake.script(`/playback/${sessionId}/progress`, problem(410, "playback_session_paused_timeout", "Paused too long"));
        await rig.h.clock.advance(10_000);
        const pausedView = rig.views.at(-1);
        assert.equal(pausedView?.phase, "error");
        assert.equal(pausedView.error.kind, "terminal");
        assert.equal(pausedView.error.reason, "playback_session_paused_timeout");
        assert.equal(pausedView.error.message.includes("pausiert"), true);

        rig.controller.destroy();
    } finally {
        setAppLanguage("en");
    }
});

test("out-of-window remote seek waits for reanchor playback start and rejects when replan fails", async () => {
    const partialTimeline = { timeline: { can_seek_anywhere: true, seek_window_end_seconds: 60 } };

    // Case 1: Successful out-of-window seek completes only after replacement stream finishes preparing and starts.
    const okRig = await controlRig();
    okRig.server.next.push(partialTimeline, {
        timeline: {
            source_start_seconds: 600,
            player_start_seconds: 0,
            timeline_offset_seconds: 600,
            stream_origin_seconds: 600,
            can_seek_anywhere: true,
            seek_window_end_seconds: 660,
        },
    });
    const okSocket = await startMovie(okRig);
    const okSession = okRig.server.sessions.keys().next().value as string;
    okSocket.frame({ type: "command", command_id: "cmd-reanchor-ok", session_id: okSession, name: "seek", payload: { position: 600 } });
    await okRig.h.clock.advance(0);
    assert.equal(okSocket.sent.some((m) => m.command_id === "cmd-reanchor-ok" && m.type === "result"), false, "waits for replacement stream prepare");
    okRig.avplay.finishPrepare();
    await okRig.h.clock.advance(0);
    if (okRig.avplay.calls.at(-1)?.startsWith("seekTo")) {
        okRig.avplay.finishSeek();
        await okRig.h.clock.advance(0);
    }
    assert.deepEqual(
        okSocket.sent.find((m) => m.command_id === "cmd-reanchor-ok" && m.type === "result"),
        { type: "result", command_id: "cmd-reanchor-ok", session_id: okSession, status: "completed" },
    );
    okRig.controller.destroy();

    // Case 2: Refused out-of-window seek replan reports rejected rather than completed.
    const failRig = await controlRig();
    failRig.server.next.push(partialTimeline, { terminal: "transcode_unavailable", retryable: false });
    const failSocket = await startMovie(failRig);
    const failSession = failRig.server.sessions.keys().next().value as string;
    failSocket.frame({ type: "command", command_id: "cmd-reanchor-fail", session_id: failSession, name: "seek", payload: { position: 600 } });
    await failRig.h.clock.advance(0);
    assert.deepEqual(
        failSocket.sent.find((m) => m.command_id === "cmd-reanchor-fail" && m.type === "result"),
        { type: "result", command_id: "cmd-reanchor-fail", session_id: failSession, status: "rejected", error: "seek_failed" },
    );
    failRig.controller.destroy();

    // Case 3: HTTP 403 during out-of-window seek replan still sends result: rejected before teardown.
    const httpErrRig = await controlRig();
    httpErrRig.server.next.push(partialTimeline);
    const httpErrSocket = await startMovie(httpErrRig);
    const httpErrSession = httpErrRig.server.sessions.keys().next().value as string;
    httpErrRig.h.fake.script(`/playback/${httpErrSession}/replan`, problem(403, "forbidden", "Denied"));
    httpErrSocket.frame({ type: "command", command_id: "cmd-reanchor-403", session_id: httpErrSession, name: "seek", payload: { position: 600 } });
    await httpErrRig.h.clock.advance(0);
    assert.deepEqual(
        httpErrSocket.sent.find((m) => m.command_id === "cmd-reanchor-403" && m.type === "result"),
        { type: "result", command_id: "cmd-reanchor-403", session_id: httpErrSession, status: "rejected", error: "seek_failed" },
    );
    httpErrRig.controller.destroy();

    // Case 4: Pressing Back during an acknowledged in-window seek sends result: rejected before closing socket.
    const cancelRig = await controlRig();
    const cancelSocket = await startMovie(cancelRig);
    const cancelSession = cancelRig.server.sessions.keys().next().value as string;
    cancelSocket.frame({ type: "command", command_id: "cmd-inwindow-back", session_id: cancelSession, name: "seek", payload: { position: 120 } });
    await cancelRig.h.clock.advance(0);
    assert.equal(cancelSocket.sent.some((m) => m.command_id === "cmd-inwindow-back" && m.type === "ack"), true);
    cancelRig.controller.back();
    await cancelRig.h.clock.advance(0);
    assert.deepEqual(
        cancelSocket.sent.find((m) => m.command_id === "cmd-inwindow-back" && m.type === "result"),
        { type: "result", command_id: "cmd-inwindow-back", session_id: cancelSession, status: "rejected", error: "seek_failed" },
    );
    cancelRig.controller.destroy();

    // Case 5: Suspending during an acknowledged in-window seek rejects the pending command before closing socket.
    const suspendRig = await controlRig();
    const suspendSocket = await startMovie(suspendRig);
    const suspendSession = suspendRig.server.sessions.keys().next().value as string;
    suspendSocket.frame({ type: "command", command_id: "cmd-inwindow-suspend", session_id: suspendSession, name: "seek", payload: { position: 120 } });
    await suspendRig.h.clock.advance(0);
    assert.equal(suspendSocket.sent.some((m) => m.command_id === "cmd-inwindow-suspend" && m.type === "ack"), true);
    suspendRig.controller.suspend();
    await suspendRig.h.clock.advance(0);
    assert.deepEqual(
        suspendSocket.sent.find((m) => m.command_id === "cmd-inwindow-suspend" && m.type === "result"),
        { type: "result", command_id: "cmd-inwindow-suspend", session_id: suspendSession, status: "rejected", error: "playback_suspended" },
    );
    suspendRig.controller.destroy();

    // Case 6: 410 playback_session_paused_timeout during recovery replan surfaces terminal paused-timeout error without starting a new session.
    const recRig = await controlRig();
    const recSocket = await startMovie(recRig);
    const recSession = recRig.server.sessions.keys().next().value as string;
    recRig.h.fake.script(`/playback/${recSession}/replan`, problem(410, "playback_session_paused_timeout", "Paused too long"));
    recRig.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await recRig.h.clock.advance(2_000);
    const recView = recRig.views.at(-1);
    assert.equal(recView?.phase, "error");
    assert.equal(recView.error.kind, "terminal");
    assert.equal(recView.error.reason, "playback_session_paused_timeout");
    assert.equal(recRig.server.sessions.size, 1, "does not start a replacement session after paused timeout");
    assert.equal(recSocket.closedWith?.code, 1000);
    recRig.controller.destroy();

    // Case 7: A replayed command arriving on a reconnected socket while the original execution is still in flight is deduplicated.
    const dupRig = await controlRig();
    const firstSock = await startMovie(dupRig);
    const dupSession = dupRig.server.sessions.keys().next().value as string;
    let seekCalls = 0;
    const origSeek = dupRig.avplay.seekTo.bind(dupRig.avplay);
    dupRig.avplay.seekTo = (ms, ok, err) => {
        seekCalls += 1;
        origSeek(ms, ok, err);
    };
    firstSock.frame({ type: "command", command_id: "cmd-reconnect-dup", session_id: dupSession, name: "seek", payload: { position: 90 } });
    await dupRig.h.clock.advance(0);
    assert.equal(seekCalls, 1);
    firstSock.closeFromServer(1006, "network_drop");
    await dupRig.h.clock.advance(1_000);
    assert.equal(dupRig.sockets.length, 2, "reconnected control socket while seek still pending");
    const secondSock = dupRig.sockets[1]!;
    secondSock.open();
    await dupRig.h.clock.advance(0);
    // Positive control: prove the replacement socket actively receives and acknowledges commands.
    secondSock.frame({ type: "command", command_id: "cmd-live-check", session_id: dupSession, name: "show_notice", payload: { message: "Check" } });
    await dupRig.h.clock.advance(0);
    assert.equal(secondSock.sent.some((m) => m.command_id === "cmd-live-check" && m.type === "ack"), true);
    secondSock.frame({ type: "command", command_id: "cmd-reconnect-dup", session_id: dupSession, name: "seek", payload: { position: 90 } });
    await dupRig.h.clock.advance(0);
    assert.equal(seekCalls, 1, "does not re-dispatch in-flight command on reconnected socket");
    assert.equal(secondSock.sent.some((m) => m.command_id === "cmd-reconnect-dup"), false);
    dupRig.avplay.finishSeek();
    await dupRig.h.clock.advance(0);
    secondSock.frame({ type: "command", command_id: "cmd-reconnect-dup", session_id: dupSession, name: "seek", payload: { position: 90 } });
    await dupRig.h.clock.advance(0);
    assert.equal(seekCalls, 1, "keeps command deduplicated after in-flight execution settles");
    // Aging cmd-reconnect-dup out of the 256-entry seenCommands window proves it was removed from inFlightCommands.
    for (let i = 0; i < 256; i++) {
        secondSock.frame({ type: "command", command_id: `cmd-evict-${i}`, session_id: dupSession, name: "show_notice", payload: { message: "Fill" } });
    }
    await dupRig.h.clock.advance(0);
    secondSock.frame({ type: "command", command_id: "cmd-reconnect-dup", session_id: dupSession, name: "seek", payload: { position: 90 } });
    await dupRig.h.clock.advance(0);
    assert.equal(seekCalls, 2, "settled command aged out of bounded history rather than leaking in-flight");
    dupRig.avplay.finishSeek();
    dupRig.controller.destroy();

    // Case 8: Late completion of a command from a previous session cannot clear a replacement session's in-flight command with the same ID.
    const epochRig = await controlRig();
    const resolvers: Array<() => void> = [];
    let epochDispatches = 0;
    const epochSockets: FakeControlSocket[] = [];
    const epochControl = new PlaybackControlSocket({
        session: epochRig.h.core.session,
        client: { name: "Auger-Tizen", version: "0.1.0" },
        clock: epochRig.h.clock,
        socket: (url, protocols) => {
            const s = new FakeControlSocket(url, protocols);
            epochSockets.push(s);
            return s;
        },
        onCommand: () => {
            epochDispatches += 1;
            return new Promise((resolve) => {
                resolvers.push(() => resolve({ status: "completed" }));
            });
        },
    });
    epochControl.attach({ sessionId: "sess-old", installationId: "inst-1" });
    await epochRig.h.clock.advance(0);
    epochSockets[0]!.open();
    await epochRig.h.clock.advance(0);
    epochSockets[0]!.frame({ type: "command", command_id: "cmd-shared", session_id: "sess-old", name: "pause" });
    await epochRig.h.clock.advance(0);
    assert.equal(epochDispatches, 1);

    epochControl.attach({ sessionId: "sess-new", installationId: "inst-1" });
    await epochRig.h.clock.advance(0);
    epochSockets[1]!.open();
    await epochRig.h.clock.advance(0);
    epochSockets[1]!.frame({ type: "command", command_id: "cmd-shared", session_id: "sess-new", name: "pause" });
    await epochRig.h.clock.advance(0);
    assert.equal(epochDispatches, 2);

    // Resolve the old session's command first, then age cmd-shared out of the 256-entry seenCommands
    // ring so any stale deletion of inFlightCommands cannot be masked by seenCommands.
    resolvers[0]!();
    await epochRig.h.clock.advance(0);
    for (let i = 0; i < 256; i++) {
        epochSockets[1]!.frame({ type: "command", command_id: `cmd-epoch-evict-${i}`, session_id: "sess-new", name: "pause" });
        await epochRig.h.clock.advance(0);
        resolvers[i + 2]!();
        await epochRig.h.clock.advance(0);
    }
    assert.equal(epochDispatches, 258);
    epochSockets[1]!.frame({ type: "command", command_id: "cmd-shared", session_id: "sess-new", name: "pause" });
    await epochRig.h.clock.advance(0);
    assert.equal(epochDispatches, 258, "stale completion did not clear replacement session in-flight entry");
    resolvers[1]!();
    await epochRig.h.clock.advance(0);
    epochControl.stop();
    epochRig.controller.destroy();
});

const GROUP_OPERATIONS = "/playback/remote/operations";

async function groupRig(leads: boolean, marker?: "intro" | "recap" | "credits" | "end credits" | "manual end credits", nextUp = true, second?: Record<string, unknown>) {
    const rig = await controlRig();
    const { h, controller, avplay, views } = rig;
    const speeds: number[] = [];
    Object.assign(avplay, { setSpeed: (speed: number) => speeds.push(speed) });
    h.fake.remoteDevicesEnabled = true;
    if (marker) {
        const settings = new FakeSettings(h.fake);
        settings.remainingRows = settings.recapRows = true;
        settings.revision = 33;
        settings.profile().set("playback.next_up_enabled", nextUp);
        settings.profile().set("playback.intro_skip_mode", "always");
        settings.profile().set("playback.auto_skip_recap", true);
        settings.profile().set("playback.auto_skip_credits", marker !== "manual end credits");
        rig.server.next.push({ durationSeconds: 120 });
        const toEnd = marker === "end credits" || marker === "manual end credits";
        h.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [
            { kind: toEnd ? "credits" : marker, start_seconds: 20, end_seconds: toEnd ? 120 : 45 },
            ...(second ? [second] : []),
        ] } });
    }
    const socket = await startMovie(rig);
    avplay.tick(12_500);
    const session = controller.remoteState()?.sessionId;
    assert.ok(session);
    const room = { session, grouped: true, position: 12.5, plays: undefined as ((now: number) => number) | undefined, paused: false, commands: [] as Record<string, unknown>[], operations: [] as Record<string, unknown>[] };
    const requests = () => h.fake.requests.filter(r => r.path === GROUP_OPERATIONS);
    const responses = () => h.fake.requests.filter(r => r.path === "/playback/remote/responses").map(r => r.body?.result);
    const view = () => {
        const latest = views.at(-1);
        assert.ok(latest?.phase === "playing" || latest?.phase === "paused");
        return latest;
    };
    let revision = 1;
    h.fake.extraRoutes.unshift((method, path, _headers, body) => {
        if (method !== "POST" || !path.startsWith("/playback/remote/")) return undefined;
        if (path === GROUP_OPERATIONS) {
            room.operations = [{ id: body?.id, action: body?.action, status: "pending" }];
            revision++;
        }
        if (path === "/playback/remote/responses") {
            room.commands = [];
            revision++;
        }
        const shared = { group_id: room.grouped ? "group" : undefined, content_id: MOVIE.contentId, file_id: "42", position: room.plays?.(h.clock.now() / 1000) ?? room.position, paused: room.paused };
        return { status: 200, body: { self_id: "tv", revision, server_ms: h.clock.now(), commands: room.commands, operations: room.operations, devices: [
            { ...shared, id: "tv", session_id: room.session, leader: leads },
            { ...shared, id: "phone", session_id: "phone-session", leader: !leads },
        ] } };
    });
    const remote = new RemoteDevices({ session: h.core.session, name: "TV", clock: h.clock, open: () => assert.fail("unexpected launch") });
    remote.attachPlayer(controller);
    const join = async () => {
        remote.setVisible(true);
        await h.clock.advance(0);
    };
    const refresh = async () => { revision++; await h.clock.advance(250); };
    const deliver = async (action: string, position?: number) => {
        room.commands = [{ id: "cmd-" + revision, operation_id: room.operations[0]?.id ?? "phone-op", operation_action: action,
            action, position, session_id: session, expires_at_ms: h.clock.now() + 15_000 }];
        await refresh();
        if (action === "seek") {
            // A TV that follows a playing phone waits a little further along for it.
            assert.equal(avplay.calls.at(-1), "seekTo " + (Number(position) + (leads || room.paused ? 0 : 1.5)) * 1000);
            avplay.finishSeek();
            await h.clock.advance(0);
        }
    };
    const finish = async (result = "completed") => {
        room.operations = [{ ...room.operations[0], status: result }];
        await refresh();
    };
    const replan = async () => {
        const reply = h.fake.hold(`/playback/${session}/replan`);
        rig.server.next.push({ timeline: { source_start_seconds: 12.5, player_start_seconds: 12.5, timeline_offset_seconds: 0 } });
        avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await h.clock.advance(0);
        assert.equal(views.at(-1)?.phase, "loading");
        return async () => {
            reply.release();
            await h.clock.advance(0);
            assert.equal(avplay.pendingPrepares, 1);
        };
    };
    const startReplacement = async () => {
        avplay.finishPrepare();
        assert.equal(avplay.calls.at(-1), "seekTo 12500");
        avplay.finishSeek();
        await h.clock.advance(0);
    };
    const close = () => { remote.destroy(); controller.destroy(); };
    return { ...rig, session, socket, requests, responses, speeds, view, room, remote, join, refresh, deliver, finish, replan, startReplacement, close };
}

for (const leads of [true, false]) {
    test(`TV remote controls every screen when the TV ${leads ? "leads" : "follows"} (#1407)`, async t => {
        const r = await groupRig(leads);
        t.after(r.close);
        await r.join();
        const { controller, avplay, h, room } = r;
        const actions = [
            { action: "pause", press: () => controller.togglePause() },
            { action: "play", press: () => controller.setPaused(false) },
            { action: "seek", position: 62.75, press: () => controller.seekToSeconds(62.75) },
            { action: "seek", position: leads ? 92.75 : 94.25, press: () => controller.seekBy(30) },
            { action: "seek", position: 615.125, press: () => controller.skipCredits(615.125) },
            { action: "seek", position: 0, press: () => controller.seekBy(-700) },
        ];
        for (const [i, { press, ...expected }] of actions.entries()) {
            const before = avplay.calls.length;
            press();
            await h.clock.advance(0);
            assert.equal(r.requests().length, i + 1);
            const request = r.requests()[i]!;
            const id = request.body?.id;
            assert.match(String(id), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
            assert.equal(request.headers["x-profile-id"], "p-owner");
            assert.deepEqual(request.body, { id, source_id: "tv", session_id: r.session, ...expected });
            assert.equal(avplay.calls.length, before, "only the scheduled command may move AVPlay");
            if (expected.position !== undefined) assert.equal(r.view().positionSeconds, expected.position);
            await r.deliver(expected.action, expected.position);
            const holds = expected.action === "seek" && !leads;
            assert.equal(avplay.state, expected.action === "pause" || holds ? "PAUSED" : "PLAYING");
            assert.deepEqual([controller.remoteState()?.paused, controller.remoteState()?.held], [expected.action === "pause", holds ? true : undefined]);
            assert.equal(r.responses().length, i + 1);
            assert.equal(r.responses()[i], "applied");
            // The follower answers first. A poll can still show the leader at its old position.
            await r.refresh();
            assert.equal(controller.remoteState()?.busy, false);
            room.position = expected.position ?? room.position;
            room.paused = expected.action === "pause";
            await r.finish();
            assert.equal(r.requests().length, i + 1, "received controls never echo");
        }
        assert.equal(new Set(r.requests().map(req => req.body?.id)).size, 6);
    });
}

for (const marker of ["intro", "recap", "credits"] as const) {
    for (const leads of [true, false]) test(`automatic ${marker} skip while the TV ${leads ? "leads" : "follows"} only moves on a group command`, async t => {
        const r = await groupRig(leads, marker);
        t.after(r.close);
        await r.join();
        const before = r.avplay.calls.length;
        r.room.position = 21;
        r.avplay.tick(20_000);
        r.avplay.tick(21_000);
        await r.h.clock.advance(0);
        assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), []);
        assert.deepEqual(r.requests().map(request => [request.body?.action, request.body?.position]), leads ? [["seek", 45]] : []);
        await r.deliver("seek", 45);
        assert.equal(r.avplay.positionMs, leads ? 45_000 : 46_500);
        assert.equal(r.requests().length, leads ? 1 : 0);
    });
}

for (const marker of ["intro", "recap", "credits"] as const) test(`a rejected group ${marker} skip offers no undo and retries only on re-entry`, async t => {
    const r = await groupRig(true, marker);
    t.after(r.close);
    await r.join();
    r.h.fake.script(GROUP_OPERATIONS, problem(409, "conflict", "Refused"));
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().positionSeconds, 20);
    assert.equal(r.view().undoSkipSeconds, undefined);
    r.avplay.tick(21_000);
    await r.h.clock.advance(0);
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().positionSeconds, 21);
    assert.equal(r.view().undoSkipSeconds, undefined);
    r.avplay.tick(46_000);
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(request => request.body?.position), [45, 45]);
    if (marker === "recap") {
        // A local correction must not settle the group's pending recap.
        const correction = r.controller.remoteControl("seek", 21);
        await r.h.clock.advance(0);
        r.avplay.finishSeek("InvalidStateError");
        assert.equal((await correction).status, "rejected");
    }
    await r.deliver("seek", 45);
    await r.finish();
    assert.equal(r.view().undoSkipSeconds, marker === "intro" ? 20 : undefined);
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.equal(r.requests().length, 2, "the successful retry claimed only this marker");
});

test("a failed group intro skip cannot give a newer seek a Watch Intro action", async t => {
    const r = await groupRig(true, "intro");
    t.after(r.close);
    await r.join();
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.equal(r.view().undoSkipSeconds, 20);
    r.controller.seekToSeconds(75);
    await r.finish("failed");
    assert.deepEqual(r.requests().map(request => request.body?.position), [45, 75]);
    assert.equal(r.view().undoSkipSeconds, undefined);
    await r.deliver("seek", 75);
    assert.equal(r.view().positionSeconds, 75);
    assert.equal(r.view().undoSkipSeconds, undefined);
});

test("a group intro skip the server finishes before this TV keeps Watch Intro", async t => {
    const r = await groupRig(true, "intro");
    t.after(r.close);
    await r.join();
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    await r.finish();
    assert.equal(r.view().undoSkipSeconds, 20);
    r.avplay.tick(21_000);
    await r.h.clock.advance(0);
    assert.equal(r.requests().length, 1, "the finished skip is not asked for again");
});

test("a second marker waits for a pending group skip and is then claimed once", async t => {
    const r = await groupRig(true, "intro", true, { kind: "recap", start_seconds: 21, end_seconds: 60 });
    t.after(r.close);
    await r.join();
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    r.avplay.tick(50_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(request => request.body?.position), [45]);
    assert.equal(r.view().undoSkipSeconds, 20);
    await r.deliver("seek", 45);
    await r.finish();
    r.avplay.tick(46_000);
    r.avplay.tick(47_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(request => request.body?.position), [45, 60]);
});

test("a group intro skip queued behind a manual seek keeps Watch Intro", async t => {
    const r = await groupRig(true, "intro");
    t.after(r.close);
    await r.join();
    r.controller.seekToSeconds(19);
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(request => request.body?.position), [19]);
    assert.equal(r.view().undoSkipSeconds, 20);
    await r.deliver("seek", 19);
    await r.finish();
    assert.deepEqual(r.requests().map(request => request.body?.position), [19, 45]);
    await r.deliver("seek", 45);
    await r.finish();
    assert.equal(r.view().undoSkipSeconds, 20);
});

test("leaving a group during an unrelated seek releases the pending intro for local playback", async t => {
    const r = await groupRig(true, "intro");
    t.after(r.close);
    await r.join();
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    const correction = r.controller.remoteControl("seek", 21);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1), "seekTo 21000");
    r.room.grouped = false;
    await r.refresh();
    r.avplay.finishSeek();
    assert.equal((await correction).status, "completed");
    assert.equal(r.view().undoSkipSeconds, undefined);
    r.avplay.tick(22_000);
    assert.equal(r.avplay.calls.at(-1), "seekTo 45000");
    assert.equal(r.requests().length, 1);
    r.avplay.finishSeek();
    assert.equal(r.view().undoSkipSeconds, 20);
});

test("a withdrawn group recap skip is available again after leaving the group", async t => {
    const r = await groupRig(true, "recap");
    t.after(r.close);
    await r.join();
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    r.room.operations = [];
    await r.refresh();
    assert.equal(r.view().positionSeconds, 20);
    assert.equal(r.view().remoteNotice, undefined);
    r.room.grouped = false;
    await r.refresh();
    r.avplay.tick(21_000);
    assert.equal(r.avplay.calls.at(-1), "seekTo 45000");
    r.avplay.finishSeek();
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().undoSkipSeconds, undefined);
});

for (const leads of [true, false]) for (const nextUp of [true, false]) {
    test(`manual end credits while the TV ${leads ? "leads" : "follows"} with Up Next ${nextUp ? "on" : "off"} never seek`, async t => {
        const r = await groupRig(leads, "manual end credits", nextUp);
        t.after(r.close);
        await r.join();
        r.room.position = 20;
        r.avplay.tick(20_000);
        await r.h.clock.advance(0);
        const marker = r.view().skipMarker;
        assert.equal(marker?.kind, "credits");
        assert.equal(marker.endSeconds, 120);
        assert.equal(r.controller.remoteState()?.positionSeconds, 19.7);
        const before = r.avplay.calls.length;
        r.controller.skipCredits(marker.endSeconds);
        await r.h.clock.advance(0);
        assert.equal(r.requests().length, 0);
        assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), []);
        if (nextUp) {
            assert.ok(r.view().upNext);
            assert.equal(r.controller.remoteState()?.positionSeconds, 19.7, "the group still follows the playing picture");
        } else assert.deepEqual(r.exits, ["end:completed"]);
    });
}

for (const leads of [true, false]) test(`automatic end credits open Up Next without a seek while the TV ${leads ? "leads" : "follows"}`, async t => {
    const r = await groupRig(leads, "end credits");
    t.after(r.close);
    await r.join();
    const before = r.avplay.calls.length;
    r.room.position = 120;
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), []);
    assert.equal(r.requests().length, 0);
    assert.ok(r.view().upNext);
});

test("automatic end credits finish grouped playback with Up Next off instead of seeking to the last frame", async t => {
    const r = await groupRig(false, "end credits", false);
    t.after(r.close);
    await r.join();
    const before = r.avplay.calls.length;
    r.avplay.tick(20_000);
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), []);
    assert.equal(r.requests().length, 0);
    assert.deepEqual(r.exits, ["end:completed"]);
});

for (const joined of [true, false]) test(`Catch Up leaves the group playing state alone when joining ${joined ? "before" : "after"} opening`, async t => {
    const r = await groupRig(true);
    t.after(r.close);
    if (joined) await r.join();
    r.controller.pauseForCompanion();
    const expected = joined ? "PLAYING" : "PAUSED";
    assert.equal(r.avplay.state, expected);
    if (!joined) await r.join();
    r.controller.resumeAfterCompanion();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, expected);
    assert.equal(r.requests().length, 0);
});

test("joining during warm restore tells AVPlay to return to normal speed", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    r.controller.setVideo("speed", "2");
    assert.equal(r.speeds.at(-1), 2);
    r.controller.suspend();
    r.controller.restore();
    await r.join();
    const before = r.speeds.length;
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.view().hud?.speed, 1);
    assert.deepEqual(r.view().hud?.speeds, []);
    assert.deepEqual(r.speeds.slice(before), [1]);
    r.room.grouped = false;
    await r.refresh();
    assert.equal(r.view().hud?.speed, 2);
    assert.deepEqual(r.speeds.slice(before), [1, 2]);
});

test("rapid TV skips add up from the last request and toggles use pending group intent", async t => {
    const r = await groupRig(false);
    t.after(r.close);
    await r.join();
    r.controller.seekBy(30);
    r.controller.seekBy(30);
    r.controller.seekBy(-10);
    await r.h.clock.advance(0);
    assert.equal(r.view().positionSeconds, 62.5);
    assert.equal(r.requests().length, 1);
    assert.equal(r.requests()[0]?.body?.position, 42.5);
    await r.deliver("seek", 42.5);
    r.room.position = 42.5;
    await r.finish();
    assert.deepEqual(r.requests().map(req => req.body?.position), [42.5, 62.5]);
    await r.deliver("seek", 62.5);
    r.room.position = 62.5;
    await r.finish();
    r.controller.togglePause();
    r.controller.togglePause();
    await r.h.clock.advance(0);
    await r.deliver("pause");
    r.room.paused = true;
    await r.finish();
    assert.deepEqual(r.requests().map(req => req.body?.action), ["seek", "seek", "pause", "play"]);
});

test("group Pause then Play while loading wait for the replacement stream and apply in order", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const release = await r.replan();
    r.controller.togglePause();
    r.controller.togglePause();
    await release();
    await r.deliver("pause");
    assert.deepEqual(r.requests().map(req => req.body?.action), ["pause"]);
    assert.deepEqual(r.responses(), [], "AVPlay has not finished preparing");
    await r.startReplacement();
    assert.equal(r.avplay.state, "PAUSED");
    assert.deepEqual(r.responses(), ["applied"]);
    await r.finish();
    assert.deepEqual(r.requests().map(req => req.body?.action), ["pause", "play"]);
    await r.deliver("play");
    assert.equal(r.avplay.state, "PLAYING");
    assert.deepEqual(r.responses(), ["applied", "applied"]);
    assert.equal(r.requests().length, 2);
});

test("hiding detaches the group and a new group Pause waits for restore", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    r.remote.setVisible(false);
    r.controller.suspend();
    r.controller.setPaused(true);
    r.controller.setPaused(false);
    r.controller.restore();
    await r.join();
    assert.equal(r.requests().length, 0);
    r.controller.setPaused(true);
    await r.h.clock.advance(0);
    await r.deliver("pause");
    assert.deepEqual(r.responses(), []);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(req => req.body?.action), ["pause"]);
    assert.deepEqual(r.responses(), ["applied"]);
    assert.equal(r.avplay.state, "PAUSED");
});

test("two group skips during a replan leave no local seek when the TV leaves the group", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const release = await r.replan();
    const before = r.avplay.calls.length;
    r.controller.seekBy(30);
    r.controller.seekBy(30);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(req => req.body?.position), [42.5]);
    await r.finish();
    assert.deepEqual(r.requests().map(req => req.body?.position), [42.5, 72.5]);
    r.room.grouped = false;
    await r.refresh();
    await release();
    await r.startReplacement();
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo ")), ["seekTo 12500"]);
    assert.equal(r.view().positionSeconds, 12.5);
    assert.equal(r.requests().length, 2);
});

test("solo Pause then Play and two skips during a replan still resume at the original position", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    const release = await r.replan();
    const before = r.avplay.calls.length;
    r.controller.togglePause();
    assert.equal(r.controller.remoteState()?.paused, true);
    r.controller.togglePause();
    assert.equal(r.controller.remoteState()?.paused, false);
    r.controller.seekBy(30);
    r.controller.seekBy(30);
    await release();
    await r.startReplacement();
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo ")), ["seekTo 12500"]);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.view().positionSeconds, 12.5);
    assert.equal(r.requests().length, 0);
});

test("group skips cannot extend a queued solo skip when its preceding seek fails", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    const before = r.avplay.calls.length;
    r.controller.seekBy(10);
    r.controller.seekBy(10);
    await r.join();
    r.controller.seekBy(30);
    r.controller.seekBy(30);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(req => req.body?.position), [62.5]);
    r.room.grouped = false;
    await r.refresh();
    r.avplay.finishSeek("UnknownError");
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo ")), ["seekTo 22500", "seekTo 22500"]);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.view().positionSeconds, 22.5);
    assert.equal(r.requests().length, 1);
});

for (const outcome of ["cancelled", "vanished"]) {
    test(`a ${outcome} group seek silently releases its preview and sends the queued Pause once`, async t => {
        const r = await groupRig(false);
        t.after(r.close);
        await r.join();
        r.controller.seekBy(30);
        r.controller.setPaused(true);
        await r.h.clock.advance(0);
        assert.deepEqual(r.requests().map(req => req.body?.action), ["seek"]);
        assert.equal(r.view().positionSeconds, 42.5);
        r.room.operations = outcome === "vanished" ? [] : [{ ...r.room.operations[0], status: "failed", reason: "cancelled" }];
        await r.refresh();
        assert.equal(r.view().remoteNotice, undefined);
        assert.equal(r.view().positionSeconds, 12.5);
        assert.deepEqual(r.requests().map(req => req.body?.action), ["seek", "pause"]);
        await r.deliver("pause");
        await r.finish();
        assert.deepEqual(r.responses(), ["applied"]);
        assert.equal(r.requests().length, 2);
        assert.equal(r.view().remoteNotice, undefined);
    });
}

test("refusal and failed group operations release the preview, show a local error and leave playback alone", async t => {
    const r = await groupRig(false);
    t.after(r.close);
    await r.join();
    const before = r.avplay.calls.length;
    r.h.fake.script(GROUP_OPERATIONS, problem(409, "conflict", "private server detail"));
    r.controller.seekToSeconds(90);
    r.controller.seekBy(30);
    await r.h.clock.advance(0);
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().positionSeconds, 12.5);
    assert.equal(r.view().remoteNotice?.title, "Couldn’t change playback. Try again.");
    await r.h.clock.advance(6_000);
    assert.equal(r.view().remoteNotice, undefined);
    r.controller.setPaused(true);
    await r.h.clock.advance(0);
    await r.finish("failed");
    assert.equal(r.requests().length, 2);
    assert.equal(r.avplay.calls.length, before);
    assert.equal(r.view().phase, "playing");
    assert.equal(r.view().remoteNotice?.title, "Couldn’t change playback. Try again.");
});

for (const [code, reason] of [[401, "unauthorized"], [403, "forbidden"], [409, "capability_disabled"]] as const) {
    test(`a group operation refused with ${reason} detaches during sync backoff`, async t => {
        const r = await groupRig(true);
        t.after(r.close);
        await r.join();
        const sync = "/playback/remote/sync";
        r.h.fake.script(sync, problem(503, "unavailable", "Wait", { "retry-after": "30" }));
        await r.refresh();
        const polls = () => r.h.fake.requests.filter(request => request.path === sync).length;
        const before = polls();
        const refusal = problem(code, reason, "No access");
        r.h.fake.script(GROUP_OPERATIONS, refusal, refusal);
        r.controller.seekBy(30);
        r.controller.setPaused(true);
        await r.h.clock.advance(0);
        assert.deepEqual(r.view().hud?.speeds, [1, 2]);
        assert.equal(r.view().positionSeconds, 12.5);
        assert.equal(r.avplay.state, "PLAYING");
        r.controller.setPaused(true);
        assert.equal(r.avplay.state, "PAUSED");
        await r.h.clock.advance(31_000);
        assert.equal(polls(), before);
        assert.deepEqual(r.requests().map(request => request.body?.action), code === 401 ? ["seek", "seek"] : ["seek"]);
        assert.equal(new Set(r.requests().map(request => request.body?.id)).size, 1);
    });
}

test("a late refusal cannot detach a group after sync acknowledged its seek", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const reply = r.h.fake.hold(GROUP_OPERATIONS);
    r.h.fake.script(GROUP_OPERATIONS, problem(403, "forbidden", "Refused"));
    r.controller.seekBy(30);
    await r.h.clock.advance(0);
    r.room.operations = [{ id: r.requests()[0]?.body?.id, action: "seek", status: "pending" }];
    await r.refresh();
    reply.release();
    await r.h.clock.advance(0);
    assert.equal(r.view().groupId, "group");
    assert.equal(r.view().positionSeconds, 42.5);
    assert.equal(r.view().remoteNotice, undefined);
    await r.deliver("seek", 42.5);
    assert.deepEqual(r.responses(), ["applied"]);
    assert.equal(r.requests().length, 1);
});

test("a group Retry-After beyond the command lifetime fails without a late replay", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    r.h.fake.script(GROUP_OPERATIONS, problem(503, "unavailable", "Wait", { "retry-after": "60" }));
    r.controller.seekToSeconds(90);
    await r.h.clock.advance(0);
    assert.equal(r.view().positionSeconds, 12.5);
    assert.equal(r.view().remoteNotice?.title, "Couldn’t change playback. Try again.");
    await r.h.clock.advance(60_000);
    assert.equal(r.requests().length, 1);
});

test("a group retry honours a short Retry-After but cannot extend the original deadline", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const busy = problem(503, "unavailable", "Wait", { "retry-after": "8" });
    r.h.fake.script(GROUP_OPERATIONS, busy, busy);
    r.controller.seekToSeconds(90);
    await r.h.clock.advance(7_999);
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().positionSeconds, 90);
    await r.h.clock.advance(1);
    assert.equal(r.requests().length, 2);
    assert.deepEqual(r.requests()[0]?.body, r.requests()[1]?.body);
    assert.equal(r.view().positionSeconds, 12.5);
    await r.h.clock.advance(8_000);
    assert.equal(r.requests().length, 2);
});

test("a lost group reply reuses the operation ID and cannot replay after the Profile leaves", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const poll = r.h.fake.hold("/playback/remote/sync");
    r.h.fake.dropNextAnswer(GROUP_OPERATIONS);
    r.controller.seekBy(30);
    await r.h.clock.advance(250);
    assert.equal(r.requests().length, 2);
    assert.deepEqual(r.requests()[1]?.body, r.requests()[0]?.body);
    r.controller.setPaused(true);
    r.h.core.profiles.clear();
    poll.release();
    await r.h.clock.advance(30_000);
    assert.equal(r.requests().length, 2);
});

test("a sync receipt for a lost reply stops retries and waits for the group's command", async t => {
    const r = await groupRig(false);
    t.after(r.close);
    await r.join();
    r.h.fake.dropNextAnswer(GROUP_OPERATIONS);
    r.controller.seekBy(30);
    await r.h.clock.advance(1_000);
    assert.equal(r.requests().length, 1);
    assert.equal(r.view().positionSeconds, 42.5);
    assert.equal(r.controller.remoteState()?.positionSeconds, 12.2, "sync still reports the real picture");
    await r.deliver("seek", 42.5);
    assert.deepEqual(r.responses(), ["applied"]);
    assert.equal(r.requests().length, 1);
});

test("group corrections and socket seeks stay local, and a group for another session cannot take control", async t => {
    const r = await groupRig(false);
    t.after(r.close);
    r.room.position = 40;
    await r.join();
    for (let turn = 0; turn < 8; turn++) {
        r.room.position += 0.25;
        await r.refresh();
    }
    assert.match(r.avplay.calls.at(-1)!, /^seekTo 4[12]\d\d\d/, "a frame ahead of the phone");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.socket.frame({ type: "command", command_id: "socket-seek", session_id: r.session, name: "seek", payload: { position: 44.5 } });
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1), "seekTo 44500");
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.room.session = "previous-session";
    await r.refresh();
    r.controller.togglePause();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(r.requests().length, 0);
});

test("the player and the follower together get in step with a phone, also on a TV that is slow or lands on a later keyframe", async () => {
    for (const { delay, ahead, stops } of [{ delay: 0, ahead: 0, stops: 1 }, { delay: 0, ahead: 2, stops: 1 }, { delay: 0, ahead: 6, stops: 1 }, { delay: 0, ahead: 8.3, stops: 2 }, { delay: 250, ahead: 2, stops: 2 }]) {
        const r = await groupRig(false);
        const pass = run(r, delay);
        const from = r.h.clock.now() / 1000;
        r.room.plays = now => 20 + now - from + (Math.round(now * 1000) % 2) / 10_000;
        await r.join();
        const seeks = (): number => r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        const before = seeks();
        for (let turn = 0, done = before; turn < 60; turn++) {
            await pass(330);
            for (; done < seeks(); done++) {
                r.avplay.finishSeek();
                r.avplay.positionMs += ahead * 1000;
            }
            assert.equal(r.controller.remoteState()?.paused, false);
        }
        const gap = r.avplay.positionMs / 1000 - 0.3 - r.room.plays(r.h.clock.now() / 1000), label = `delay ${delay}, ahead ${ahead}`;
        assert.ok(Math.abs(gap) <= 0.1, `${label}: ${gap}`);
        assert.ok(seeks() - before <= stops, `${label}: ${seeks() - before} seeks`);
        assert.equal(r.avplay.state, "PLAYING", label);
        r.close();
    }
});

test("joining forces normal speed through a reload, leaving brings back the earlier speed and the choices", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    r.controller.setVideo("speed", "2");
    assert.equal(r.speeds.at(-1), 2);
    await r.join();
    assert.equal(r.speeds.at(-1), 1);
    assert.deepEqual(r.view().hud?.speeds, []);
    r.controller.setVideo("speed", "2");
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo")) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    assert.equal(r.view().hud?.speed, 1);
    assert.deepEqual(r.view().hud?.speeds, []);
    assert.equal(r.speeds.filter(speed => speed === 2).length, 1);
    r.room.grouped = false;
    await r.refresh();
    assert.deepEqual(r.view().hud?.speeds, [1, 2]);
    assert.equal(r.view().hud?.speed, 2);
    assert.equal(r.speeds.at(-1), 2);
    r.controller.setPaused(true);
    r.controller.seekToSeconds(17.5);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(r.avplay.calls.at(-1), "seekTo 17500");
    assert.equal(r.requests().length, 0);
});

test("joining at 2x during a reload keeps that speed for when the TV leaves", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    r.controller.setVideo("speed", "2");
    const release = await r.replan();
    await r.join();
    await release();
    await r.startReplacement();
    await r.refresh();
    assert.deepEqual([r.view().groupId, r.view().hud?.speed, r.speeds.at(-1)], ["group", 1, 1]);
    r.room.grouped = false;
    await r.refresh();
    assert.deepEqual([r.view().hud?.speed, r.speeds.at(-1)], [2, 2]);
});

test("a group operation reply can carry the scheduled command before the next poll", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    const now = r.h.clock.now();
    r.h.fake.extraRoutes.unshift((method, path, _headers, body) => {
        if (method !== "POST" || path !== GROUP_OPERATIONS) return undefined;
        r.room.commands = [{ id: "early", operation_id: body?.id, operation_action: "pause", action: "pause",
            session_id: r.session, execute_at_ms: now + 500, expires_at_ms: now + 15_000 }];
        return undefined;
    });
    const poll = r.h.fake.hold("/playback/remote/sync", true);
    r.controller.setPaused(true);
    await r.h.clock.advance(499);
    assert.equal(r.avplay.state, "PLAYING");
    await r.h.clock.advance(1);
    assert.equal(r.avplay.state, "PAUSED");
    poll.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.responses(), ["applied"]);
    assert.equal(r.requests().length, 1);
});

test("a group operation reply without its receipt releases the seek and lets the viewer retry", async t => {
    const r = await groupRig(true);
    t.after(r.close);
    await r.join();
    r.h.fake.script(GROUP_OPERATIONS, { status: 200, body: {
        self_id: "tv", revision: 1, server_ms: r.h.clock.now(), commands: [], operations: [{ id: "other", status: "completed" }],
        devices: [{ id: "tv", session_id: r.session, group_id: "group", leader: true, position: 12.5 }],
    } });
    r.controller.seekToSeconds(180);
    await r.h.clock.advance(0);
    assert.equal(r.view().positionSeconds, 12.5);
    assert.equal(r.view().remoteNotice?.title, "Couldn’t change playback. Try again.");
    r.controller.seekBy(30);
    await r.h.clock.advance(0);
    assert.deepEqual(r.requests().map(request => request.body?.position), [180, 42.5]);
});
