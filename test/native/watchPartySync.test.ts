import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeRoom, decodeTransportCommand, type Room, type TransportCommand } from "../../src/contracts/v2/watchTogether.ts";
import { WatchPartyPlaybackAdapter, type WatchPartyPlaybackHost } from "../../src/player/watchPartyAdapter.ts";
import {
    ATTACH_RETRY_MS,
    COMMAND_REPORT_QUIET_MS,
    CORRECTS_BY_RATE,
    DEADBAND_SECONDS,
    EMPTY_WATCH_PARTY_SNAPSHOT,
    GUEST_SEEK_ACK_TOLERANCE_SECONDS,
    HARD_SEEK_SECONDS,
    HELD_CLOCK_ADVANCE_SECONDS,
    HELD_CLOCK_INTERVAL_MS,
    HELD_SEEK_MATCH_SECONDS,
    HELD_SEEK_TIMEOUT_MS,
    HOST_SEEK_ACK_TOLERANCE_SECONDS,
    HOST_SEEK_SECONDS,
    IN_PLACE_MAX_INTERVAL_MS,
    IN_PLACE_MAX_LEAD_SECONDS,
    IN_PLACE_MIN_INTERVAL_MS,
    IN_PLACE_SEEK_SECONDS,
    isActionPermitted,
    isBeforeNaturalEnd,
    NATURAL_END_FRACTION,
    NATURAL_END_SECONDS,
    NUDGE_SETTLE_MS,
    playbackContextFor,
    READY_RETRY_MS,
    RELOAD_LANDING_WINDOW_SECONDS,
    RELOAD_MAX_INTERVAL_MS,
    RELOAD_MAX_LEAD_SECONDS,
    RELOAD_MIN_INTERVAL_MS,
    RELOAD_STALE_AFTER_MS,
    ROOM_SEEK_POLL_MS,
    ROOM_SEEK_SETTLE_TIMEOUT_MS,
    samePlaybackContext,
    seekBand,
    SEEN_COMMAND_LIMIT,
    seeksForDrift,
    seeksWhileStopped,
    SETTLE_SECONDS,
    STALL_GRACE_MS,
    STATE_REPORT_INTERVAL_MS,
    STOPPED_SEEK_SECONDS,
    targetBuffered,
    WatchPartyCommandState,
    WatchPartyPlaybackError,
} from "../../src/player/watchPartySync.ts";
import { WatchPartyHeldSeek, WatchPartyInPlaceCatchup, WatchPartyReloadBudget, WatchPartyStallTimer } from "../../src/player/watchPartyCatchup.ts";

const ROOM_ID = "0b6f3f0e-6c1d-4a39-9d52-3a1f7c7f9e10";

function makeRoom(over: Record<string, unknown> = {}): Room {
    return decodeRoom({
        room_id: ROOM_ID,
        phase: "playing",
        playback_state: "playing",
        selection_mode: "host_pick",
        selection_revision: 3,
        code: "K7M2QX",
        guest_control_policy: "host_only",
        is_paused: false,
        anchor_position_seconds: 120,
        anchor_updated_at: "2026-11-10T01:02:03.123Z",
        generation: 5,
        member_count: 2,
        host_connected: true,
        self_role: "guest",
        self_can_control_transport: false,
        self_can_manage_room: false,
        self_ignore_wait: false,
        selected_content_id: "movie:m1",
        selected_file_id: "41",
        selected_library_id: "2",
        attached_session_id: "sess-1",
        members: [
            { user_id: "u1", profile_id: "p1", display_name: "Host", is_host: true, is_self: false, connected: true, is_ready: true },
            { user_id: "u2", profile_id: "p2", display_name: "Guest", is_host: false, is_self: true, connected: true, is_ready: false },
        ],
        ...over,
    });
}

function makeCommand(over: Record<string, unknown> = {}): TransportCommand {
    return decodeTransportCommand({
        type: "transport_command",
        command_id: "cmd-1",
        selection_revision: 3,
        action: "play",
        playback_state: "playing",
        position_seconds: 100,
        issued_at: "2026-11-10T01:02:00.000Z",
        execute_at: "2026-11-10T01:02:02.000Z",
        ...over,
    });
}

test("§2.3 timing and threshold constants match tvOS and cross-client values", () => {
    assert.equal(CORRECTS_BY_RATE, false);
    assert.equal(DEADBAND_SECONDS, 0.4);
    assert.equal(SETTLE_SECONDS, 0.1);
    assert.equal(HARD_SEEK_SECONDS, 5);
    assert.equal(HOST_SEEK_SECONDS, 2);
    assert.equal(STOPPED_SEEK_SECONDS, 1);
    assert.equal(IN_PLACE_SEEK_SECONDS, 1);
    assert.equal(IN_PLACE_MAX_LEAD_SECONDS, 2);
    assert.equal(IN_PLACE_MIN_INTERVAL_MS, 1000);
    assert.equal(IN_PLACE_MAX_INTERVAL_MS, 16000);
    assert.equal(RELOAD_MIN_INTERVAL_MS, 10000);
    assert.equal(RELOAD_MAX_INTERVAL_MS, 60000);
    assert.equal(RELOAD_STALE_AFTER_MS, 30000);
    assert.equal(RELOAD_MAX_LEAD_SECONDS, 10);
    assert.equal(RELOAD_LANDING_WINDOW_SECONDS, 2);
    assert.equal(NUDGE_SETTLE_MS, 1000);
    assert.equal(HELD_CLOCK_INTERVAL_MS, 400);
    assert.equal(HELD_CLOCK_ADVANCE_SECONDS, 0.1);
    assert.equal(GUEST_SEEK_ACK_TOLERANCE_SECONDS, 5);
    assert.equal(HOST_SEEK_ACK_TOLERANCE_SECONDS, 15);
    assert.equal(STALL_GRACE_MS, 2000);
    assert.equal(HELD_SEEK_MATCH_SECONDS, 1);
    assert.equal(ATTACH_RETRY_MS, 1500);
    assert.equal(COMMAND_REPORT_QUIET_MS, 250);
    assert.equal(READY_RETRY_MS, 500);
    assert.equal(STATE_REPORT_INTERVAL_MS, 1500);
    assert.equal(SEEN_COMMAND_LIMIT, 64);
    assert.equal(NATURAL_END_SECONDS, 8);
    assert.equal(NATURAL_END_FRACTION, 0.985);
    assert.equal(HELD_SEEK_TIMEOUT_MS, 5000);
    assert.equal(ROOM_SEEK_SETTLE_TIMEOUT_MS, 30000);
    assert.equal(ROOM_SEEK_POLL_MS, 50);
});

test("playbackContextFor and samePlaybackContext derive playing title context with playing projection", () => {
    assert.equal(playbackContextFor(makeRoom({ phase: "lobby" })), undefined);
    assert.equal(playbackContextFor(makeRoom({ selected_file_id: undefined })), undefined);
    assert.equal(playbackContextFor(makeRoom({ selected_file_id: "0" })), undefined);
    assert.equal(playbackContextFor(makeRoom({ selected_file_id: "file-41" })), undefined);

    const playing = playbackContextFor(makeRoom({ is_paused: false, playback_state: "playing", anchor_position_seconds: 120 }), 3500);
    assert.deepEqual(playing, {
        roomId: ROOM_ID,
        selectionRevision: 3,
        contentId: "movie:m1",
        fileId: "41",
        libraryId: "2",
        startPosition: 123.5,
    });
    assert.equal(samePlaybackContext(playing, { ...playing! }), true);
    assert.equal(samePlaybackContext(playing, { ...playing!, startPosition: 200 }), true);
    assert.equal(samePlaybackContext(playing, { ...playing!, selectionRevision: 4 }), false);

    const paused = playbackContextFor(makeRoom({ is_paused: true, playback_state: "paused", anchor_position_seconds: 120 }), 5000);
    assert.equal(paused?.startPosition, 120);
});

test("correction helpers, natural end check and permission helper follow exact §2.3 rules", () => {
    assert.equal(seekBand(true), 2);
    assert.equal(seekBand(false), 5);
    assert.equal(seeksForDrift(5.1, 5), true);
    assert.equal(seeksForDrift(5.0, 5), false);
    assert.equal(seeksForDrift(2.1, 2), true);
    assert.equal(seeksWhileStopped(1.1, true, 5), true);
    assert.equal(seeksWhileStopped(1.0, true, 5), false);
    assert.equal(seeksWhileStopped(3.0, false, 5), false);
    assert.equal(seeksWhileStopped(5.1, false, 5), true);

    assert.equal(targetBuffered(50, 100, true, 10), true, "backward seeks stay buffered");
    assert.equal(targetBuffered(110, 100, true, 10), true);
    assert.equal(targetBuffered(111, 100, true, 10), false);
    assert.equal(targetBuffered(200, 100, true, undefined), true, "HLS without buffer metric seeks locally");
    assert.equal(targetBuffered(105, 100, false, 10), false);

    assert.equal(isBeforeNaturalEnd(980, 1000), true, "98% with 20s left is premature");
    assert.equal(isBeforeNaturalEnd(985, 1000), false, "98.5% is natural end");
    assert.equal(isBeforeNaturalEnd(992, 1000), false, "within 8s is natural end");
    assert.equal(isBeforeNaturalEnd(50, 0), false);

    assert.equal(isActionPermitted({ kind: "play" }, true, false), true);
    assert.equal(isActionPermitted({ kind: "pause" }, false, true), false);
    assert.equal(isActionPermitted({ kind: "seek", positionSeconds: 10 }, true, false), false);
    assert.equal(isActionPermitted({ kind: "seek", positionSeconds: 10 }, false, true), true);
});

test("WatchPartyCommandState filters duplicates/stale/wrong-session and projects step/loop/readiness", () => {
    const state = new WatchPartyCommandState();
    const room = makeRoom();

    assert.equal(state.receive(makeCommand({ command_id: "c1", selection_revision: 2 }), room, "sess-1"), false);
    assert.equal(state.receive(makeCommand({ command_id: "c1", session_id: "other" }), room, "sess-1"), false);
    assert.equal(state.receive(makeCommand({ command_id: "c1", session_id: "sess-1" }), room, "sess-1"), true);
    assert.equal(state.receive(makeCommand({ command_id: "c1" }), room, "sess-1"), false, "deduplicates seen command_id");

    // Window caps at 64 so c1 is evicted only after 64 newer IDs.
    const t0 = Date.parse("2026-11-10T01:02:00.000Z");
    for (let i = 2; i <= SEEN_COMMAND_LIMIT + 1; i++) {
        assert.equal(state.receive(makeCommand({ command_id: `c${i}`, issued_at: new Date(t0 + i * 100).toISOString() }), room, "sess-1"), true);
    }
    assert.equal(state.receive(makeCommand({ command_id: "c2", issued_at: new Date(t0 + 10_000).toISOString() }), room, "sess-1"), false, "recent ID stays deduplicated");
    assert.equal(state.receive(makeCommand({ command_id: "c0", issued_at: new Date(t0 + 5_000).toISOString() }), room, "sess-1"), false, "older issuedAt rejected");

    const latest = state.pending!;
    state.complete(latest.commandId);
    assert.equal(state.pending, undefined);
    assert.equal(state.completed?.commandId, latest.commandId);

    const execMs = Date.parse("2026-11-10T01:02:02.000Z");
    assert.equal(WatchPartyCommandState.projectedPosition(latest, execMs + 3500), 103.5);
    assert.equal(WatchPartyCommandState.projectedPosition(makeCommand({ playback_state: "paused" }), execMs + 3500), 100);

    assert.equal(WatchPartyCommandState.positionStep(makeCommand({ action: "seek" }), true, 0, false, 5), "room_seek");
    assert.equal(WatchPartyCommandState.positionStep(makeCommand({ action: "play", playback_state: "playing" }), true, 4, true, 5), "correct");
    assert.equal(WatchPartyCommandState.positionStep(makeCommand({ action: "play", playback_state: "playing" }), false, 1.5, true, 5), "realign");
    assert.equal(WatchPartyCommandState.positionStep(makeCommand({ action: "play", playback_state: "playing" }), false, 0.8, true, 5), "none");

    assert.equal(WatchPartyCommandState.realignFollowUp(latest, execMs + 1000, 100.8, 3500), undefined, "within deadband returns undefined");
    assert.equal(WatchPartyCommandState.realignFollowUp(latest, execMs + 1000, 100.0, 3500), 103.0, "caps follow-up lead at 2s");

    assert.deepEqual(WatchPartyCommandState.loopStep(latest, room, true, 100, execMs + 500, 999, true), { kind: "wait" });
    assert.deepEqual(WatchPartyCommandState.loopStep(latest, room, true, 100, execMs + 500, 1000, false), { kind: "wait" });
    assert.deepEqual(WatchPartyCommandState.loopStep(latest, room, true, 100, execMs + 2000, 1000, true), { kind: "nudge", drift: 2 });
    assert.deepEqual(WatchPartyCommandState.loopStep(latest, makeRoom({ is_paused: true }), true, 100, execMs + 2000, 1000, true), { kind: "reset" });

    const waitingSeek = makeCommand({ action: "seek", playback_state: "waiting", position_seconds: 100 });
    assert.equal(WatchPartyCommandState.canAcknowledge(waitingSeek, "waiting", 105, false), true);
    assert.equal(WatchPartyCommandState.canAcknowledge(waitingSeek, "waiting", 105.1, false), false);
    assert.equal(WatchPartyCommandState.canAcknowledge(waitingSeek, "waiting", 115, true), true);
    assert.equal(WatchPartyCommandState.canAcknowledge(waitingSeek, "waiting", 115.1, true), false);
    assert.equal(WatchPartyCommandState.awaitsReadiness(makeRoom({ playback_state: "waiting" })), true);
    assert.equal(WatchPartyCommandState.awaitsReadiness(makeRoom({ self_ignore_wait: true })), true);
});

test("WatchPartyInPlaceCatchup measures shortfall, caps lead at 2s, backs off 1->16s, and voids on room seek", () => {
    const catchup = new WatchPartyInPlaceCatchup();
    assert.equal(catchup.step(0.9, 100, 1000), undefined, "within 1s deadband leaves playback alone");
    assert.equal(catchup.step(2.0, 100, 1000), 102, "first catchup seeks with 0 lead");

    const gen0 = catchup.generation;
    catchup.seekFinished(2000, gen0);
    assert.equal(catchup.step(1.5, 100, 2999), undefined, "waits at least 1s to measure");
    assert.equal(catchup.step(1.5, 100, 3000), undefined, "shortfall 1.5s folds into lead and backs off interval to 2s");
    assert.equal(catchup.lead, 1.5);
    assert.equal(catchup.intervalMs, 2000);
    assert.equal(catchup.step(1.5, 100, 3999), undefined);
    assert.equal(catchup.step(1.5, 100, 4000), 103.0, "aims ahead by learned 1.5s lead after 2s backoff");

    catchup.seekFinished(5000, catchup.generation);
    assert.equal(catchup.step(0.8, 100, 6000), undefined, "within 1s resets interval to 1s and clamps lead <= 2s");
    assert.equal(catchup.lead, 2.0);
    assert.equal(catchup.intervalMs, 1000);

    const priorGen = catchup.generation;
    catchup.forgetLanding();
    assert.equal(catchup.generation, priorGen + 1);
    catchup.seekFinished(7000, priorGen);
    assert.equal(catchup.step(1.4, 100, 7000), 103.4, "stale seekFinished ignored after room seek");
});

test("WatchPartyHeldSeek builds bursts on target, releases appropriately and clears on answering room seek", () => {
    let held: WatchPartyHeldSeek | undefined = new WatchPartyHeldSeek(140, 100);
    assert.equal(held.isAnswered(140.9), true);
    assert.equal(held.isAnswered(141.1), false);
    assert.equal(held.isReleased(undefined), false, "not arrived yet");
    held.seekArrived = true;
    assert.equal(held.isReleased(undefined), true, "play/pause replaces arrived seek");
    assert.equal(held.isReleased(140.5), false);
    assert.equal(held.isReleased(150), true);

    const burst = WatchPartyHeldSeek.roomSeek(120, held, 100);
    assert.equal(burst.shown, 140);
    assert.equal(burst.origin, 120);
    assert.equal(burst.nextHeld?.origin, 120);

    const done = WatchPartyHeldSeek.roomSeek(140.4, burst.nextHeld, 120);
    assert.equal(done.shown, 140.4);
    assert.equal(done.origin, 120);
    assert.equal(done.nextHeld, undefined);
});

test("WatchPartyReloadBudget spaces loads 10->60s, tracks stale 30s expiry, lead <= 10s, and moved/landed math", () => {
    const budget = new WatchPartyReloadBudget();
    assert.equal(budget.allowed(0), true);
    const aim1 = budget.begin(100, 1000, 500);
    assert.equal(aim1, 100);
    assert.equal(budget.inFlight(10_000), true);
    assert.equal(budget.allowed(30_999), false);
    assert.equal(budget.inFlight(31_000), false);
    assert.equal(budget.allowed(31_000), true);

    budget.noteLoading();
    assert.equal(budget.landed(99.5), false);
    assert.equal(budget.landed(99.7), true);
    assert.equal(budget.landed(102.0), true);
    assert.equal(budget.landed(102.1), false);
    budget.noteSeekCompleted();
    assert.equal(budget.landed(109), true);
    budget.land(13_000);
    assert.equal(budget.leadSeconds, 10, "caps learned lead at 10s (took 12s)");
    assert.equal(budget.allowed(22_999), false);
    assert.equal(budget.allowed(23_000), true, "10s min backoff after attempt 1");

    const aim2 = budget.begin(245, 25_000, 250);
    assert.equal(aim2, 250, "clamps aim to duration");
    budget.abandon(26_000);
    assert.equal(budget.allowed(45_999), false);
    assert.equal(budget.allowed(46_000), true, "20s backoff after attempt 2");

    budget.settle();
    assert.equal(budget.attempts, 0);
    assert.equal(budget.allowed(0), true);

    assert.equal(WatchPartyReloadBudget.moved(100, 2, 120, 130), true);
    assert.equal(WatchPartyReloadBudget.moved(100, 2, 102.5, 130), false);
});

test("WatchPartyStallTimer requires 2s continuous stall and restarts after interruption or recovery", () => {
    const stall = new WatchPartyStallTimer();
    assert.equal(stall.observe(true, 1000), false);
    assert.equal(stall.observe(true, 2999), false);
    assert.equal(stall.observe(true, 3000), true);
    assert.equal(stall.observe(true, 4000), false, "reports once per stall");
    stall.interrupt(true);
    assert.equal(stall.observe(true, 6000), false, "still reported until recovery");
    stall.observe(false, 7000);
    assert.equal(stall.observe(true, 8000), false);
    assert.equal(stall.observe(true, 10_000), true, "reports new stall after recovery");
});

test("WatchPartyPlaybackAdapter delegates to host, gates solo/sent/dropped, and fires session commit once per id", async () => {
    const events: string[] = [];
    const context = playbackContextFor(makeRoom())!;
    const host: WatchPartyPlaybackHost = {
        prepareWatchParty: (ctx) => { events.push(`prepare:${ctx.fileId}`); },
        applyWatchPartyTransport: async action => { events.push(`apply:${action.kind}`); return { ...EMPTY_WATCH_PARTY_SNAPSHOT, sessionId: "s1", fileId: "41", isReady: true }; },
        canSeekWatchPartyLocally: () => true,
        correctWatchPartyPlayback: async (pos, band, ctx) => { events.push(`correct:${pos}:${band}:${ctx.fileId}`); return { ...EMPTY_WATCH_PARTY_SNAPSHOT, sessionId: "s1", fileId: ctx.fileId, sourceTime: pos, isReady: true }; },
        cancelWatchPartyCorrection: () => { events.push("cancel"); },
        noteWatchPartyRoomSeekArrived: pos => { events.push(`arrived:${pos}`); },
        watchPartyRoomCommandStarts: pos => { events.push(`starts:${pos ?? "none"}`); },
        releaseWatchPartyHeldSeek: () => { events.push("release"); },
        nudgeWatchPartyPlayback: drift => { events.push(`nudge:${drift}`); },
        watchPartyTargetReachableInPlace: () => true,
        restoreWatchPartyPlaybackIfNeeded: pos => { events.push(`restore:${pos}`); },
        stopWatchPartyPlayback: () => { events.push("stop"); },
    };

    const adapter = new WatchPartyPlaybackAdapter(host);
    const commits: string[] = [];
    const exits: number[] = [];
    const resyncs: number[] = [];
    const failures: { readonly reason: string | undefined; readonly message: string }[] = [];
    adapter.onSessionCommitted = id => commits.push(id);
    adapter.onLocalExit = () => exits.push(1);
    adapter.onResyncRequired = () => resyncs.push(1);
    adapter.onFailure = (reason, message) => failures.push({ reason, message });
    adapter.onUserTransport = (_action, time, paused) => { events.push(`user:${time}:${paused}`); return true; };

    assert.equal(adapter.submit({ kind: "play" }), "solo");
    assert.equal(adapter.request({ kind: "play" }), false);
    adapter.restoreIfNeeded(12);
    await assert.rejects(() => adapter.apply({ kind: "play" }), (e: unknown) => e instanceof WatchPartyPlaybackError && e.reason === "invalidated");
    await assert.rejects(() => adapter.correct(12, 5), (e: unknown) => e instanceof WatchPartyPlaybackError && e.reason === "invalidated");

    adapter.prepare(context);
    adapter.prepare(context);
    assert.deepEqual(events, ["prepare:41"], "duplicate prepare for same context is ignored");

    assert.equal(adapter.canSeekLocally(50), true);
    assert.equal(adapter.canReachInPlace(50), true);
    const corrected = await adapter.correct(55, 5);
    assert.equal(corrected.sourceTime, 55);
    assert.equal(corrected.fileId, "41");
    assert.ok(events.includes("correct:55:5:41"));
    adapter.cancelCorrection();
    adapter.roomSeekArrived(60);
    adapter.roomCommandStarts(60);
    adapter.releaseHeldSeek();
    adapter.nudge(1.2);
    adapter.restoreIfNeeded(25);
    adapter.notifyResyncRequired();
    adapter.notifyFailure("hdr_transcode_unsupported", "HDR unsupported");
    assert.deepEqual(resyncs, [1]);
    assert.deepEqual(failures, [{ reason: "hdr_transcode_unsupported", message: "HDR unsupported" }]);

    adapter.update({ ...EMPTY_WATCH_PARTY_SNAPSHOT, sessionId: "s1", fileId: "41", sourceTime: 10, isEnded: false, isPlaying: false });
    adapter.update({ ...EMPTY_WATCH_PARTY_SNAPSHOT, sessionId: "s1", fileId: "41", sourceTime: 11, isEnded: false, isPlaying: false });
    assert.deepEqual(commits, ["s1"], "session commit fires once per id");

    assert.equal(adapter.submit({ kind: "pause" }), "dropped", "permission off drops request without falling through");
    assert.equal(adapter.request({ kind: "pause" }), true, "dropped request still returns true so caller does not run solo transport");

    adapter.canPlayPause = true;
    assert.equal(adapter.submit({ kind: "play" }), "sent");
    adapter.update({ ...EMPTY_WATCH_PARTY_SNAPSHOT, sessionId: "s1", isEnded: true });
    assert.equal(adapter.submit({ kind: "play" }), "dropped", "play from natural EOF is dropped");

    adapter.canSeek = true;
    assert.equal(adapter.submit({ kind: "seek", positionSeconds: 45 }), "sent");

    adapter.playerDidExit();
    assert.equal(exits.length, 1);
    assert.equal(adapter.context, undefined);

    adapter.prepare(context);
    adapter.stop();
    assert.equal(adapter.context, undefined);
    assert.deepEqual(adapter.snapshot, EMPTY_WATCH_PARTY_SNAPSHOT);
    assert.ok(events.includes("stop"));
    assert.ok(events.includes("cancel"));
    assert.ok(events.includes("arrived:60"));
    assert.ok(events.includes("starts:60"));
    assert.ok(events.includes("release"));
    assert.ok(events.includes("nudge:1.2"));
    assert.ok(events.includes("restore:25"));
});
