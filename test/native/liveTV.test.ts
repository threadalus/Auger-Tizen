import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { LivePlayer } from "../../src/player/liveTV.ts";
import { endReason, failure, liveCard, refusal } from "../../src/player/liveTVTrouble.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { ManualClock, settle } from "./support/clock.ts";
import { FakeSilo, fixture, problem, type Reply } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";

const start = "/tv/channels/ch-000/session";
const read = "/tv/sessions/session-7";
const beat = read + "/heartbeat";
const ready = { ...fixture("tv_live_session_ready"), channel_id: "ch-000", heartbeat_interval_seconds: 3 };
const starting = { ...ready, state: "starting", master_url: "" };
const master = String(fixture("tv_live_session_ready").master_url);
const delivery = master.slice("/api/v2".length);
const variant = delivery.replace("master.m3u8", "v.m3u8");
const ended = (reason: string, refusal?: unknown): Reply => ({
    status: 200, body: { ...ready, master_url: "", state: "ended", end_reason: reason, refusal },
});
const masterBody = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nv.m3u8";
const mediaBody = "#EXTM3U\n#EXTINF:4,\nsegment.ts";

async function rig() {
    const clock = new ManualClock();
    const fake = new FakeSilo(clock, undefined, "https://silo.example.test/proxy");
    const h = await connected({ clock, fake });
    await signIn(h);
    const owner = (await h.core.profiles.list())[0]!;
    h.core.profiles.select(owner);
    fake.extraRoutes.push((method, path) => {
        if (path === "/tv/capabilities") return { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"] } };
        if (path === "/tv/channels?mode=live") return { status: 200, body: fixture("tv_channels_live_only") };
        if (path === "/playback/capabilities") return { status: 200, body: fixture("playback_capability_available") };
        if (path === start) return { status: 201, body: ready };
        if (path === read && method === "DELETE") return { status: 204 };
        if (path === read || path === beat) return { status: 200, body: ready };
        return undefined;
    });
    fake.script(delivery, { status: 200, text: masterBody });
    fake.script(variant, { status: 200, text: mediaBody });
    const avplay = new FakeAVPlay();
    let seed = 0;
    const player = new LivePlayer(h.core.session, { avplay, clock, randomBytes: bytes => bytes.fill(++seed) }, () => {});
    const requests = (path: string, method?: string) => fake.requests.filter(r => r.path === path && (!method || r.method === method));
    const open = async () => { player.start(); await settle(); };
    const play = async () => { await open(); avplay.finishPrepare(); avplay.tick(0); avplay.tick(500); };
    return { ...h, avplay, player, requests, open, play };
}

for (const leave of [false, true]) test(`a live session ${leave ? "left while waiting stays stopped" : "waits for the outgoing scheduled stream slot"}`, async () => {
    const { player, requests, avplay } = await rig();
    let release!: () => void;
    const releasing = new Promise<void>(resolve => { release = resolve; });
    player.start("ch-000", releasing);
    await settle();
    assert.equal(requests("/playback/capabilities").length, 1);
    assert.equal(requests(start).length, 0);
    if (leave) player.stop();
    release();
    await settle();
    assert.equal(requests(start, "POST").length, leave ? 0 : 1);
    assert.equal(avplay.urls.length, leave ? 0 : 1);
    player.stop();
    await settle();
    assert.equal(requests(read, "DELETE").length, leave ? 0 : 1);
});

test("lost starts replay one identity, poll once per second, and preflight both playlists before AVPlay", async () => {
    const { player, clock, fake, avplay, requests, open } = await rig();
    assert.equal(requests("/tv/capabilities").length, 0);
    fake.dropNextAnswer(start);
    fake.script(start, { status: 201, body: starting }, { status: 201, body: starting });
    fake.script(read, { status: 200, body: { ...starting, state: "reconnecting" } });
    const held = fake.hold(variant);
    await open();
    player.start();
    await clock.advance(999);
    assert.equal(requests(start).length, 1);
    await clock.advance(1);
    const starts = requests(start);
    assert.equal(starts.length, 2);
    assert.ok(starts[0]?.body?.attempt_id);
    assert.deepEqual(starts[0]?.body, starts[1]?.body);
    assert.equal(starts[0]?.headers["x-profile-id"], "p-owner");
    assert.equal(starts[0]?.body?.installation_id, fixture("playback_capability_available").installation_id);
    await clock.advance(1999);
    assert.equal(requests(read).length, 1);
    await clock.advance(1);
    assert.equal(requests(read).length, 2);
    assert.equal(player.state.phase, "starting");
    assert.equal(avplay.urls.length, 0);
    for (const path of [delivery, variant]) {
        assert.equal(requests(path).length, 1);
        assert.deepEqual(Object.keys(requests(path)[0]!.headers), []);
    }
    held.release();
    await settle();
    assert.ok(avplay.urls[0] === fake.origin + master);
    assert.ok(!JSON.stringify(avplay.calls).includes(master));
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(500);
    assert.equal(avplay.state, "PLAYING");
    assert.equal(player.state.phase, "playing");
    player.stop();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
});

test("a pushed end after a lost start stops the replayed session before it loads", async () => {
    const { player, fake, avplay, requests, open, clock } = await rig();
    fake.dropNextAnswer(start);
    await open();
    assert.equal(requests(start).length, 1);
    player.sessionEnded("session-7", "stopped_by_admin");
    await clock.advance(1000);
    const starts = requests(start);
    assert.equal(starts.length, 2);
    assert.ok(starts[0]?.body?.attempt_id);
    assert.deepEqual(starts[1]?.body, starts[0]?.body);
    assert.deepEqual(player.state, { phase: "ended", message: "tv.live.ended.stoppedByAdmin" });
    assert.deepEqual(avplay.urls, []);
    assert.equal(requests(delivery).length, 0);
    assert.equal(requests(read).length, 0);
});

test("a pushed end before the start reply stops the matching session before it loads", async () => {
    const { player, fake, avplay, requests, open, clock } = await rig();
    const held = fake.hold(start);
    await open();
    assert.equal(fake.heldReplies, 1);
    player.sessionEnded("session-7", "stopped_by_admin");
    player.sessionEnded("session-7", "expired");
    player.sessionEnded("other", "source_changed");
    held.release();
    await clock.advance(30000);
    assert.deepEqual(player.state, { phase: "ended", message: "tv.live.ended.stoppedByAdmin" });
    assert.deepEqual(avplay.urls, []);
    assert.equal(requests(delivery).length, 0);
    assert.equal(requests(start).length, 1);
    assert.equal(requests(beat).length, 0);
    assert.equal(requests(read).length, 0);
});

test("a pushed end beats an outstanding heartbeat and cannot release or reopen the ended session", async () => {
    const { player, play, fake, avplay, requests, clock } = await rig();
    await play();
    const held = fake.hold(beat, true);
    await clock.advance(3000);
    assert.equal(fake.heldReplies, 1);
    player.sessionEnded("other", "stopped_by_admin");
    assert.equal(avplay.state, "PLAYING");
    player.sessionEnded("session-7", "stopped_by_admin");
    player.sessionEnded("session-7", "expired");
    assert.equal(avplay.state, "NONE");
    held.release();
    await clock.advance(30000);
    assert.deepEqual(player.state, { phase: "ended", message: "tv.live.ended.stoppedByAdmin" });
    assert.equal(requests(beat).length, 1);
    assert.equal(requests(start).length, 1);
    assert.equal(requests(read).length, 0);
});

test("a pushed reconnectable end replaces only the named session before its heartbeat", async () => {
    const { player, play, fake, requests } = await rig();
    await play();
    fake.script(start, { status: 201, body: { ...ready, id: "session-8" } });
    fake.script(delivery, { status: 200, text: mediaBody });
    player.sessionEnded("session-7", "source_changed");
    player.sessionEnded("session-7", "source_changed");
    await settle();
    player.sessionEnded("session-7", "stopped");
    assert.equal(requests(start).length, 2);
    assert.equal(requests(beat).length, 0);
    assert.equal(requests(read).length, 0);
    assert.equal(player.state.phase, "starting");
    player.stop();
});

test("a paused channel stays alive, sends transitions immediately, counts only playback stalls and stops once", async () => {
    const { player, avplay, requests, clock, play } = await rig();
    await play();
    await clock.advance(2999);
    assert.equal(requests(beat).length, 0);
    await clock.advance(1);
    assert.equal(requests(beat).length, 1);
    avplay.listener!.onbufferingstart();
    avplay.listener!.onbufferingstart();
    await clock.advance(1000);
    avplay.listener!.onbufferingcomplete();
    player.pause(true);
    await settle();
    assert.equal(avplay.state, "PAUSED");
    await clock.advance(3000);
    player.pause(false);
    await settle();
    assert.equal(avplay.state, "PLAYING");
    assert.deepEqual(requests(beat).map(r => r.body), [false, true, true, false].map(is_paused => ({ is_paused })));
    assert.equal(requests(start).length, 1);
    player.stop();
    player.stop();
    await clock.advance(10000);
    assert.equal(avplay.state, "NONE");
    assert.equal(player.state.phase, "ended");
    assert.equal(player.stats.buffering, 1);
    assert.equal(player.stats.playedMs, 3000);
    assert.equal(requests(beat).length, 4);
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(clock.scheduled, 0);
});

for (const exit of ["close", "profile", "logout"] as const) {
    test(`a late grant after ${exit} is released with the opening Authority and never played`, async () => {
        const { player, core, fake, avplay, clock, requests, open } = await rig();
        const held = fake.hold(start);
        await open();
        assert.equal(fake.heldReplies, 1);
        if (exit === "close") player.stop();
        if (exit === "profile") core.profiles.clear();
        if (exit === "logout") await core.session.logout();
        held.release();
        await clock.advance(16000);
        assert.equal(avplay.urls.length, 0);
        assert.equal(requests(beat).length, 0);
        assert.equal(requests(read, "DELETE").length, 1);
        const headers = requests(read, "DELETE")[0]!.headers;
        assert.equal(headers["x-profile-id"], "p-owner");
        assert.ok(headers.authorization && headers.authorization === requests(start)[0]!.headers.authorization);
    });
}

test("leaving while opening cancels a pending read and rejects a stale AVPlay prepare", async () => {
    for (const wait of ["read", "prepare"]) {
        const { player, core, fake, avplay, clock, requests, open } = await rig();
        if (wait === "read") fake.script(start, { status: 201, body: starting });
        const held = fake.hold(read, true);
        await open();
        if (wait === "read") await clock.advance(1000);
        core.profiles.clear();
        held.release();
        if (wait === "prepare") avplay.finishPrepare();
        await clock.advance(5000);
        assert.equal(avplay.state, "NONE");
        assert.equal(avplay.urls.length, wait === "read" ? 0 : 1);
        assert.equal(requests(read, "DELETE").length, 1);
        assert.equal(requests(beat).length, 0);
    }
});

test("live HLS keeps the master's behind query and leaves the playlist start position to AVPlay", async () => {
    const { fake, player, avplay, requests, play } = await rig();
    const media = variant + "?behind=8";
    fake.scripted.set(delivery, [{ status: 200, text: masterBody + "?behind=8" }]);
    fake.script(media, { status: 200, text: "#EXTM3U\n#EXT-X-START:TIME-OFFSET=-8.000\n#EXTINF:4,\nsegment.ts" });
    fake.script(start, { status: 201, body: { ...ready, live_offset_seconds: 8 } });
    await play();
    assert.equal(requests(media).length, 1);
    assert.equal(requests(variant).length, 0);
    assert.deepEqual(avplay.urls, [fake.origin + master]);
    assert.equal(avplay.state, "PLAYING");
    assert.deepEqual(avplay.calls.filter(call => call.startsWith("seekTo")), []);
    player.stop();
});

test("known unsafe, malformed and unverified HLS never reach AVPlay", async () => {
    for (const [path, answer] of [[variant, { status: 200, text: "#EXTM3U\n#EXT-X-DEFINE:NAME=x" }],
        [delivery, { status: 200, text: "#EXTM3U\nsegment-{$x}" }], [variant, { status: 403 }],
        [delivery, { status: 200, text: "#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES" }],
        [delivery, { status: 200, text: "<html>gateway</html>" }]] as const) {
        const { player, fake, avplay, requests, open } = await rig();
        fake.scripted.set(path, [answer]);
        await open();
        assert.equal(avplay.urls.length, 0);
        assert.equal(player.state.phase, "refused");
        assert.ok(!JSON.stringify(player.state).includes(master));
        assert.equal(requests(read, "DELETE").length, 1);
    }
});

test("both kinds of final refusal stay local and never retry, even with Retry-After", async () => {
    for (const [type, code, message] of [
        ["tv_stream_limit_reached", "source", "tv.live.refused.limit.source"],
        ["tv_stream_limit_reached", "server", "tv.live.refused.limit.server"],
        ["tv_stream_limit_reached", "account", "tv.live.refused.limit.account"],
        ["tv_stream_limit_reached", "conversion_off", "tv.live.refused.limit.conversion_off"],
        ["tv_stream_limit_reached", "conversion_limit", "tv.live.refused.limit.conversion_limit"],
        ["tv_stream_limit_reached", "conversion_too_slow", "player.subtitleSync.failureUnavailable"],
        ["tv_stream_limit_reached", "future", "tv.live.refused.limit.title"],
        ["permission_denied", undefined, "error.permission_denied"],
        ["tv_source_refused", undefined, "error.tv_source_refused"],
        ["tv_unsupported_source", undefined, "error.tv_unsupported_source"],
        ["tv_stream_stopped", undefined, "tv.live.ended.stoppedByAdmin"],
        ["dependency_unavailable", "repeating_clip", "tv.live.ended.repeatingClip"],
        ["future", undefined, "tv.live.refused.error.body"],
    ] as const) for (const deferred of [false, true]) {
        const { player, fake, requests, clock, open } = await rig();
        if (deferred) {
            fake.script(start, { status: 201, body: starting });
            fake.script(read, ended("ingest_ended", { type, code, retry_after_seconds: 1 }));
        } else {
            const p = problem(type === "dependency_unavailable" ? 503 : 409, type, "untrusted text", { "Retry-After": "1" });
            fake.script(start, { ...p, body: { ...p.body as object, errors: [{ location: "path.channel_id", code: code ?? "future" }] } });
        }
        await open();
        await clock.advance(610000);
        assert.deepEqual(player.state, { phase: "refused", message });
        assert.equal(requests(start).length, 1);
    }
});

test("source retries use new attempts after 5, 15, 30 and 60 seconds and respect deferred waits", async () => {
    const { player, fake, requests, clock, open } = await rig();
    const refusal = problem(503, "dependency_unavailable", "private");
    fake.script(start, refusal, refusal, refusal, refusal, { status: 201, body: starting });
    fake.script(read, ended("ingest_ended", { type: "dependency_unavailable", retry_after_seconds: 80 }));
    await open();
    for (const seconds of [5, 15, 30, 60, 81]) {
        const count = requests(start).length;
        await clock.advance(seconds * 1000 - 1);
        assert.equal(requests(start).length, count);
        await clock.advance(1);
        assert.equal(requests(start).length, count + 1);
    }
    const starts = requests(start);
    assert.equal(new Set(starts.map(r => r.body?.attempt_id)).size, starts.length);
    assert.equal(new Set(starts.map(r => r.body?.player_instance_id)).size, 1);
    player.stop();
});

test("a heartbeat outage leaves playback alone, 410 reads the end reason, and unknown ends are local", async () => {
    for (const [reason, message] of [
        ["stopped_by_admin", "tv.live.ended.stoppedByAdmin"], ["replaced", "tv.live.ended.replaced"],
        ["stopped", "tv.live.ended.stopped"], ["access_changed", "tv.live.ended.access"],
        ["signed_out", "tv.live.ended.signedOut"], ["profile_changed", "tv.live.ended.signedOut"],
        ["repeating_clip", "tv.live.ended.repeatingClip"], ["unsupported_source", "error.tv_unsupported_source"],
        ["outranked", "tv.live.refused.limit.source"], ["future text", "tv.live.ended.title"],
    ] as const) {
        const { player, fake, avplay, requests, clock, play } = await rig();
        fake.dropNextAnswer(beat);
        fake.script(beat, { status: 200, body: ready }, problem(410, "tv_session_ended", "injected"));
        fake.script(read, ended(reason));
        await play();
        await clock.advance(3000);
        assert.equal(avplay.state, "PLAYING");
        await clock.advance(30000);
        assert.equal(avplay.state, "NONE");
        assert.deepEqual(player.state, { phase: "ended", message });
        assert.equal(requests(read, "GET").length, 1);
        assert.equal(requests(start).length, 1);
        assert.equal(requests(beat).length, 2);
    }
});

for (const source of ["heartbeat", "session read"]) {
    test(`expiry on a ${source} waits for Play and starts a fresh session after the heartbeat interval changes`, async () => {
        const { fake, requests, player, clock, avplay, play } = await rig();
        fake.script(beat, { status: 200, body: { ...ready, heartbeat_interval_seconds: 6 } });
        if (source === "heartbeat") fake.script(beat, ended("expired"));
        else {
            fake.script(beat, { status: 410 });
            fake.script(read, { status: 200, body: {
                ...ready, state: "ended", master_url: "", end_reason: "expired", timeshift_window_seconds: 2,
            } });
        }
        await play();
        player.pause(true);
        await clock.advance(5999);
        assert.equal(requests(beat).length, 1);
        await clock.advance(1);
        assert.equal(requests(beat).length, 2);
        // The paused picture stays until Play.
        assert.equal(avplay.state, "PAUSED");
        await clock.advance(30000);
        assert.equal(requests(beat).length, 2);
        assert.equal(requests(read, "GET").length, source === "heartbeat" ? 0 : 1);
        assert.equal(requests(start).length, 1);
        assert.equal(avplay.state, "PAUSED");
        assert.deepEqual(player.state.phase === "playing" && player.state.mode, source === "heartbeat" ? "interrupted" : "expired");
        assert.equal(avplay.urls.length, 1);
        fake.script(delivery, { status: 200, text: mediaBody });
        player.pause(false);
        assert.deepEqual(player.state, { phase: "starting", message: "tv.live.reconnecting" });
        assert.equal(avplay.state, "NONE");
        await settle();
        assert.equal(requests(start).length, 2);
        assert.notEqual(requests(start)[0]?.body?.attempt_id, requests(start)[1]?.body?.attempt_id);
        avplay.finishPrepare();
        assert.equal(avplay.state, "PLAYING");
        player.stop();
    });
}

test("a stream ending in AVPlay reads the session before choosing a local outcome", async () => {
    for (const event of ["error", "complete"]) {
        const { player, fake, avplay, requests, play, clock } = await rig();
        await play();
        fake.script(read, ended("stopped_by_admin"));
        if (event === "error") avplay.listener!.onerror(master);
        else avplay.listener!.onstreamcompleted();
        await clock.advance(2000);
        assert.deepEqual(player.state, { phase: "ended", message: "tv.live.ended.stoppedByAdmin" });
        assert.equal(requests(start).length, 1);
        assert.equal(avplay.state, "NONE");
        assert.ok(!JSON.stringify(player.stats).includes(master));
    }
});

test("when a live source ends, reopen once immediately then back off, and fence stale callbacks", async () => {
    const { player, fake, avplay, requests, play, clock } = await rig();
    await play();
    const old = avplay.listener!;
    fake.script(beat, ended("upstream_lost"), ended("server_stopping"));
    fake.script(delivery, { status: 200, text: mediaBody }, { status: 200, text: mediaBody });
    await clock.advance(3000);
    assert.equal(requests(start).length, 2);
    avplay.finishPrepare();
    old.onerror(master);
    await clock.advance(3999);
    assert.equal(requests(start).length, 2);
    await clock.advance(1);
    assert.equal(requests(start).length, 3);
    player.stop();
});

test("network retries use Apple timing and stop after ten minutes", async () => {
    const { player, fake, requests, clock, open } = await rig();
    fake.script(start, ...Array.from({ length: 60 }, () => ({ status: 502 })));
    await open();
    for (const seconds of [1, 2, 4, 8, 15, 15]) {
        const count = requests(start).length;
        await clock.advance(seconds * 1000 - 1);
        assert.equal(requests(start).length, count);
        await clock.advance(1);
        assert.equal(requests(start).length, count + 1);
    }
    await clock.advance(600000);
    assert.equal(new Set(requests(start).map(r => r.body?.attempt_id)).size, 1);
    assert.equal(player.state.phase, "refused");
    assert.equal(clock.scheduled, 0);
});

test("leaving a pending playlist releases immediately and prevents playback after the answer", async () => {
    const { player, fake, requests, avplay, open, clock } = await rig();
    const held = fake.hold(delivery, true);
    await open();
    assert.equal(fake.heldReplies, 1);
    player.stop();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
    held.release();
    await clock.advance(20000);
    assert.equal(avplay.urls.length, 0);
    assert.equal(requests(beat).length, 0);
});

test("an unavailable Profile never tunes and a page of unsupported channels advances without tuning one", async () => {
    for (const available of [false, true]) {
        const { fake, requests, player, open } = await rig();
        if (!available) fake.script("/tv/capabilities", { status: 200, body: fixture("tv_capabilities_disabled") });
        fake.script("/tv/channels?mode=live", { status: 200, body: {
            items: [{ id: "bad", mode: "live", listed: true, unplayable: "unsupported" }], page: { has_more: true, next_cursor: "next" },
        } });
        fake.script("/tv/channels?mode=live&cursor=next", { status: 200, body: fixture("tv_channels_live_only") });
        await open();
        assert.equal(requests(start).length, Number(available));
        assert.equal(requests("/tv/channels?mode=live").length, Number(available));
        assert.equal(requests("/tv/channels/bad/session").length, 0);
        player.stop();
    }
});

test("a running Profile switch releases the session once and consumes no late heartbeat", async () => {
    const { core, requests, fake, clock, play, avplay, player } = await rig();
    const held = fake.hold(beat, true);
    await play();
    await clock.advance(3000);
    core.profiles.clear();
    held.release();
    await clock.advance(30000);
    assert.equal(avplay.state, "NONE");
    assert.equal(requests(beat).length, 1);
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(requests(read, "DELETE")[0]?.headers["x-profile-id"], "p-owner");
    assert.equal(player.state.phase, "ended");
    assert.equal(clock.scheduled, 0);
});

test("a revoked permission on heartbeat stops playback instead of retrying the refusal", async () => {
    const { fake, requests, player, avplay, clock, play } = await rig();
    fake.script(beat, problem(403, "permission_denied", "private"));
    await play();
    await clock.advance(15000);
    assert.equal(requests(beat).length, 1);
    assert.equal(avplay.state, "NONE");
    assert.deepEqual(player.state, { phase: "refused", message: "error.permission_denied" });
});

test("a current session read refusal stops playback without retry", async () => {
    const { fake, requests, player, avplay, clock, play } = await rig();
    fake.script(beat, { status: 410 });
    fake.script(read, problem(403, "permission_denied", "private", { "Retry-After": "1" }));
    await play();
    await clock.advance(15000);
    assert.deepEqual(player.state, { phase: "refused", message: "error.permission_denied" });
    assert.equal(avplay.state, "NONE");
    assert.equal(avplay.urls.length, 1);
    assert.equal(requests(beat).length, 1);
    assert.equal(requests(read, "GET").length, 1);
    assert.equal(requests(start).length, 1);
});

test("recovery checks the retained playlist again and reloads without another start", async () => {
    const { fake, requests, avplay, clock, play, player } = await rig();
    await play();
    fake.script(delivery, { status: 200, text: mediaBody });
    const old = avplay.listener!;
    old.onstreamcompleted();
    await clock.advance(999);
    assert.equal(requests(read, "GET").length, 0);
    await clock.advance(1);
    assert.equal(requests(read, "GET").length, 1);
    assert.equal(requests(start).length, 1);
    assert.equal(requests(delivery).length, 2);
    assert.equal(avplay.pendingPrepares, 1);
    avplay.finishPrepare();
    old.onerror(master);
    assert.equal(avplay.state, "PLAYING");
    player.stop();
});

test("a delayed pause heartbeat cannot undo the newer resume cadence", async () => {
    const { fake, requests, player, clock, play } = await rig();
    fake.script(beat, { status: 200, body: { ...ready, heartbeat_interval_seconds: 8 } }, { status: 200, body: ready });
    const held = fake.hold(beat);
    await play();
    player.pause(true);
    await settle();
    player.pause(false);
    await settle();
    held.release();
    await clock.advance(3000);
    assert.deepEqual(requests(beat).map(r => r.body?.is_paused), [true, false, false]);
    player.stop();
});

for (const oldReadFirst of [true, false]) {
    test(`an obsolete paused session read cannot replace the resumed cadence when it completes ${oldReadFirst ? "first" : "last"}`, async () => {
        const { fake, requests, player, clock, play } = await rig();
        await play();
        fake.script(beat, { status: 410 });
        fake.script(read, { status: 200, body: { ...ready, heartbeat_interval_seconds: 8 } });
        const oldRead = fake.hold(read);
        player.pause(true);
        await settle();
        const currentBeat = fake.hold(beat);
        fake.script(beat, { status: 200, body: ready });
        player.pause(false);
        await settle();
        assert.equal(requests(read, "GET").length, 1);
        assert.equal(requests(beat).length, 2);
        if (oldReadFirst) {
            oldRead.release();
            await clock.advance(8000);
            assert.equal(requests(beat).length, 2);
            currentBeat.release();
        } else {
            currentBeat.release();
            await clock.advance(1000);
            oldRead.release();
        }
        await clock.advance(oldReadFirst ? 2999 : 1999);
        assert.equal(requests(beat).length, 2);
        await clock.advance(1);
        assert.equal(requests(beat).length, 3);
        assert.equal(requests(read, "GET").length, 1);
        assert.equal(requests(start).length, 1);
        player.stop();
    });
}

for (const [oldStatus, timing] of [[404, "while Play is pending"], [404, "after the picture returns"], [502, "while Play is pending"]] as const) {
    test(`an obsolete ${oldStatus} cannot interrupt recovery ${timing}`, async () => {
        const { core, fake, requests, player, avplay, clock, play } = await rig();
        await play();
        player.pause(true);
        await settle();
        avplay.listener!.onerror(master);
        fake.script(beat, { status: 404 });
        fake.script(read, { status: oldStatus }, { status: 200, body: ready });
        const oldRead = fake.hold(read);
        await clock.advance(3000);
        assert.equal(requests(read, "GET").length, 1);
        fake.script(delivery, { status: 200, text: mediaBody });
        const currentRead = fake.hold(read);
        player.pause(false);
        await settle();
        assert.equal(requests(read, "GET").length, 2);
        if (timing === "while Play is pending") {
            oldRead.release();
            await clock.advance(1000);
            assert.equal(avplay.state, "NONE");
            assert.equal(avplay.urls.length, 1);
            assert.equal(requests(start).length, 1);
            assert.equal(requests(read, "GET").length, 2);
        }
        currentRead.release();
        await settle();
        assert.equal(avplay.urls.length, 2);
        avplay.finishPrepare();
        avplay.tick(0);
        avplay.tick(500);
        if (timing === "after the picture returns") {
            assert.equal(player.state.phase, "playing");
            assert.equal(player.state.mode, "playing");
            oldRead.release();
            await settle();
        }
        assert.equal(player.state.phase, "playing");
        assert.equal(avplay.state, "PLAYING");
        assert.equal(requests(start).length, 1);
        assert.equal(requests(read, "GET").length, 2);
        assert.equal(avplay.urls.length, 2);
        assert.equal(requests(read, "DELETE").length, 0);
        if (timing === "while Play is pending") player.stop();
        else core.profiles.clear();
        await settle();
        assert.equal(requests(read, "DELETE").length, 1);
        player.stop();
        await clock.advance(10000);
        const stops = requests(read, "DELETE");
        assert.equal(stops.length, 1);
        assert.equal(stops[0]?.headers["x-profile-id"], "p-owner");
        assert.equal(avplay.state, "NONE");
        assert.equal(clock.scheduled, 0);
    });
}

test("an obsolete retryable read error cannot postpone the resumed heartbeat", async () => {
    const { fake, requests, player, avplay, clock, play } = await rig();
    await play();
    player.pause(true);
    await settle();
    fake.script(beat, { status: 404 });
    fake.script(read, { status: 502 });
    const oldRead = fake.hold(read);
    await clock.advance(3000);
    assert.equal(requests(read, "GET").length, 1);
    fake.script(beat, { status: 200, body: ready });
    player.pause(false);
    await clock.advance(1000);
    oldRead.release();
    await clock.advance(1999);
    assert.equal(requests(beat).length, 3);
    await clock.advance(1);
    assert.equal(player.state.phase, "playing");
    assert.equal(avplay.state, "PLAYING");
    assert.equal(requests(read, "GET").length, 1);
    assert.equal(requests(beat).length, 4);
    assert.equal(requests(start).length, 1);
    assert.equal(avplay.urls.length, 1);
    player.stop();
});

test("Play supersedes the heartbeat scheduled after a retryable paused read", async () => {
    const { fake, requests, player, avplay, clock, play } = await rig();
    await play();
    player.pause(true);
    await settle();
    avplay.listener!.onerror(master);
    fake.script(beat, { status: 410 });
    fake.script(read, { status: 502 });
    await clock.advance(3000);
    assert.equal(requests(beat).length, 2);
    assert.equal(requests(read, "GET").length, 1);

    fake.script(delivery, { status: 200, text: mediaBody });
    const recovery = fake.hold(read);
    player.pause(false);
    await clock.advance(3000);
    assert.equal(requests(beat).length, 2);
    assert.equal(requests(read, "GET").length, 2);
    assert.equal(avplay.urls.length, 1);
    recovery.release();
    await settle();
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(500);
    await clock.advance(2999);
    assert.equal(requests(beat).length, 2);
    await clock.advance(1);
    assert.equal(requests(beat).length, 3);
    assert.equal(requests(read, "GET").length, 2);
    assert.equal(avplay.state, "PLAYING");
    assert.equal(avplay.urls.length, 2);
    assert.equal(requests(start).length, 1);
    player.stop();
});

test("an unexpected session on heartbeat cannot redirect cleanup", async () => {
    const { fake, requests, player, clock, play } = await rig();
    fake.script(beat, { status: 200, body: { ...ready, id: "other" } });
    await play();
    await clock.advance(3000);
    assert.equal(player.state.phase, "refused");
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(requests("/tv/sessions/other").length, 0);
});

test("an AVPlay stall that does not clear reloads the same session after eight seconds", async () => {
    const { fake, requests, player, avplay, clock, play } = await rig();
    await play();
    fake.script(delivery, { status: 200, text: mediaBody });
    avplay.listener!.onbufferingstart();
    await clock.advance(7999);
    assert.equal(avplay.urls.length, 1);
    await clock.advance(1);
    assert.equal(requests(start).length, 1);
    assert.equal(avplay.urls.length, 2);
    assert.equal(player.stats.buffering, 1);
    player.stop();
});

test("an open with only zero playback progress is checked again after the picture timeout", async () => {
    const { fake, requests, player, avplay, clock, open } = await rig();
    await open();
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(0);
    assert.equal(player.state.phase, "playing");
    assert.equal(player.state.mode, "waiting");
    assert.equal(player.stats.playedMs, 0);
    fake.script(read, ended("access_changed"));
    await clock.advance(20999);
    assert.equal(player.stats.playedMs, 0);
    assert.equal(requests(read, "GET").length, 0);
    await clock.advance(1);
    assert.equal(requests(read, "GET").length, 1);
    assert.equal(avplay.state, "NONE");
    assert.deepEqual(player.state, { phase: "ended", message: "tv.live.ended.access" });
});

test("an Account sign-out during playback stops the transport and ends the opening Profile's grant", async () => {
    const { core, requests, clock, play, avplay } = await rig();
    await play();
    await core.session.logout();
    await clock.advance(30000);
    assert.equal(avplay.state, "NONE");
    assert.equal(requests(beat).length, 0);
    assert.equal(requests(read, "DELETE").length, 1);
    assert.ok(requests(read, "DELETE")[0]!.headers.authorization === requests(start)[0]!.headers.authorization);
});

test("a session that ended without a reason stays paused, and restarts for a viewer who is watching", async () => {
    for (const paused of [true, false]) {
        const { fake, player, play, clock, avplay, requests } = await rig();
        fake.script(beat, { status: 200, body: { ...ready, state: "ended", master_url: "" } });
        await play();
        fake.script(delivery, { status: 200, text: mediaBody });
        if (paused) player.pause(true);
        else await clock.advance(3000);
        await settle();
        assert.equal(player.state.phase, paused ? "playing" : "starting");
        assert.equal(avplay.state, paused ? "PAUSED" : "NONE");
        assert.equal(requests(start).length, paused ? 1 : 2);
        player.stop();
    }
});

test("a picture that fails in a pause counts the pause against what the channel keeps", async () => {
    for (const seconds of [1, 2]) {
        const { fake, player, play, clock, avplay } = await rig();
        fake.script(beat, { status: 200, body: { ...ready, timeshift_window_seconds: 2 } });
        await play();
        player.pause(true);
        await settle();
        avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await clock.advance(seconds * 1000);
        assert.equal(player.pausedTooLong, seconds === 2);
        player.stop();
    }
});

for (const gone of [404, 410]) test(`a session the Server no longer knows (${gone}) in a long pause counts as paused too long`, async () => {
    const { fake, player, play, clock, avplay } = await rig();
    fake.script(beat, { status: 200, body: { ...ready, timeshift_window_seconds: 2 } }, { status: 410 });
    fake.script(read, { status: gone });
    await play();
    player.pause(true);
    await clock.advance(3000);
    await settle();
    assert.equal(player.state.phase === "playing" && player.state.mode, "expired");
    assert.equal(avplay.state, "PAUSED");
    player.stop();
});

test("Play after expiry distinguishes the Server's pause window from a shorter interruption", async () => {
    for (const seconds of [2, 0]) {
        const { fake, player, play, clock, avplay } = await rig();
        fake.script(beat, { status: 200, body: ready }, { status: 200, body: {
            ...ready, state: "ended", master_url: "", end_reason: "expired", timeshift_window_seconds: seconds,
        } });
        await play();
        player.pause(true);
        await clock.advance(3000);
        assert.equal(player.state.phase === "playing" && player.state.mode, seconds ? "expired" : "interrupted");
        assert.equal(avplay.state, "PAUSED");
        if (seconds) player.pause(false);
        else player.stop();
        assert.equal(avplay.state, "NONE", "Play and leaving both let the picture go");
        player.stop();
        await settle();
    }
});

test("a session read that fails during playback leaves the picture alone and asks again after the next heartbeat", async () => {
    const { player, fake, avplay, clock, requests, play } = await rig();
    await play();
    fake.script(beat, { status: 404 }, { status: 404 });
    fake.script(read, { status: 502 }, { status: 200, body: ready });
    await clock.advance(3000);
    assert.equal(requests(read, "GET").length, 1);
    assert.equal(player.state.phase, "playing");
    await clock.advance(3000);
    assert.equal(requests(read, "GET").length, 2);
    assert.equal(player.state.phase, "playing");
    assert.equal(avplay.state, "PLAYING");
    assert.equal(avplay.urls.length, 1, "the open stream is not opened again");
    player.stop();
});

for (const moment of ["before the first picture", "during a stall"] as const) {
    test(`resuming ${moment} still notices a stream that shows nothing`, async () => {
        const { player, avplay, clock, requests, open } = await rig();
        await open();
        avplay.finishPrepare();
        if (moment === "during a stall") {
            avplay.tick(0);
            avplay.tick(500);
            avplay.listener!.onbufferingstart();
            assert.equal(player.state.phase, "playing");
            assert.equal(player.state.mode, "buffering");
        }
        player.pause(true);
        await clock.advance(1000);
        player.pause(false);
        await clock.advance(19999);
        assert.equal(requests(read, "GET").length, 0);
        assert.equal(player.stats.playedMs, 0, "time without a picture is not counted");
        await clock.advance(1);
        assert.equal(player.state.phase, "starting");
        await clock.advance(1000);
        assert.equal(requests(read, "GET").length, 1);
        player.stop();
    });
}

for (const answer of ["ready", "unanswered"] as const) {
    test(`a heartbeat lost while the TV prepares the stream does not open it twice when the read is ${answer}`, async () => {
        const { player, fake, avplay, clock, requests, open } = await rig();
        fake.script(beat, { status: 404 });
        fake.script(read, answer === "ready" ? { status: 200, body: ready } : { status: 502 });
        await open();
        await clock.advance(6000);
        assert.equal(requests(read, "GET").length, 1);
        assert.equal(requests(beat).length, 2, "heartbeats go on");
        assert.equal(avplay.urls.length, 1);
        avplay.finishPrepare();
        avplay.tick(0);
        avplay.tick(500);
        assert.equal(player.state.phase, "playing");
        assert.equal(avplay.state, "PLAYING");
        player.stop();
    });
}

test("a source that ends during playback and names a wait is not reopened before it", async () => {
    const { player, fake, clock, requests, play } = await rig();
    await play();
    fake.script(beat, ended("ingest_ended", { type: "dependency_unavailable", retry_after_seconds: 80 }));
    await clock.advance(3000);
    await clock.advance(79999);
    assert.equal(requests(start).length, 1);
    await clock.advance(1);
    assert.equal(requests(start).length, 2);
    player.stop();
});

test("a sign-in refresh that is briefly unavailable leaves the picture alone", async () => {
    const { player, core, fake, avplay, clock, requests, play } = await rig();
    await play();
    fake.script(beat, problem(401, "authentication_required", "injected"));
    fake.script("/auth/refresh", { status: 503 });
    await clock.advance(3000);
    assert.equal(core.session.signedIn, true);
    assert.equal(player.state.phase, "playing");
    assert.equal(avplay.state, "PLAYING");
    await clock.advance(30000);
    assert.equal(player.state.phase, "playing");
    assert.ok(requests(beat).length > 1);
    player.stop();
});

test("a Server without playback and a list without a playable channel never tune", async () => {
    const none = fixture("tv_channels_none_allowed");
    const again = { ...none, page: { has_more: true, next_cursor: "same" } };
    for (const [path, replies, message, reads] of [
        ["/playback/capabilities", [fixture("playback_capability_unconfigured")], "tv.unavailable.body", 1],
        ["/tv/channels?mode=live", [none], "tv.player.channelGone.body", 1],
        ["/tv/channels?mode=live", [again], "tv.player.channelGone.body", 2],
    ] as const) {
        const { player, fake, requests, open } = await rig();
        fake.script(path, ...replies.map(body => ({ status: 200, body })));
        fake.extraRoutes.unshift((_method, asked) => asked.startsWith("/tv/channels?") && asked.includes("same") ? { status: 200, body: again } : undefined);
        await open();
        assert.deepEqual(player.state, { phase: "refused", message });
        assert.equal(fake.requests.filter(r => r.path.startsWith(path)).length, reads, "a repeated page ends the search");
        assert.equal(requests(start).length, 0);
    }
});

for (const [pending, beforeRetry, afterRetry] of [["heartbeat", 1, 2], ["session read", 2, 3]] as const) {
    test(`pressing Play while a ${pending} is unanswered leaves only the current read's retry`, async () => {
        const { player, fake, avplay, clock, requests, play } = await rig();
        await play();
        player.pause(true);
        await settle();
        avplay.listener!.onerror(master);
        fake.script(beat, { status: 404 });
        if (pending === "session read") fake.script(read, { status: 502 });
        const held = fake.hold(pending === "heartbeat" ? beat : read);
        await clock.advance(3000);
        assert.equal(requests(read, "GET").length, pending === "heartbeat" ? 0 : 1);
        fake.script(read, { status: 502 });
        fake.script(delivery, { status: 200, text: mediaBody });
        if (pending === "heartbeat") held.release();
        player.pause(false);
        await settle();
        assert.equal(requests(read, "GET").length, beforeRetry);
        if (pending === "session read") held.release();
        await clock.advance(999);
        assert.equal(requests(read, "GET").length, beforeRetry);
        assert.equal(avplay.urls.length, 1);
        await clock.advance(1);
        assert.equal(requests(read, "GET").length, afterRetry);
        assert.equal(requests(beat).length, 2);
        assert.equal(avplay.urls.length, 2);
        avplay.finishPrepare();
        avplay.tick(0);
        avplay.tick(500);
        await clock.advance(10000);
        assert.equal(player.state.phase, "playing");
        assert.equal(avplay.state, "PLAYING");
        assert.equal(requests(read, "GET").length, afterRetry);
        assert.equal(requests(beat).length, 5);
        assert.equal(requests(start).length, 1);
        assert.equal(avplay.urls.length, 2);
        player.stop();
        await settle();
        assert.equal(requests(read, "DELETE").length, 1);
        assert.equal(fake.heldReplies, 0);
        assert.equal(clock.scheduled, 0);
    });
}

for (const answer of ["ready", "unanswered"] as const) {
    test(`a channel lost while paused stays closed until Play when the session read is ${answer}`, async () => {
        const { player, fake, avplay, clock, requests, play } = await rig();
        await play();
        player.pause(true);
        await settle();
        avplay.listener!.onerror(master);
        fake.script(beat, { status: 404 });
        fake.script(read, answer === "ready" ? { status: 200, body: ready } : { status: 502 });
        await clock.advance(5000);
        assert.equal(requests(read, "GET").length, 1, "the next heartbeat asks again, not a retry");
        assert.equal(player.state.phase, "playing");
        assert.equal(avplay.urls.length, 1);
        fake.script(delivery, { status: 200, text: mediaBody });
        player.pause(false);
        await settle();
        assert.equal(avplay.urls.length, 2);
        player.stop();
    });
}

test("viewer playback starts only the tuned live channel and waits for positive play time", async () => {
    const { player, fake, avplay, clock, requests } = await rig();
    const target = "/tv/channels/ch-104/session";
    const granted = { ...ready, channel_id: "ch-104" };
    fake.script(target, { status: 201, body: granted });
    fake.script(beat, { status: 200, body: granted });
    player.start("ch-104");
    await settle();
    assert.equal(requests(target).length, 1);
    assert.equal(requests(start).length, 0);
    assert.equal(requests("/tv/capabilities").length, 0);
    assert.equal(requests("/tv/channels?mode=live").length, 0);
    assert.equal(requests(delivery).length, 1);
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(0);
    assert.equal(player.state.phase, "playing");
    assert.equal(player.state.mode, "waiting");
    assert.equal(player.stats.playedMs, 0);
    await clock.advance(3500);
    assert.equal(requests(beat).length, 1);
    assert.equal(requests(read, "GET").length, 0);
    assert.equal(player.stats.buffering, 0);
    avplay.tick(500);
    assert.equal(player.state.mode, "playing");
    player.stop();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
});

test("a repeated join position is not a picture until the play time moves", async () => {
    const { player, avplay } = await rig();
    await player.start();
    await settle();
    avplay.finishPrepare();
    avplay.tick(90000);
    avplay.tick(90000);
    assert.equal(player.state.phase, "playing");
    assert.equal(player.state.mode, "waiting");
    avplay.tick(90500);
    assert.equal(player.state.mode, "playing");
    player.stop();
});

test("a live load paused before its first picture is still new when it resumes, and a resume after one", async () => {
    const { player, avplay } = await rig();
    await player.start();
    await settle();
    avplay.finishPrepare();
    avplay.tick(0);
    const newLoad = player.state;
    assert.equal(newLoad.phase, "playing");
    assert.equal(newLoad.mode, "waiting");
    assert.equal(newLoad.load, "new");
    player.pause(true);
    assert.equal(avplay.state, "PAUSED");
    const paused = player.state;
    assert.equal(paused.phase, "playing");
    assert.equal(paused.mode, "paused");
    player.pause(false);
    const resumed = player.state;
    assert.equal(resumed.phase, "playing");
    assert.equal(resumed.mode, "waiting");
    assert.equal(resumed.load, "new");
    avplay.tick(0);
    const stillWaiting = player.state;
    assert.equal(stillWaiting.phase, "playing");
    assert.equal(stillWaiting.mode, "waiting");
    avplay.tick(500);
    const playing = player.state;
    assert.equal(playing.phase, "playing");
    assert.equal(playing.mode, "playing");
    player.pause(true);
    player.pause(false);
    const resumedPicture = player.state;
    assert.equal(resumedPicture.phase, "playing");
    assert.equal(resumedPicture.mode, "waiting");
    assert.equal(resumedPicture.load, "resume");
    player.stop();
});

test("leaving during a selected live start releases a late grant without loading a playlist", async () => {
    const { player, fake, requests } = await rig();
    const held = fake.hold(start, true);
    player.start("ch-000");
    await settle();
    assert.equal(requests(start).length, 1);
    assert.equal(requests("/tv/capabilities").length, 0);
    player.stop();
    held.release();
    await settle();
    assert.equal(requests(delivery).length, 0);
    assert.equal(requests(read, "DELETE").length, 1);
});

const reports = { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"], live_stall_reports: true } };
const totals = (stall_count: number, stalled_ms: number, is_paused = false) => ({ is_paused, stall_count, stalled_ms });

test("live stall reports include an open stall once, keep failed beats and ignore waits shorter than 250 ms", async () => {
    const { fake, player, avplay, requests, play, clock } = await rig();
    fake.script("/tv/capabilities", reports);
    fake.script(beat, { status: 502 });
    await play();
    const av = avplay.listener!;
    av.onbufferingstart();
    await clock.advance(249);
    av.onbufferingcomplete();
    av.onbufferingstart();
    await clock.advance(250);
    av.onbufferingcomplete();
    await clock.advance(1501);
    av.onbufferingstart();
    await clock.advance(500);
    av.onbufferingstart();
    await clock.advance(500);
    assert.deepEqual(requests(beat).map(r => r.body), [totals(2, 1250)]);
    await clock.advance(3000);
    assert.deepEqual(requests(beat).at(-1)?.body, totals(2, 4250));
    await clock.advance(125);
    av.onbufferingcomplete();
    av.onbufferingcomplete();
    await clock.advance(2875);
    assert.deepEqual(requests(beat).map(r => r.body), [totals(2, 1250), totals(2, 4250), totals(2, 4375)]);
    assert.equal(requests("/tv/capabilities").length, 1);
    assert.equal(requests(start).length, 1);
    player.stop();
});

test("startup, a pause at the join position and resume buffering do not count as stalls", async () => {
    const { fake, player, avplay, requests, open, clock } = await rig();
    fake.script("/tv/capabilities", reports);
    await open();
    const av = avplay.listener!;
    av.onbufferingstart();
    await clock.advance(3000);
    avplay.finishPrepare();
    avplay.tick(12000);
    av.onbufferingstart();
    await clock.advance(3000);
    player.pause(true);
    av.onbufferingstart();
    await clock.advance(3000);
    player.pause(false);
    av.onbufferingstart();
    await clock.advance(3000);
    av.onbufferingcomplete();
    avplay.tick(12500);
    av.onbufferingstart();
    await clock.advance(700);
    player.pause(true);
    await clock.advance(3000);
    assert.deepEqual(requests(beat).map(r => r.body), [
        totals(0, 0), totals(0, 0), totals(0, 0, true), totals(0, 0, true),
        totals(0, 0), totals(0, 0), totals(1, 700, true), totals(1, 700, true),
    ]);
    player.stop();
});

test("a reconnect closes the stall at eight seconds on the same session and a new session starts at zero", async () => {
    const { fake, player, avplay, requests, play, clock } = await rig();
    fake.script("/tv/capabilities", reports);
    await play();
    fake.script(delivery, { status: 200, text: mediaBody }, { status: 200, text: mediaBody });
    const old = avplay.listener!;
    old.onbufferingstart();
    await clock.advance(8000);
    assert.equal(avplay.urls.length, 2);
    assert.equal(requests(read, "GET").length, 1);
    old.onbufferingcomplete();
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(500);
    await clock.advance(3000);
    assert.deepEqual(requests(beat).map(r => r.body), [totals(1, 3000), totals(1, 6000), totals(1, 8000)]);
    fake.script(beat, ended("upstream_lost"));
    const next = { ...ready, id: "session-8" };
    fake.script(start, { status: 201, body: next });
    const nextBeat = "/tv/sessions/session-8/heartbeat";
    fake.script(nextBeat, { status: 200, body: next });
    await clock.advance(3000);
    assert.equal(requests(start).length, 2);
    assert.deepEqual(requests(beat).at(-1)?.body, totals(1, 8000));
    avplay.finishPrepare();
    avplay.tick(0);
    avplay.tick(500);
    old.onbufferingstart();
    await clock.advance(3000);
    assert.deepEqual(requests(nextBeat).map(r => r.body), [totals(0, 0)]);
    player.stop();
});

test("one wait counts once through a reconnect of the same session until the picture moves", async () => {
    const { fake, player, avplay, requests, play, clock } = await rig();
    fake.script("/tv/capabilities", reports);
    await play();
    fake.script(delivery, ...Array.from({ length: 4 }, () => ({ status: 200, text: mediaBody })));
    avplay.listener!.onbufferingstart();
    await clock.advance(8000);
    assert.equal(avplay.urls.length, 2);
    avplay.finishPrepare();
    avplay.tick(0);
    await clock.advance(19000);
    assert.deepEqual(requests(beat).at(-1)?.body, totals(1, 26000), "a heartbeat carries the wait so far");
    await clock.advance(2000);
    assert.equal(avplay.urls.length, 3, "20 seconds without a picture reconnects again");
    avplay.finishPrepare();
    avplay.tick(0);
    await clock.advance(1000);
    avplay.tick(500);
    await clock.advance(3000);
    assert.deepEqual(requests(beat).at(-1)?.body, totals(1, 30000));
    assert.equal(requests(start).length, 1);
    player.stop();
});

test("the viewer's pause after a reconnect is not stalled time", async () => {
    const { fake, player, avplay, requests, play, clock } = await rig();
    fake.script("/tv/capabilities", reports);
    await play();
    fake.script(delivery, { status: 200, text: mediaBody }, { status: 200, text: mediaBody });
    avplay.listener!.onbufferingstart();
    await clock.advance(8000);
    avplay.finishPrepare();
    avplay.tick(0);
    await clock.advance(2000);
    player.pause(true);
    await clock.advance(9000);
    assert.deepEqual(requests(beat).at(-1)?.body, totals(1, 10000, true));
    player.stop();
});

test("a server without live stall reports receives only is_paused and no new request", async () => {
    const { fake, player, avplay, requests, play, clock } = await rig();
    const { live_stall_reports: _, ...older } = reports.body;
    fake.script("/tv/capabilities", { status: 200, body: older });
    await play();
    const before = fake.requests.length;
    avplay.listener!.onbufferingstart();
    await clock.advance(3000);
    assert.deepEqual(requests(beat).map(r => r.body), [{ is_paused: false }]);
    assert.equal(fake.requests.length, before + 1);
    assert.equal(requests("/tv/capabilities").length, 1);
    player.stop();
});

test("Try again is independent of automatic retries for every live refusal and end reason", () => {
    type Message = Parameters<typeof liveCard>[0];
    const check = (actual: Message, message: Message, canRetry: boolean, title: Message = message, detail?: Message) => {
        assert.equal(actual, message);
        assert.deepEqual(liveCard(actual, false), { title, ...(detail && { detail }), canRetry }, message);
        assert.equal(liveCard(actual, true).canRetry, false, message);
    };
    const limit = (code: string) => refusal({ type: "tv_stream_limit_reached", code }).message;
    for (const code of ["source", "account", "server", "conversion_limit"] as const) {
        const message = `tv.live.refused.limit.${code}` as const;
        check(limit(code), message, true, "tv.live.refused.limit.title", message);
    }
    check(limit("conversion_too_slow"), "player.subtitleSync.failureUnavailable", true, "tv.live.refused.error.title", "player.subtitleSync.failureUnavailable");
    check(limit("unknown"), "tv.live.refused.limit.title", true, "tv.live.refused.limit.title", "tv.live.refused.limit.unknown");
    check(limit("conversion_off"), "tv.live.refused.limit.conversion_off", false, "tv.live.refused.unsupported.title", "tv.live.refused.limit.conversion_off");

    const refused = (type: string) => refusal({ type }).message;
    for (const type of ["permission_denied", "capability_unsupported", "capability_disabled", "capability_not_configured",
        "installation_changed", "validation_failed", "profile_verification_required", "authentication_required"] as const) {
        check(refused(type), `error.${type}`, false);
    }
    for (const type of ["rate_limited", "conflict", "idempotency_conflict"] as const) {
        check(refused(type), `error.${type}`, true, "tv.live.refused.error.title", `error.${type}`);
    }
    check(refused("unknown"), "tv.live.refused.error.body", true, "tv.live.refused.error.title", "tv.live.refused.error.body");
    check(refused("tv_stream_stopped"), "tv.live.ended.stoppedByAdmin", true, "tv.live.ended.title", "tv.live.ended.stoppedByAdmin");
    check(refused("tv_source_refused"), "error.tv_source_refused", false, "tv.live.refused.unsupported.title", "error.tv_source_refused");
    for (const message of [refused("tv_unsupported_source"), endReason("unsupported_source").message]) {
        check(message, "error.tv_unsupported_source", false, "tv.live.refused.unsupported.title", "tv.live.refused.unsupported.body");
    }
    for (const message of [refused("dependency_unavailable"), endReason("ingest_ended").message, endReason("upstream_lost").message]) {
        check(message, "tv.live.refused.unavailable.title", true, "tv.live.refused.unavailable.title", "tv.live.refused.unavailable.gaveUp");
        assert.deepEqual(liveCard(message, true), { title: message, detail: "tv.live.refused.unavailable.body", canRetry: false });
    }
    for (const message of [refused("tv_session_ended"), endReason("unknown").message]) {
        check(message, "tv.live.ended.title", true, "tv.live.ended.title", "tv.live.ended.stopped");
    }
    for (const [reason, message, retry] of [
        ["stopped", "tv.live.ended.stopped", true], ["stopped_by_admin", "tv.live.ended.stoppedByAdmin", true],
        ["replaced", "tv.live.ended.replaced", true], ["access_changed", "tv.live.ended.access", false],
        ["profile_changed", "tv.live.ended.signedOut", false], ["signed_out", "tv.live.ended.signedOut", false],
    ] as const) check(endReason(reason).message, message, retry, "tv.live.ended.title", message);
    check(endReason("repeating_clip").message, "tv.live.ended.repeatingClip", true, "tv.live.refused.repeatingClip.title", "tv.live.ended.repeatingClip");
    check(endReason("outranked").message, "tv.live.refused.limit.source", true, "tv.live.refused.limit.title", "tv.live.refused.limit.source");
    for (const [reason, message] of [
        ["server_stopping", "player.notice.serverRestartingTitle"], ["expired", "tv.live.reconnecting"], ["source_changed", "tv.live.reconnecting"],
    ] as const) check(endReason(reason).message, message, true, "tv.live.refused.unreachable.title", "tv.live.refused.unreachable.gaveUp");

    check("tv.live.unplayable", "tv.live.unplayable", false);
    check("detail.trackUnsupported", "detail.trackUnsupported", false);
    check("tv.live.refused.unreachable.title", "tv.live.refused.unreachable.title", true, "tv.live.refused.unreachable.title", "tv.live.refused.unreachable.gaveUp");
    const http = (code: number) => failure(new ApiError({ kind: "http", status: code, retryAfterSeconds: undefined })).message;
    check(http(403), "error.permission_denied", false);
    for (const message of [http(404), refused("not_found")]) {
        check(message, "tv.player.channelGone.body", false, "tv.player.channelGone.title", "tv.player.channelGone.body");
    }
});

test("network recovery consumes one live retry and leaves no duplicate timer or load", async () => {
    const { fake, clock, player, open, requests, avplay } = await rig();
    fake.script(start, problem(503, "dependency_unavailable", "private"));
    await open();
    await clock.advance(100);
    assert.equal(requests(start).length, 1);
    player.recover();
    player.recover();
    await settle();
    assert.equal(requests(start).length, 2);
    assert.equal(avplay.pendingPrepares, 1);
    await clock.advance(4900);
    assert.equal(requests(start).length, 2);
    assert.equal(avplay.urls.length, 1);
    player.stop();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
});

test("a timed-out live ingest waits for DELETE before reopening", async () => {
    const { player, fake, requests, clock, open } = await rig();
    fake.script(start, { status: 201, body: starting });
    fake.script(read, ...Array(51).fill({ status: 200, body: starting }));
    await open();
    await clock.advance(50000);
    assert.equal(requests(read, "DELETE").length, 0);
    const lastPoll = fake.hold(read);
    await clock.advance(1000);
    const release = fake.hold(read);
    lastPoll.release();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
    await clock.advance(5000);
    assert.equal(requests(start).length, 1);
    release.release();
    await settle();
    assert.equal(requests(start).length, 2);
    player.stop();
});

test("a new live player waits for the outgoing late grant and its DELETE", async () => {
    const { player, core, fake, clock, requests, avplay } = await rig();
    const held = fake.hold(start);
    const release = fake.hold(read);
    player.start("ch-000");
    await settle();
    player.stop();
    const next = new LivePlayer(core.session, { avplay, clock, randomBytes: bytes => bytes.fill(99) }, () => {});
    next.start("ch-000", player.released());
    await settle();
    assert.equal(requests(start).length, 1);
    held.release();
    await settle();
    assert.equal(requests(read, "DELETE").length, 1);
    assert.equal(requests(start).length, 1);
    assert.equal(avplay.urls.length, 0);
    release.release();
    await settle();
    assert.equal(requests(start).length, 2);
    assert.equal(avplay.pendingPrepares, 1);
    assert.equal(avplay.urls.length, 1);
    next.stop();
    await next.released();
    assert.equal(requests(read, "DELETE").length, 2);
});
