// Issue 13, against the one playback controller. Numbers are the protocol's, not derived
// from the implementation: delays 1/2/4/8/15 s, 12 attempts, 135 s, a 30 s carried budget.

import assert from "node:assert/strict";
import { test } from "node:test";
import { playbackIncident } from "../../src/diagnosticsIncident.ts";
import { RECONNECT_STABLE_MS } from "../../src/player/playbackRecovery.ts";
import { PlaybackController, type PlaybackView, type PlayRequest } from "../../src/player/controller.ts";
import { fixture, problem, type RecordedRequest } from "./support/fakeSilo.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { connected, type Harness, signIn } from "./support/harness.ts";

const MOVIE: PlayRequest = { contentId: "movie-1", fileId: "42", title: "Movie", startSeconds: 12.5 };

interface Rig {
    readonly h: Harness;
    readonly server: FakePlayback;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly exits: string[];
    readonly views: PlaybackView[];
}

async function rig(): Promise<Rig> {
    const h = await connected();
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    const server = new FakePlayback(h.fake);
    const avplay = new FakeAVPlay();
    const exits: string[] = [];
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: (bytes) => bytes.fill(++serial),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: {
            onBack: () => exits.push("back"),
            onEnd: (reason) => exits.push(`end:${reason}`),
            onError: (error) => exits.push(`error:${error.kind}`),
        },
    });
    const views: PlaybackView[] = [];
    controller.subscribe((view) => views.push(view));
    return { h, server, avplay, controller, exits, views };
}

function playback(h: Harness): RecordedRequest[] {
    return h.fake.requests.filter((request) => request.path.startsWith("/playback"));
}

function bodies(h: Harness, suffix: string): Record<string, unknown>[] {
    return playback(h).filter((request) => request.path.endsWith(suffix)).map((request) => request.body ?? {});
}

function starts(h: Harness): number {
    return playback(h).filter((request) => request.method === "POST" && request.path === "/playback/start").length;
}

function stops(h: Harness): number {
    return playback(h).filter((request) => request.method === "DELETE").length;
}

function replans(h: Harness): Record<string, unknown>[] {
    return bodies(h, "/replan");
}

function last(views: readonly PlaybackView[]): PlaybackView {
    const view = views[views.length - 1];
    assert.ok(view !== undefined);
    return view;
}

async function play(r: Rig, request: PlayRequest = MOVIE): Promise<string> {
    r.controller.play(request);
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
    const id = [...r.server.sessions.keys()].pop();
    assert.ok(id !== undefined);
    return id;
}

async function resumePlan(r: Rig): Promise<void> {
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
}

test("hide during pending media authorization defers native open until show", async () => {
    const r = await rig();
    const read = r.h.core.session.mediaToken.bind(r.h.core.session);
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    r.h.core.session.mediaToken = async signal => {
        entered = true;
        await held;
        return read(signal);
    };
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    assert.equal(entered, true);
    r.controller.suspend();
    release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.pendingPrepares, 0, "authorization completion cannot prepare a hidden pipeline");
    await r.h.clock.advance(60000);
    r.controller.restore();
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(starts(r.h), 1);
    r.controller.destroy();
});

test("a hidden progress 404 retires warm state before replacement recovery", async () => {
    const r = await rig();
    const old = await play(r);
    const held = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.h.fake.script(`/playback/${old}/progress`, { status: 404 });
    r.avplay.tick(32000);
    await r.h.clock.advance(10000);
    r.controller.suspend();
    r.server.sessions.delete(old);
    held.release();
    await r.h.clock.advance(0);
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(c => c.startsWith("restoreAsync")).length, 0, "a retired predecessor cannot warm restore");
    await resumePlan(r);
    assert.equal(starts(r.h), 2);
    r.avplay.tick(33000);
    const view = last(r.views);
    assert.equal(view.phase === "playing" && view.positionSeconds, 33);
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(successor).receipt, undefined);
});

for (const replacement of [false, true]) test(`server cooldown delays recovery ${replacement ? "START" : "replan"} without spending more attempts`, async () => {
    const r = await rig();
    const id = await play(r);
    if (replacement) r.server.sessions.delete(id);
    const path = replacement ? "/playback/start" : `/playback/${id}/replan`;
    r.h.fake.script(path, { status: 429, headers: { "Retry-After": "300" } });
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    const sent = (): typeof r.h.fake.requests => r.h.fake.requests.filter(q => q.path === path);
    const before = sent().length;
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    await r.h.clock.advance(299999);
    assert.equal(sent().length, before, "the server's five-minute cooldown overrides local backoff");
    assert.equal(last(r.views).phase, "loading");
    await r.h.clock.advance(1);
    assert.equal(sent().length, before + 1);
    const requests = sent();
    assert.deepEqual(requests[requests.length - 1]?.body, requests[requests.length - 2]?.body);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

for (const restoring of [false, true]) test(`foreground return preserves recovery exhaustion ${restoring ? "during validation" : "while hidden"} until explicit Retry`, async () => {
    const r = await rig();
    const id = await play(r);
    const path = `/playback/${id}/replan`;
    r.h.fake.script(path, ...Array.from({ length: 12 }, () => ({ status: 503 })));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    const delays = [1000, 2000, 4000, 8000, ...Array<number>(8).fill(15000)];
    for (const delay of delays.slice(0, -1)) await r.h.clock.advance(delay);
    const held = r.h.fake.hold(path, true);
    await r.h.clock.advance(15000);
    assert.equal(replans(r.h).length, 12);
    r.controller.suspend();
    const validation = restoring ? r.h.fake.hold("/playback/capabilities", true) : undefined;
    if (restoring) {
        r.controller.restore();
        await r.h.clock.advance(0);
    }
    held.release();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "error");
    validation?.release();
    r.controller.restore();
    await r.h.clock.advance(60000);
    const view = last(r.views);
    assert.equal(view.phase, "error", "show must retain the exhausted error");
    assert.equal(view.phase === "error" && view.retryable, true);
    assert.equal(replans(r.h).length, 12, "show cannot reset the exhausted budget");
    r.controller.retryCompletion();
    await resumePlan(r);
    assert.equal(replans(r.h).length, 13);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a pending replan 404 keeps its operation when progress also reports a missing session", async () => {
    const r = await rig();
    const old = await play(r);
    const progress = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.h.fake.script(`/playback/${old}/progress`, { status: 404 });
    r.avplay.tick(32000);
    await r.h.clock.advance(10000);
    r.server.sessions.delete(old);
    const replan = r.h.fake.hold(`/playback/${old}/replan`, true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    progress.release();
    await r.h.clock.advance(0);
    replan.release();
    await r.h.clock.advance(0);
    assert.equal(starts(r.h), 2, "the replan 404 must start one replacement");
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(successor).receipt, undefined);
});

test("manual retry retains the last server cooldown after automatic exhaustion", async () => {
    const r = await rig();
    const id = await play(r);
    r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 20 }, () => ({ status: 429, headers: { "Retry-After": "300" } })));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    for (let i = 1; i < 12; i++) await r.h.clock.advance(300000);
    assert.equal(replans(r.h).length, 12);
    assert.equal(last(r.views).phase, "error");
    r.controller.retryCompletion();
    await r.h.clock.advance(299999);
    assert.equal(replans(r.h).length, 12, "manual Retry cannot bypass the final server cooldown");
    await r.h.clock.advance(1);
    assert.equal(replans(r.h).length, 13);
    r.controller.destroy();
});

for (const change of ["audio", "quality"] as const) test(`a hidden ${change} replacement opens a fresh pipeline on show`, async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: [{ label: "original", preserves_source: true }, { label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const id = await play(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    if (change === "audio") r.controller.selectAudio("file:42:audio:1");
    else r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    r.controller.suspend();
    held.release();
    await r.h.clock.advance(0);
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(c => c.startsWith("restoreAsync")).length, 0, "closed pipelines must not warm restore");
    await resumePlan(r);
    r.avplay.tick(123000);
    const view = last(r.views);
    assert.equal(view.phase === "playing" && view.positionSeconds, 123, "fresh listener receives time updates");
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, []);
    assert.equal(r.views.at(-1)?.phase, "completion");
});

test("retired restore cannot mark a preparing user replacement started", async () => {
    const r = await rig();
    const id = await play(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(c => c.startsWith("restoreAsync")).length, 1);
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "IDLE", "the replacement opens");
    assert.equal(last(r.views).phase, "loading", "retired native callback cannot mark new preparation playing");
    await r.h.clock.advance(15000);
    assert.equal(replans(r.h).length, 2, "replacement startup watchdog remains armed");
    r.controller.destroy();
});

for (const foreground of [false, true]) test(`transient login refresh during ${foreground ? "foreground" : "reconnect"} keeps recovery retryable`, async () => {
    const r = await rig();
    await play(r);
    if (foreground) {
        r.controller.suspend();
        await r.h.clock.advance(3600000);
    }
    r.h.fake.expireAccessTokens();
    r.h.fake.script("/auth/refresh", { status: 503 });
    if (foreground) r.controller.restore();
    else r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(foreground ? 0 : 1000);
    assert.equal(last(r.views).phase, "loading", "refresh outage must retain the automatic retry cycle");
    await r.h.clock.advance(foreground ? 1000 : 2000);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(starts(r.h), 1);
    assert.deepEqual(r.exits, []);
    r.controller.destroy();
});

test("an unanswered recovery replan reuses its request identity and body", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 1, availableQualities: [{ label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const id = await play(r, { ...MOVIE, audioTrackId: "file:42:audio:1" });
    r.controller.selectQuality("1080p-medium");
    await resumePlan(r);
    r.avplay.tick(43000);
    r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await r.h.clock.advance(2000);
    const requests = replans(r.h);
    assert.equal(requests.length, 3);
    const [quality, reconnect, retry] = requests;
    assert.equal(quality?.operation, "quality_change");
    assert.equal(reconnect?.operation, "track_change");
    assert.notEqual(reconnect?.replan_request_id, quality?.replan_request_id);
    assert.equal(reconnect?.position_seconds, 43);
    assert.equal(reconnect?.quality_preference, "1080p-medium");
    assert.equal(reconnect?.bandwidth_cap_kbps, 6000);
    assert.deepEqual(reconnect?.selected_tracks, { audio: { id: "file:42:audio:1", index: 1 }, subtitle: { id: "file:42:subtitle:1", index: 1 } });
    assert.deepEqual(retry, reconnect, "lost answers replay the same logical recovery request");
    assert.equal(starts(r.h), 1);
    assert.equal(stops(r.h), 0);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

for (const change of ["audio", "quality"] as const) test(`late user ${change} response cannot reopen the retired session`, async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: [{ label: "original", preserves_source: true }, { label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const old = await play(r);
    const held = r.h.fake.hold(`/playback/${old}/replan`, true);
    if (change === "audio") r.controller.selectAudio("file:42:audio:1");
    else r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    r.server.sessions.delete(old);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await resumePlan(r);
    assert.equal(starts(r.h), 2);
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    const urls = r.avplay.urls.length;
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, urls, "late user change cannot open its predecessor");
    assert.equal(r.avplay.state, "PLAYING");
    assert.deepEqual(r.exits, []);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(successor).receipt, undefined);
});

test("show before the initial capability answer waits for initialization", async () => {
    const r = await rig();
    const held = r.h.fake.hold("/playback/capabilities", true);
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.notEqual(last(r.views).phase, "error", "an unset installation is not a changed installation");
    assert.equal(r.h.fake.requests.filter(q => q.path === "/playback/capabilities").length, 1);
    held.release();
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(starts(r.h), 1);
    r.controller.destroy();
});

for (const failed of [false, true]) test(`hide during local seek suspends after ${failed ? "failure" : "success"}`, async () => {
    const r = await rig();
    await play(r);
    r.controller.seekToSeconds(90);
    r.controller.suspend();
    r.avplay.finishSeek(failed ? "UnknownError" : undefined);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(c => c === "suspend").length, 1, "seek settlement must suspend the hidden pipeline");
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(c => c.startsWith("restoreAsync")).length, 1);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.positionMs, failed ? 12500 : 90000);
    r.controller.destroy();
});

for (const site of ["same", "other"] as const) test(`warm restore of a ${site}-origin media URL with a fragment keeps ${site === "same" ? "one token in its query" : "the account token off it"}`, async () => {
    const r = await rig();
    const signed = "st=fix%2Bture%20a";
    const origin = site === "same" ? "" : "https://node.example.test";
    r.server.next.push({ url: (sessionId) => `${origin}/api/v2/stream/${sessionId}/video.mkv?${signed}#chapter` });
    const id = await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    const restores = r.avplay.calls.filter(call => call.startsWith("restoreAsync"));
    assert.equal(restores.length, 1);
    const token = r.h.fake.requests.find(request => request.path === "/playback/start")?.headers.authorization?.replace(/^Bearer /, "") ?? "";
    assert.notEqual(token, "");
    const restored = new URL(r.avplay.urls.at(-1) ?? "");
    assert.equal(restored.pathname, `/api/v2/stream/${id}/video.mkv`);
    // `search` is what the HTTP request sends; the fragment stays local to AVPlay.
    assert.equal(restored.search, site === "same" ? `?${signed}&token=${encodeURIComponent(token)}` : `?${signed}`);
    assert.deepEqual(restored.searchParams.getAll("token"), site === "same" ? [token] : []);
    assert.equal(restored.hash, "#chapter");
    r.controller.destroy();
});

test("missing progress during a local seek leaves successor controls usable", async () => {
    const r = await rig();
    const old = await play(r);
    const held = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.h.fake.script(`/playback/${old}/progress`, { status: 404 });
    await r.h.clock.advance(10000);
    r.controller.seekToSeconds(90);
    r.server.sessions.delete(old);
    held.release();
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    for (let i = 0; i < 10 && r.avplay.pendingPrepares === 0; i++) await r.h.clock.advance(0);
    assert.ok(r.avplay.pendingPrepares > 0, "replacement preparation is dispatched after seek settles");
    await resumePlan(r);
    r.controller.seekToSeconds(60);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 60000", "replacement must accept a new seek");
    r.avplay.finishSeek();
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).length, 1, "replacement must accept audio selection");
    const [initial, replacement] = bodies(r.h, "/start");
    assert.ok(typeof replacement?.playback_attempt_id === "string");
    assert.notEqual(replacement.playback_attempt_id, initial?.playback_attempt_id);
    assert.equal(replans(r.h)[0]?.playback_attempt_id, replacement.playback_attempt_id);
    await resumePlan(r);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["back"]);
});

test("hide and show keep one held recovery request until its answer is adopted", async () => {
    const r = await rig();
    const id = await play(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).length, 1, "show must not overlap the held request");
    held.release();
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(starts(r.h), 1);
    assert.equal(stops(r.h), 0);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(id).receipt, undefined);
});

for (const [status, stale] of [[404, false], [410, false], [410, true]] as const) test(`late progress ${status} from a ${stale ? "stale" : "missing"} predecessor cannot replace or end its successor`, async () => {
    const r = await rig();
    const old = await play(r);
    const held = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.h.fake.script(`/playback/${old}/progress`, { status });
    r.avplay.tick(32000);
    await r.h.clock.advance(10000);
    if (stale) r.h.fake.script(`/playback/${old}/replan`, problem(409, "stale_playback_plan", "Stale plan"));
    else r.server.sessions.delete(old);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await resumePlan(r);
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    assert.equal(starts(r.h), 2);
    held.release();
    await r.h.clock.advance(0);
    assert.equal(starts(r.h), 2, "old progress must not restart the successor");
    assert.equal(stops(r.h), 0, "the predecessor STOP must respect its own refused progress");
    assert.equal(r.avplay.state, "PLAYING");
    assert.deepEqual(r.exits, []);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(successor).receipt, undefined);
});

for (const lost of [false, true]) test(`a remote stop waits for a replacement stream that is still starting (${lost ? "answer lost" : "answered"})`, async () => {
    const r = await rig();
    const old = await play(r);
    r.h.fake.script(`/playback/${old}/replan`, problem(409, "stale_playback_plan", "Stale plan"));
    const held = r.h.fake.hold("/playback/start");
    if (lost) r.h.fake.script("/playback/start", { status: 502 });
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(starts(r.h), 2);
    let accepted: boolean | undefined;
    void r.controller.remoteStop().then(outcome => { accepted = outcome.accepted; });
    await r.h.clock.advance(0);
    assert.equal(accepted, undefined, "the replacement may still hold a stream");
    held.release();
    await r.h.clock.advance(0);
    assert.equal(accepted, !lost);
    if (!lost) for (const session of r.server.sessions.values()) assert.notEqual(session.receipt, undefined);
});

for (const paused of [false, true]) test(`retiring a stale predecessor waits for its own progress while the replacement is ${paused ? "paused" : "playing"}`, async () => {
    const r = await rig();
    const old = await play(r);
    const held = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.avplay.tick(32000);
    await r.h.clock.advance(10000);
    r.h.fake.script(`/playback/${old}/replan`, problem(409, "stale_playback_plan", "Stale plan"));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await resumePlan(r);
    assert.equal(starts(r.h), 2);
    assert.equal(stops(r.h), 0, "old STOP must wait for the held progress");
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    r.avplay.tick(49000);
    if (paused) r.controller.setPaused(true);
    const pending = r.h.fake.hold(`/playback/${successor}/progress`);
    await r.h.clock.advance(10000);
    assert.equal(bodies(r.h, `/${successor}/progress`)[0]?.sequence, 1);
    held.release();
    await r.h.clock.advance(0);
    const oldProgress = playback(r.h).find(q => q.path === `/playback/${old}/progress`);
    const oldStop = playback(r.h).find(q => q.method === "DELETE" && q.path === `/playback/${old}`);
    assert.equal(oldProgress?.body?.sequence, 1);
    assert.equal(oldStop?.body?.sequence, 2);
    assert.equal(oldStop?.body?.position, 32);
    assert.equal(oldStop?.body?.is_paused, false);
    assert.notEqual(r.server.session(old).receipt, undefined);
    assert.equal(r.server.session(successor).receipt, undefined);
    assert.equal(r.avplay.state, paused ? "PAUSED" : "PLAYING");
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1, "old progress cannot clear the replacement's pending sample");
    pending.release();
    await r.h.clock.advance(0);
    const [stop] = bodies(r.h, `/playback/${successor}`);
    assert.equal(stop?.sequence, 2);
    assert.equal(stop?.position, 49);
    assert.equal(stop?.is_paused, paused);
    assert.notEqual(stop?.stop_id, oldStop?.body?.stop_id);
    assert.notEqual(r.server.session(successor).receipt, undefined);
});

test("a predecessor STOP retry waits for its own cooldown without delaying the replacement STOP", async () => {
    const r = await rig();
    const old = await play(r);
    r.h.fake.script(`/playback/${old}/replan`, problem(409, "stale_playback_plan", "Stale plan"));
    r.h.fake.script(`/playback/${old}`, { status: 503, headers: { "Retry-After": "30" } });
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await resumePlan(r);
    const successor = [...r.server.sessions.keys()].pop();
    assert.ok(successor !== undefined && successor !== old);
    assert.equal(r.controller.incidentTrace()?.resends, 0, "the predecessor retry does not belong to the replacement");
    r.avplay.tick(51000);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.notEqual(r.server.session(successor).receipt, undefined);
    await r.h.clock.advance(29999);
    assert.equal(stops(r.h), 2);
    await r.h.clock.advance(1);
    const retries = bodies(r.h, `/playback/${old}`);
    assert.equal(retries.length, 2);
    assert.deepEqual(retries[1], retries[0]);
    assert.equal(r.server.session(old).receipt?.stop_id, retries[0]?.stop_id);
    assert.notEqual(retries[0]?.stop_id, r.server.session(successor).receipt?.stop_id);
});

/** Progress reports a missing session after reconnect has opened a stream. That stream plays before the replacement START answers. */
async function staleReplacement() {
    const r = await rig();
    const old = await play(r);
    const progress = r.h.fake.hold(`/playback/${old}/progress`, true);
    r.h.fake.script(`/playback/${old}/progress`, { status: 404 });
    r.avplay.tick(32000);
    await r.h.clock.advance(10000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(r.avplay.pendingPrepares, 1);
    r.server.sessions.delete(old);
    const held = r.h.fake.hold("/playback/start", true);
    progress.release();
    await r.h.clock.advance(0);
    assert.equal(starts(r.h), 2);
    const [replacement] = r.server.sessions.keys();
    assert.ok(replacement !== undefined && replacement !== old);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 2, "the late START cannot replace the playing stream");
    assert.equal(stops(r.h), 0, "a retry can still adopt the same session");
    return { r, old, replacement };
}

for (const exit of ["Back", "completion"] as const) test(`${exit} stops a stale replacement START even when the old stream resumed`, async () => {
    const { r, replacement } = await staleReplacement();
    if (exit === "Back") r.controller.back();
    else r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1);
    assert.equal(bodies(r.h, `/playback/${replacement}`)[0]?.sequence, 1);
    assert.notEqual(r.server.session(replacement).receipt, undefined);
});

test("the server ending the resumed stream stops only the stale replacement START", async () => {
    const { r, old, replacement } = await staleReplacement();
    r.h.fake.script(`/playback/${old}/progress`, problem(410, "playback_session_ended", "Ended"));
    await r.h.clock.advance(10000);
    assert.deepEqual(r.exits, []);
    assert.equal(r.views.at(-1)?.phase, "error");
    r.controller.back();
    assert.deepEqual(r.exits, ["end:ended_by_server"]);
    assert.equal(stops(r.h), 1);
    assert.notEqual(r.server.session(replacement).receipt, undefined);
});

test("a retry adopts the stale replacement START and stops it only on Back", async () => {
    const { r, replacement } = await staleReplacement();
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(4000);
    assert.equal(starts(r.h), 3);
    const [, start, retry] = bodies(r.h, "/start");
    assert.deepEqual(retry, start);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    await r.h.clock.advance(10000);
    assert.equal(bodies(r.h, `/playback/${replacement}/progress`)[0]?.sequence, 1);
    assert.equal(stops(r.h), 0);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1);
    assert.equal(bodies(r.h, `/playback/${replacement}`)[0]?.sequence, 2);
});

test("Back during a replay of the stale replacement START sends one STOP even if its receipt is pending", async () => {
    const { r, replacement } = await staleReplacement();
    const replay = r.h.fake.hold("/playback/start", true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(4000);
    assert.equal(starts(r.h), 3);
    const receipt = r.h.fake.hold(`/playback/${replacement}`);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1);
    replay.release();
    await r.h.clock.advance(0);
    receipt.release();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1);
    assert.notEqual(r.server.session(replacement).receipt, undefined);
});

test("authority loss discards the stale replacement START without an old-profile STOP", async () => {
    const { r } = await staleReplacement();
    r.h.core.profiles.clear();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["end:authority_changed"]);
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

test("a rejected replay of a stale replacement START does not STOP under a changed installation", async () => {
    const { r } = await staleReplacement();
    r.h.fake.script("/playback/start", problem(409, "installation_changed", "Changed"));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(4000);
    assert.equal(starts(r.h), 3);
    const view = last(r.views);
    assert.equal(view.phase === "error" && view.error.kind, "installation_changed");
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

for (const exit of ["back", "destroy"] as const) test(`a replacement START answered after ${exit} stops its own session`, async () => {
    const r = await rig();
    const old = await play(r);
    r.avplay.tick(32000);
    r.server.sessions.delete(old);
    const held = r.h.fake.hold("/playback/start", true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(starts(r.h), 2, "replacement START is in flight");
    r.controller[exit]();
    await r.h.clock.advance(0);
    held.release();
    await r.h.clock.advance(0);
    const replacement = [...r.server.sessions.keys()].pop();
    assert.ok(replacement !== undefined && replacement !== old);
    assert.notEqual(r.server.session(replacement).receipt, undefined, "late replacement is stopped");
    const cleanup = playback(r.h).filter(request => request.method === "DELETE" && request.path === `/playback/${replacement}`);
    assert.equal(cleanup.length, 1);
    assert.equal(cleanup[0]?.body?.sequence, 1, "replacement starts its own sequence");
    assert.equal(cleanup[0]?.body?.position, 32);
    assert.equal(starts(r.h), 2);
    r.controller.destroy();
});

test("authority loss during a replacement START prevents a late open or old-profile STOP", async () => {
    const r = await rig();
    const old = await play(r);
    r.server.sessions.delete(old);
    const held = r.h.fake.hold("/playback/start", true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(starts(r.h), 2);
    r.h.core.profiles.clear();
    held.release();
    await r.h.clock.advance(60000);
    assert.deepEqual(r.exits, ["end:authority_changed"]);
    assert.equal(r.avplay.urls.length, 1);
    assert.equal(stops(r.h), 0);
    assert.equal(bodies(r.h, "/progress").length, 0);
    assert.equal(starts(r.h), 2);
    r.controller.destroy();
});

test("an unreachable reopened transport rejoins the same reconnect budget", async () => {
    const r = await rig();
    const id = await play(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 20 }, () => ({ status: 503 })));
    r.avplay.finishPrepare("InvalidAccessError");
    await r.h.clock.advance(3000);
    const view = last(r.views);
    assert.equal(view.phase, "loading");
    assert.equal(view.phase === "loading" && view.detail, "reconnecting");
    assert.equal(stops(r.h), 0);
    assert.ok(replans(r.h).some(body => body.operation === "failure_recovery"), "an unplayed replacement first follows route recovery");
    await r.h.clock.advance(2000);
    const latest = replans(r.h);
    assert.equal(latest[latest.length - 1]?.operation, "track_change", "an unanswered route recovery rejoins no-op reconnect");
    r.controller.destroy();
});

test("a prepared replacement that loses its session starts one replacement", async () => {
    const r = await rig();
    const id = await play(r);
    r.avplay.tick(32000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1, "the reconnect replan is adopted");
    r.server.sessions.delete(id);
    r.avplay.finishPrepare("InvalidAccessError");
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).filter((body) => body.operation === "failure_recovery").length, 1);
    assert.equal(starts(r.h), 2, "a settled 404 must start the replacement");
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("the stable reconnect window starts when the replacement plays", async () => {
    const r = await rig();
    const id = await play(r);
    // The replan answer is held, not the prepare, so the wait outlasts the window without meeting the startup bound.
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await r.h.clock.advance(RECONNECT_STABLE_MS - 1000);
    held.release();
    await resumePlan(r);
    await r.h.clock.advance(1000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1999);
    assert.equal(replans(r.h).length, 1, "one second of stable playback keeps the previous attempt budget");
    await r.h.clock.advance(1);
    assert.equal(replans(r.h).length, 2);
    r.controller.destroy();
});

test("a reconnect whose replacement never prepares stays a reconnect until the replan budget ends it", async () => {
    const r = await rig();
    await play(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    // Each hung prepare costs the startup bound (15 s) plus the next resend delay; the reconnect budget is not what ends it.
    for (let second = 0; second < 55; second++) {
        await r.h.clock.advance(1000);
        const view = last(r.views);
        assert.equal(view.phase, "loading");
        assert.equal(view.phase === "loading" && view.detail, "reconnecting");
    }
    await r.h.clock.advance(5000);
    assert.equal(replans(r.h).length, 4, "the reconnect replan and three failure replans");
    const end = last(r.views);
    assert.equal(end.phase === "error" && end.error.kind, "playback_failed");
    assert.equal(stops(r.h), 1);
    r.controller.destroy();
});

test("a hidden pending prepare retains its startup deadline", async () => {
    const r = await rig();
    await play(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    r.controller.suspend();
    await r.h.clock.advance(7000);
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).length, 1, "show does not duplicate the pending preparation");
    await r.h.clock.advance(7999);
    assert.equal(replans(r.h).length, 1);
    await r.h.clock.advance(1);
    assert.equal(replans(r.h).length, 2, "the original 15-second startup deadline still fires");
    assert.equal(replans(r.h)[1]?.operation, "failure_recovery");
    r.controller.destroy();
});

for (const change of ["audio", "quality"] as const) test(`an unanswered ${change} change cannot cut a reconnect budget short`, async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: [{ label: "original", preserves_source: true }, { label: "1080p-medium", display_name: "1080p Medium", height: 1080, bitrate_kbps: 6000, preserves_source: false }] });
    const id = await play(r);
    r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 30 }, () => ({ status: 503 })));
    if (change === "audio") r.controller.selectAudio("file:42:audio:1");
    else r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).length, 1, "user change was dispatched");
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(10000);
    const view = last(r.views);
    assert.equal(view.phase, "loading");
    assert.equal(view.phase === "loading" && view.detail, "reconnecting");
    assert.equal(stops(r.h), 0);
    assert.equal(starts(r.h), 1);
    assert.ok(replans(r.h).length > 3, "the reconnect loop outlives the user change's three sends");
    r.controller.destroy();
});

test("a pending preparation cannot play before foreground authority is revalidated", async () => {
    const r = await rig();
    await play(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    r.controller.suspend();
    const gate = r.h.fake.hold("/playback/capabilities", true);
    r.controller.restore();
    await r.h.clock.advance(0);
    await resumePlan(r);
    assert.equal(r.avplay.calls.filter(call => call === "play").length, 1, "the held foreground gate prevents playback");
    gate.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call === "play").length, 2);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

// The start's own reads (markers, versions) may answer after the app is hidden and shown again.
for (const stage of ["foreground validation", "AVPlay restore"] as const) test(`a late start read cannot hide Restoring during ${stage}`, async () => {
    const r = await rig();
    const markers = r.h.fake.hold("/markers/files/42", true);
    const versions = r.h.fake.hold("/catalog/items/movie-1/versions", true);
    await play(r);
    r.controller.suspend();
    const gate = stage === "foreground validation" ? r.h.fake.hold("/playback/capabilities", true) : undefined;
    r.controller.restore();
    await r.h.clock.advance(0);
    if (gate === undefined) {
        assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1, "restore is waiting on AVPlay");
    }
    markers.release();
    versions.release();
    await r.h.clock.advance(0);
    assert.deepEqual([last(r.views).phase, last(r.views).phase === "loading" ? (last(r.views) as { detail?: string }).detail : undefined], ["loading", "restoring"]);
    gate?.release();
    await r.h.clock.advance(0);
    if (gate !== undefined) assert.equal(last(r.views).phase, "loading", "AVPlay restore still pending");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

for (const answered of [true, false]) test(`a reconnect during a pending restore opens its replacement ${answered ? "once the restore answers" : "after 15 s without an answer"}`, async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1, "restore is waiting on AVPlay");
    const opens = r.avplay.urls.length;
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    if (answered) r.avplay.finishRestore();
    else {
        await r.h.clock.advance(13999);
        assert.equal(r.avplay.urls.length, opens);
        await r.h.clock.advance(1);
    }
    await resumePlan(r);
    assert.equal(r.avplay.urls.length, opens + 1);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing", "the replacement transport is not held behind the Restoring overlay");
    r.avplay.tick(13000);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("Back during a pending restore closes AVPlay only once the restore answers", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.back();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, ["back"], "leaving the player does not wait");
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1), "close", "the restored stream neither plays on nor is left open");
    assert.equal(r.avplay.state, "NONE");
    r.controller.destroy();
});

test("a restore AVPlay never answers reconnects after 15 s", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(14999);
    assert.equal(replans(r.h).length, 0);
    await r.h.clock.advance(1);
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 1);
    await resumePlan(r);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("an obsolete restore answering does not lift the Restoring overlay of the newer restore", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1, "the newer restore waits for the first to answer");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 2);
    r.avplay.tick(13000);
    await r.h.clock.advance(0);
    assert.deepEqual([last(r.views).phase, (last(r.views) as { detail?: string }).detail], ["loading", "restoring"], "the newer restore is still pending");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("an obsolete restore cannot resume through a newer held authority check", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1);
    r.controller.suspend();
    const gate = r.h.fake.hold("/playback/capabilities", true);
    r.controller.restore();
    await r.h.clock.advance(0);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call === "suspend").length, 2, "the obsolete auto-resume is suspended while the new gate is held");
    gate.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 2);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a changed installation on restore leaves the old session untouched", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.h.fake.script("/playback/capabilities", problem(409, "installation_changed", "Changed"));
    r.controller.restore();
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "installation_changed" });
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 0);
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

test("returning during an outage resumes the bounded reconnect timer", async () => {
    const r = await rig();
    const id = await play(r);
    r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 20 }, () => ({ status: 503 })));
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    r.controller.suspend();
    r.h.fake.script("/playback/capabilities", ...Array.from({ length: 5 }, () => ({ status: 503 })));
    r.controller.restore();
    await r.h.clock.advance(320000);
    assert.equal(replans(r.h).length, 12);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.equal(view.phase === "error" && view.retryable, true);
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

test("play during foreground restoration waits for the suspended pipeline", async () => {
    const r = await rig();
    await play(r);
    r.controller.setPaused(true);
    r.controller.suspend();
    const plays = r.avplay.calls.filter((call) => call === "play").length;
    const gate = r.h.fake.hold("/playback/capabilities", true);
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(last(r.views).phase, "loading");
    r.controller.setPaused(false);
    assert.equal(r.avplay.calls.filter((call) => call === "play").length, plays, "play must not resume the suspended pipeline");
    assert.equal(last(r.views).phase, "loading", "transport controls stay hidden until restoration finishes");
    assert.equal(r.avplay.calls.filter((call) => call.startsWith("restoreAsync")).length, 0);
    gate.release();
    await r.h.clock.advance(0);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("a second hide fences a pending foreground capability check", async () => {
    const r = await rig();
    await play(r);
    r.avplay.tick(32000);
    r.controller.suspend();
    const gate = r.h.fake.hold("/playback/capabilities", true);
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.suspend();
    const progress = bodies(r.h, "/progress").length;
    gate.release();
    await r.h.clock.advance(60000);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 0);
    assert.equal(r.avplay.calls.filter(call => call === "suspend").length, 2);
    assert.equal(bodies(r.h, "/progress").length, progress);
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a hidden app re-suspends an obsolete native restore callback", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1);
    r.controller.suspend();
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    const progress = bodies(r.h, "/progress").length;
    r.avplay.finishRestore();
    await r.h.clock.advance(60000);
    assert.equal(r.avplay.calls.filter(call => call === "suspend").length, 2);
    assert.equal(bodies(r.h, "/progress").length, progress);
    r.controller.destroy();
});

for (const [name, act, state, call] of [
    ["a pause", (r: Rig) => r.controller.setPaused(true), "PAUSED", "pause"],
    ["a seek", (r: Rig) => r.controller.seekToSeconds(60), "PLAYING", "seekTo 60000"],
    ["two skips", (r: Rig) => { r.controller.seekBy(10); r.controller.seekBy(10); }, "PLAYING", "seekTo 32500"],
] as const) test(`${name} during a pending restore runs once the restore answers`, async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    act(r);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true, "AVPlay takes no call until the restore answers");
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.at(-1), call);
    if (call.startsWith("seekTo")) { r.avplay.finishSeek(); await r.h.clock.advance(0); }
    assert.equal(r.avplay.state, state);
    assert.equal(last(r.views).phase, state === "PAUSED" ? "paused" : "playing");
    r.controller.destroy();
});

for (const answered of [true, false]) test(`a stream AVPlay will not suspend after a hidden restore ${answered ? "answers" : "times out"} is closed, and returning reconnects at its position`, async () => {
    const r = await rig();
    await play(r);
    r.avplay.tick(32000);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.avplay.suspend = () => { throw new Error("refused"); };
    if (answered) r.avplay.finishRestore();
    else await r.h.clock.advance(15000);
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "NONE", "nothing may play on behind another app");
    assert.equal(replans(r.h).length, 0, "nothing is asked for while hidden");
    r.controller.restore();
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h)[0]?.position_seconds, 32);
    await resumePlan(r);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("a pause during a pending restore holds when an audio change is out too", async () => {
    const r = await rig();
    const id = await play(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.setPaused(true);
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.state, "PAUSED");
    held.release();
    await r.h.clock.advance(0);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PAUSED", "the changed stream starts paused");
    r.controller.destroy();
});

test("a second restore still waiting for the first sends nothing once the viewer leaves", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.back();
    r.avplay.finishRestore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 1);
    assert.equal(r.avplay.state, "NONE");
    r.controller.destroy();
});

test("a restore that never answers while Auger is hidden again is suspended after 15 s, and returning resumes", async () => {
    const r = await rig();
    await play(r);
    r.controller.suspend();
    r.controller.restore();
    await r.h.clock.advance(0);
    r.controller.suspend();
    await r.h.clock.advance(14999);
    assert.equal(r.avplay.calls.at(-1)?.startsWith("restoreAsync"), true);
    await r.h.clock.advance(1);
    assert.equal(r.avplay.calls.at(-1), "suspend", "nothing may play on behind another app");
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("restoreAsync")).length, 2);
    r.controller.destroy();
});

test("a lost connection replans with a no-op track change and does not blacklist the route", async () => {
    const r = await rig();
    const id = await play(r);
    r.avplay.tick(32000);
    r.controller.setPaused(true);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(999);
    assert.equal(replans(r.h).length, 0, "the first wait is one second");
    assert.equal(stops(r.h), 0);
    await r.h.clock.advance(1);
    const replan = replans(r.h)[0];
    assert.ok(replan !== undefined);
    assert.equal(replans(r.h).length, 1, "a second loss joins the cycle");
    assert.equal(replan.operation, "track_change");
    assert.equal("failure" in replan, false);
    assert.deepEqual(replan.attempted_plan_keys, []);
    assert.equal(replan.position_seconds, 32);
    assert.deepEqual(replan.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 } });
    assert.equal(replan.playback_attempt_id, bodies(r.h, "/start")[0]?.playback_attempt_id);
    assert.equal(starts(r.h), 1);
    const loading = last(r.views);
    assert.equal(loading.phase, "loading");
    assert.equal(loading.phase === "loading" ? loading.detail : undefined, "reconnecting");
    r.server.next.push({ timeline: { source_start_seconds: 32, player_start_seconds: 32, timeline_offset_seconds: 0 } });
    await resumePlan(r);
    assert.equal(r.avplay.state, "PAUSED", "playing intent was paused");
    assert.equal(stops(r.h), 0);
    assert.equal(r.server.session(id).receipt, undefined);
    r.controller.destroy();
});

test("an offset timeline reconnects at source time, and a carried budget waits two seconds", async () => {
    const r = await rig();
    r.server.next.push({
        timeline: {
            source_start_seconds: 600,
            stream_origin_seconds: 594,
            player_start_seconds: 6,
            timeline_offset_seconds: 594,
            can_seek_anywhere: false,
        },
    });
    await play(r, { ...MOVIE, startSeconds: 600 });
    r.avplay.tick(16000);
    r.server.next.push({
        timeline: { source_start_seconds: 610, player_start_seconds: 16, timeline_offset_seconds: 594, can_seek_anywhere: false },
    });
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h)[0]?.position_seconds, 610);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1999);
    assert.equal(replans(r.h).length, 1, "within 30s the next wait is the carried two seconds");
    await r.h.clock.advance(1);
    assert.equal(replans(r.h).length, 2);
    assert.equal(replans(r.h)[1]?.position_seconds, 610);
    assert.equal("failure" in (replans(r.h)[1] ?? {}), false);
    r.controller.destroy();
});

test("thirty stable seconds restore a full budget", async () => {
    const r = await rig();
    await play(r);
    r.avplay.tick(20000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    await resumePlan(r);
    await r.h.clock.advance(30000);
    r.avplay.tick(40000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(999);
    assert.equal(replans(r.h).length, 1);
    await r.h.clock.advance(1);
    assert.equal(replans(r.h).length, 2);
    assert.equal(replans(r.h)[1]?.position_seconds, 40);
    r.controller.destroy();
});

test("twelve unanswered attempts span 135 seconds and then stop without a thirteenth", async () => {
    const r = await rig();
    const id = await play(r);
    const path = `/playback/${id}/replan`;
    r.h.fake.script(path, ...Array.from({ length: 20 }, () => ({ status: 503 })));
    r.avplay.tick(15000);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    const waits = [1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000, 15000, 15000, 15000, 15000];
    for (const wait of waits) {
        const before = replans(r.h).length;
        await r.h.clock.advance(wait - 1);
        assert.equal(replans(r.h).length, before);
        await r.h.clock.advance(1);
        assert.equal(replans(r.h).length, before + 1);
    }
    assert.equal(replans(r.h).length, 12);
    assert.ok(replans(r.h).every((body) => body.operation === "track_change" && !("failure" in body)));
    await r.h.clock.advance(60000);
    assert.equal(replans(r.h).length, 12);
    assert.equal(starts(r.h), 1);
    assert.equal(stops(r.h), 0);
    const view = last(r.views);
    assert.equal(view.phase, "error");
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "network" });
    assert.equal(view.phase === "error" ? view.retryable : false, true);
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    assert.equal(replans(r.h).length, 13, "try again spends a fresh budget immediately");
    r.controller.back();
    await r.h.clock.advance(0);
    assert.equal(stops(r.h), 1);
    const stop = playback(r.h).filter((request) => request.method === "DELETE")[0]?.body;
    assert.equal(stop?.position, 15);
    assert.equal(stop?.is_paused, false);
    assert.deepEqual(r.exits, ["back"]);
    r.controller.destroy();
});

async function prepareResume(r: Rig, options: Partial<PlayRequest> = {}): Promise<string> {
    r.server.next.push({ delivery: "server_remux_hls", protocol: "hls" });
    r.controller.play({ ...MOVIE, ...options, startSeconds: 1062 });
    await r.h.clock.advance(0);
    const [id] = r.server.sessions.keys();
    assert.ok(id);
    return id;
}

async function failStartSeek(r: Rig): Promise<void> {
    r.avplay.finishPrepare();
    assert.equal(r.avplay.calls.at(-1), "seekTo 1062000");
    r.avplay.finishSeek("InvalidValuesError");
    await r.h.clock.advance(0);
}

async function loseResumeSession(r: Rig, id: string): Promise<void> {
    r.server.sessions.delete(id);
    await failStartSeek(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(replans(r.h)[0]?.operation, "failure_recovery");
    assert.equal(replans(r.h)[0]?.position_seconds, 1062);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [1062, 1062]);
}

test("a missing session before the first picture starts one replacement at the requested position (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    const held = r.h.fake.hold("/playback/start");
    await loseResumeSession(r, id);
    assert.equal(starts(r.h), 2);
    assert.equal(last(r.views).phase, "loading");
    assert.equal(r.avplay.urls.length, 1);
    held.release();
    await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, 2);
    assert.equal(last(r.views).phase, "loading");
    r.controller.destroy();
});

test("the replacement keeps the selected file, tracks, quality and pending pause with a new start identity (#1411)", async () => {
    const r = await rig();
    const settings = new FakeSettings(r.h.fake);
    settings.profile().set("playback.preferred_quality", "1080p");
    settings.profile().set("playback.max_bitrate_kbps", 4000);
    const id = await prepareResume(r, {
        audioTrackId: "file:42:audio:1", subtitleTrackId: "file:42:subtitle:1",
        remotePlaybackAttemptId: "remote-attempt-1", remoteStartPaused: true, allowAlternateVersions: false,
    });
    await loseResumeSession(r, id);
    const [first, second] = bodies(r.h, "/start");
    assert.ok(first && second);
    assert.equal(typeof second.playback_attempt_id, "string");
    assert.notEqual(second.playback_attempt_id, first.playback_attempt_id);
    assert.deepEqual([second.file_id, second.audio_track_id, second.subtitle_track_id], ["42", "file:42:audio:1", "file:42:subtitle:1"]);
    assert.deepEqual([second.quality_preference, second.bandwidth_cap_kbps, second.allow_alternate_versions], ["1080p", 4000, false]);
    await resumePlan(r);
    assert.equal(last(r.views).phase, "paused");
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.destroy();
});

test("the replacement plays without sending STOP to the missing session (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    await loseResumeSession(r, id);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    const view = last(r.views);
    assert.equal(view.phase === "playing" && view.positionSeconds, 1062);
    assert.equal(stops(r.h), 0);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(1000);
    assert.equal(replans(r.h).length, 2, "the startup replacement did not spend a mid-stream reconnect");
    assert.equal(replans(r.h)[1]?.operation, "track_change");
    r.controller.destroy();
});

test("a second missing session before the first picture offers Retry at the same position (#1411)", async () => {
    const r = await rig();
    await loseResumeSession(r, await prepareResume(r));
    const [replacement] = r.server.sessions.keys();
    assert.ok(replacement);
    r.server.sessions.delete(replacement);
    await failStartSeek(r);
    await r.h.clock.advance(135000);
    assert.equal(starts(r.h), 2);
    assert.equal(replans(r.h).length, 2);
    assert.equal(stops(r.h), 0);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.retryable);
    assert.deepEqual(view.error, { kind: "playback_failed" });
    r.controller.retryCompletion();
    await resumePlan(r);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [1062, 1062, 1062]);
    assert.equal(replans(r.h).length, 2);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("the replacement uses its own session and only the remaining recovery replans (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    await loseResumeSession(r, id);
    const [replacement] = r.server.sessions.keys();
    assert.ok(replacement && replacement !== id);
    const route = { timeline: { source_start_seconds: 1062, player_start_seconds: 1062, timeline_offset_seconds: 0 } };
    r.server.next.push(route, route);
    await failStartSeek(r);
    await failStartSeek(r);
    await failStartSeek(r);
    assert.equal(starts(r.h), 2);
    const requests = playback(r.h).filter(request => request.path.endsWith("/replan"));
    assert.deepEqual(requests.map(request => request.path), [id, replacement, replacement].map(session => `/playback/${session}/replan`));
    assert.deepEqual(replans(r.h).map(body => body.attempt_count), [1, 2, 3]);
    assert.ok(replans(r.h).every(body => body.operation === "failure_recovery" && body.position_seconds === 1062));
    assert.equal(replans(r.h)[1]?.playback_attempt_id, bodies(r.h, "/start")[1]?.playback_attempt_id);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.retryable && view.error.kind === "playback_failed");
    r.controller.destroy();
});

for (const [code, reason] of [[410, "playback_session_ended"], [409, "installation_changed"], [401, "authentication_required"], [403, "forbidden"]] as const) {
    test(`a ${code} on the first recovery replan cannot replace the session (#1411)`, async () => {
        const r = await rig();
        const id = await prepareResume(r);
        const refusal = problem(code, reason, "Refused");
        r.h.fake.script(`/playback/${id}/replan`, refusal, refusal);
        await failStartSeek(r);
        await r.h.clock.advance(135000);
        assert.equal(starts(r.h), 1);
        assert.equal(replans(r.h).length, code === 401 ? 2 : 1, "only 401 replays once after token refresh");
        const view = last(r.views);
        if (code === 410) {
            assert.ok(view.phase === "error" && view.retryable === false && view.error.kind === "terminal");
            assert.deepEqual(r.exits, []);
            r.controller.back();
            assert.deepEqual(r.exits, ["end:ended_by_server"]);
        }
        else if (code === 409) assert.ok(view.phase === "error" && view.error.kind === "installation_changed");
        else assert.deepEqual(view.phase === "error" && view.error, { kind: "server", reason: { status: code, problemId: reason } });
        r.controller.destroy();
    });
}

test("a progress 404 before the first picture offers Retry for the same file and position without a start of its own (#1481)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    r.server.sessions.delete(id);
    await r.h.clock.advance(10000);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "session_expired" && view.retryable);
    assert.equal(starts(r.h), 1);
    assert.equal(replans(r.h).length, 0);
    await r.h.clock.advance(60000);
    assert.equal(starts(r.h), 1, "only the viewer starts it again");
    r.controller.retryCompletion();
    await r.h.clock.advance(0);
    r.avplay.finishPrepare();
    await resumePlan(r);
    const [first, second] = bodies(r.h, "/start");
    assert.equal(starts(r.h), 2);
    assert.deepEqual([second?.file_id, second?.start_position], [first?.file_id, first?.start_position]);
    assert.notEqual(second?.playback_attempt_id, first?.playback_attempt_id);
    assert.equal(stops(r.h), 0);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("scheduled channels keep their own retry policy for a missing session (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r, { tvReceivedAt: r.h.clock.now() });
    r.server.sessions.delete(id);
    await failStartSeek(r);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "session_expired");
    assert.equal(starts(r.h), 1);
    assert.equal(replans(r.h).length, 1);
    r.controller.destroy();
});

for (const code of [400, 503]) test(`a replacement start answered ${code} shows the server error without another start (#1411)`, async () => {
    const r = await rig();
    const id = await prepareResume(r);
    r.h.fake.script("/playback/start", { status: code });
    await loseResumeSession(r, id);
    await r.h.clock.advance(135000);
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" && view.error, { kind: "server", reason: { status: code } });
    assert.equal(starts(r.h), 2);
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

test("a start from another device keeps its attempt id through a replacement before the first picture (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r, { allowAlternateVersions: false, remotePlaybackAttemptId: "remote-1" });
    await loseResumeSession(r, id);
    const replaced = r.controller.remoteState();
    assert.ok(replaced?.sessionId !== undefined && replaced.sessionId !== id);
    assert.equal(replaced.playbackAttemptId, "remote-1");
    r.avplay.finishPrepare();
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.tick(1_062_000);
    assert.equal(r.controller.remoteState()?.presented, true);
    assert.equal(r.controller.remoteState()?.playbackAttemptId, "remote-1");
    r.controller.destroy();
});

for (const [code, released] of [[400, true], [503, false]] as const) test(`another device's start is ${released ? "" : "not "}reported as released after its replacement is answered ${code} (#1411)`, async () => {
    const r = await rig();
    const id = await prepareResume(r, { allowAlternateVersions: false, remotePlaybackAttemptId: "remote-1" });
    r.h.fake.script("/playback/start", { status: code });
    await loseResumeSession(r, id);
    assert.equal(await r.controller.remoteAbandon("remote-1"), released);
    r.controller.destroy();
});

test("a refused replacement start shows the refusal once (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    r.server.next.push({ terminal: "source_unreadable", retryable: false });
    await loseResumeSession(r, id);
    await r.h.clock.advance(135000);
    const view = last(r.views);
    assert.ok(view.phase === "error" && view.error.kind === "terminal");
    assert.equal(view.error.reason, "source_unreadable");
    assert.equal(starts(r.h), 2);
    assert.equal(stops(r.h), 0);
    r.controller.destroy();
});

for (const exit of ["Back", "Profile change", "Authority loss"]) test(`${exit} cancels a pending replacement before the first picture (#1411)`, async () => {
    const r = await rig();
    const id = await prepareResume(r);
    const held = r.h.fake.hold("/playback/start", true);
    await loseResumeSession(r, id);
    if (exit === "Back") r.controller.back();
    else if (exit === "Profile change") {
        const other = (await r.h.core.profiles.list()).find(profile => profile.id === "p-kid");
        assert.ok(other);
        r.h.core.profiles.select(other);
        assert.deepEqual(await r.h.core.profiles.verifyPin(other.id, "2468"), { status: "verified" });
    } else r.h.core.profiles.clear();
    held.release();
    await r.h.clock.advance(60000);
    assert.deepEqual(r.exits, [exit === "Back" ? "back" : "end:authority_changed"]);
    assert.equal(r.avplay.urls.length, 1);
    assert.equal(starts(r.h), 2);
    assert.equal(replans(r.h).length, 1);
    assert.equal(bodies(r.h, "/progress").length, 0);
    assert.equal(bodies(r.h, `/playback/${id}`).length, 0);
    assert.equal(stops(r.h), exit === "Back" ? 1 : 0, "only Back can release the late replacement");
    r.controller.destroy();
});

test("a missing session during a hidden resume waits for the app to return (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.sessions.delete(id);
    await failStartSeek(r);
    r.controller.suspend();
    held.release();
    await r.h.clock.advance(60000);
    assert.equal(starts(r.h), 1);
    assert.equal(replans(r.h).length, 1);
    assert.equal(last(r.views).phase, "loading");
    r.controller.restore();
    await resumePlan(r);
    assert.deepEqual(bodies(r.h, "/start").map(body => body.start_position), [1062, 1062]);
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

test("diagnostics retain the failed start seek, recovery 404 and replacement attempt (#1411)", async () => {
    const r = await rig();
    const id = await prepareResume(r);
    r.server.next.push({ terminal: "source_unreadable" });
    await loseResumeSession(r, id);
    const trace = r.controller.incidentTrace();
    const view = last(r.views);
    assert.ok(trace && view.phase === "error");
    const incident = playbackIncident(trace, view.error);
    assert.ok(incident);
    assert.deepEqual([incident.stage, incident.code, incident.av?.f], ["avplay_seek", "seekTo:failed", "seekTo:failed"]);
    assert.ok(incident.t.includes("recovery:fallback:http_404"));
    assert.deepEqual([incident.fs, incident.rec.n, incident.rec.c, incident.shown], ["reconnect", 1, 1, false]);
    r.controller.destroy();
});

test("a 404 replan starts one session at the saved position and tracks, and a terminal start does not start again", async () => {
    const recovered = await rig();
    const id = await play(recovered);
    recovered.controller.selectAudio("file:42:audio:1");
    await recovered.h.clock.advance(0);
    await resumePlan(recovered);
    recovered.avplay.tick(45000);
    recovered.server.sessions.delete(id);
    recovered.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await recovered.h.clock.advance(1000);
    await recovered.h.clock.advance(0);
    assert.equal(replans(recovered.h).length, 2, "the accepted audio change, then the no-op that 404s");
    assert.equal(starts(recovered.h), 2);
    const replacement = bodies(recovered.h, "/start")[1];
    assert.equal(replacement?.start_position, 45);
    assert.equal(replacement?.audio_track_id, "file:42:audio:1");
    assert.equal("subtitle_track_id" in (replacement ?? {}), false);
    assert.notEqual(replacement?.playback_attempt_id, bodies(recovered.h, "/start")[0]?.playback_attempt_id);
    assert.equal(stops(recovered.h), 0);
    recovered.controller.destroy();

    const terminal = await rig();
    const gone = await play(terminal);
    terminal.server.sessions.delete(gone);
    terminal.server.next.push({ terminal: "source_unreadable", retryable: false });
    terminal.avplay.tick(8000);
    terminal.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await terminal.h.clock.advance(1000);
    await terminal.h.clock.advance(0);
    assert.equal(starts(terminal.h), 2);
    await terminal.h.clock.advance(135000);
    assert.equal(starts(terminal.h), 2, "a terminal start is not retried");
    assert.equal(stops(terminal.h), 0);
    const view = last(terminal.views);
    assert.equal(view.phase === "error" && view.error.kind === "terminal" ? view.error.reason : "", "source_unreadable");
    terminal.controller.destroy();
});

test("410, a changed installation and a revoked login do not start a replacement", async () => {
    const ended = await rig();
    const endedId = await play(ended);
    ended.server.endByAdmin(endedId);
    ended.avplay.tick(10000);
    ended.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await ended.h.clock.advance(1000);
    assert.deepEqual(ended.exits, []);
    assert.equal(ended.views.at(-1)?.phase, "error");
    ended.controller.back();
    assert.deepEqual(ended.exits, ["end:ended_by_server"]);
    assert.equal(starts(ended.h), 1);
    assert.equal(stops(ended.h), 0);
    await ended.h.clock.advance(60000);
    assert.equal(starts(ended.h), 1);

    const moved = await rig();
    const movedId = await play(moved);
    moved.h.fake.script(`/playback/${movedId}/replan`, { status: 409, headers: { "Content-Type": "application/problem+json" }, body: fixture("playback_installation_changed") });
    moved.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await moved.h.clock.advance(1000);
    await moved.h.clock.advance(60000);
    assert.equal(starts(moved.h), 1);
    assert.equal(stops(moved.h), 0);
    const movedView = last(moved.views);
    assert.deepEqual(movedView.phase === "error" ? movedView.error : undefined, { kind: "installation_changed" });

    const revoked = await rig();
    const revokedId = await play(revoked);
    revoked.h.fake.script(`/playback/${revokedId}/replan`, problem(403, "forbidden", "Forbidden"));
    revoked.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await revoked.h.clock.advance(1000);
    await revoked.h.clock.advance(60000);
    assert.equal(starts(revoked.h), 1);
    assert.equal(stops(revoked.h), 0);
    const revokedView = last(revoked.views);
    assert.deepEqual(revokedView.phase === "error" ? revokedView.error : undefined, { kind: "revoked" });
    revoked.controller.destroy();
    moved.controller.destroy();
});

test("cancel, authority loss and a hidden timer do not send the reconnect, and stop stays last", async () => {
    const cancel = await rig();
    const id = await play(cancel);
    const held = cancel.h.fake.hold(`/playback/${id}/progress`);
    cancel.avplay.tick(22000);
    await cancel.h.clock.advance(10000);
    cancel.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await cancel.h.clock.advance(500);
    cancel.controller.back();
    held.release();
    await cancel.h.clock.advance(0);
    await cancel.h.clock.advance(60000);
    assert.equal(replans(cancel.h).length, 0);
    assert.equal(stops(cancel.h), 1);
    const stop = playback(cancel.h).filter((request) => request.method === "DELETE").pop()?.body;
    assert.equal(stop?.position, 22);
    assert.equal(stop?.is_paused, false);
    const progress = bodies(cancel.h, "/progress");
    assert.ok(progress.length >= 1);
    assert.ok(Number(stop?.sequence) > Number(progress[progress.length - 1]?.sequence));
    assert.deepEqual(cancel.exits, ["back"]);

    const authority = await rig();
    await play(authority);
    authority.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    authority.h.core.profiles.clear();
    await authority.h.clock.advance(60000);
    assert.equal(replans(authority.h).length, 0);
    assert.equal(stops(authority.h), 0);
    assert.deepEqual(authority.exits, ["end:authority_changed"]);

    const hidden = await rig();
    const hiddenId = await play(hidden);
    const progressBefore = bodies(hidden.h, "/progress").length;
    hidden.avplay.tick(18000);
    hidden.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    hidden.controller.suspend();
    await hidden.h.clock.advance(5000);
    assert.equal(replans(hidden.h).length, 0, "the hidden timer is not assumed to fire");
    assert.equal(bodies(hidden.h, "/progress").length, progressBefore);
    hidden.controller.restore();
    await hidden.h.clock.advance(0);
    await hidden.h.clock.advance(0);
    assert.equal(replans(hidden.h).length, 1);
    assert.equal(replans(hidden.h)[0]?.position_seconds, 18);
    assert.equal(hidden.server.session(hiddenId).receipt, undefined);
    hidden.controller.destroy();
});

test("a network failure before the first frame still stops, and an unanswered route recovery joins reconnect", async () => {
    const early = await rig();
    early.controller.play(MOVIE);
    await early.h.clock.advance(0);
    early.avplay.finishPrepare("InvalidAccessError");
    await early.h.clock.advance(0);
    assert.equal(replans(early.h).length, 0);
    assert.equal(stops(early.h), 1);
    const earlyView = last(early.views);
    assert.deepEqual(earlyView.phase === "error" ? earlyView.error : undefined, { kind: "network" });

    const route = await rig();
    const id = await play(route);
    route.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    route.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    route.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    route.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await route.h.clock.advance(0);
    await route.h.clock.advance(1000);
    await route.h.clock.advance(2000);
    const failure = replans(route.h);
    assert.equal(failure.length, 3);
    assert.ok(failure.every((body) => body.operation === "failure_recovery"));
    await route.h.clock.advance(1000);
    const joined = replans(route.h)[3];
    assert.equal(joined?.operation, "track_change");
    assert.equal("failure" in (joined ?? {}), false);
    assert.deepEqual(joined?.attempted_plan_keys, []);
    assert.equal(stops(route.h), 1, "a stale plan's live predecessor is retired after replacement");
    assert.notEqual(route.server.session(id).receipt, undefined);
    const replacementId = [...route.server.sessions.keys()].pop();
    assert.ok(replacementId !== undefined && replacementId !== id);
    assert.equal(route.server.session(replacementId).receipt, undefined, "replacement remains open");
    route.controller.destroy();
});

test("warm suspend restores the pipeline with a fresh token; a failed restore replans", async () => {
    const warm = await rig();
    const id = await play(warm);
    warm.avplay.tick(32000);
    warm.controller.setPaused(true);
    const progressBefore = bodies(warm.h, "/progress").length;
    const opened = warm.avplay.urls[0] ?? "";
    warm.controller.suspend();
    assert.ok(warm.avplay.calls.includes("suspend"));
    assert.equal(warm.avplay.state, "PAUSED");
    assert.equal(stops(warm.h), 0);
    await warm.h.clock.advance(3600000);
    assert.equal(bodies(warm.h, "/progress").length, progressBefore, "no progress while hidden");
    warm.controller.restore();
    await warm.h.clock.advance(0);
    await warm.h.clock.advance(0);
    const restoring = warm.avplay.calls.filter((call) => call.startsWith("restoreAsync"));
    assert.equal(restoring.length, 1);
    assert.match(restoring[0] ?? "", /prepare=false/);
    assert.match(restoring[0] ?? "", / 32000 /);
    assert.equal(starts(warm.h), 1);
    assert.ok(playback(warm.h).filter((request) => request.path === "/playback/capabilities").length >= 2);
    warm.avplay.finishRestore();
    await warm.h.clock.advance(0);
    assert.equal(warm.avplay.state, "PAUSED");
    const restoredUrl = warm.avplay.urls[warm.avplay.urls.length - 1];
    assert.notEqual(restoredUrl, opened);
    assert.match(restoredUrl ?? "", /token=/);
    assert.equal(warm.server.session(id).receipt, undefined);
    warm.controller.destroy();

    const cold = await rig();
    await play(cold);
    cold.avplay.tick(9000);
    cold.controller.suspend();
    cold.controller.restore();
    await cold.h.clock.advance(0);
    cold.avplay.finishRestore("InvalidAccessError");
    await cold.h.clock.advance(0);
    assert.equal(replans(cold.h).length, 0, "the failed restore waits out the reconnect delay");
    await cold.h.clock.advance(1000);
    assert.equal(replans(cold.h)[0]?.operation, "track_change");
    assert.equal(replans(cold.h)[0]?.position_seconds, 9);
    assert.equal("failure" in (replans(cold.h)[0] ?? {}), false);
    cold.controller.destroy();
});

test("a cold relaunch has nothing to restore, and hide during the next-episode handoff still cancels it", async () => {
    const cold = await rig();
    cold.controller.restore();
    await cold.h.clock.advance(60000);
    assert.equal(playback(cold.h).length, 0);
    assert.deepEqual(cold.avplay.calls, []);

    const ending = await rig();
    await play(ending, { ...MOVIE, episode: true });
    ending.avplay.listener?.onstreamcompleted();
    await ending.h.clock.advance(0);
    assert.equal(last(ending.views).phase, "completion");
    ending.controller.suspend();
    await ending.h.clock.advance(0);
    assert.equal(last(ending.views).phase, "closed");
    assert.deepEqual(ending.exits, ["back"]);
    ending.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await ending.h.clock.advance(60000);
    assert.equal(starts(ending.h), 1);
    ending.controller.destroy();
});

test("a refused subtitle stays a refusal, and natural end still completes", async () => {
    const r = await rig();
    const id = await play(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await r.h.clock.advance(0);
    const view = last(r.views);
    assert.equal(view.phase === "playing" ? view.tracks.change.state : "", "refused");
    assert.equal(replans(r.h).length, 1);
    assert.equal(r.avplay.state, "PLAYING");
    r.avplay.listener?.onstreamcompleted();
    await r.h.clock.advance(0);
    assert.deepEqual(r.exits, []);
    assert.equal(r.views.at(-1)?.phase, "completion");
    assert.equal(stops(r.h), 1);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(60000);
    assert.equal(starts(r.h), 1);
    assert.equal(replans(r.h).length, 1);
    assert.notEqual(r.server.session(id).receipt, undefined);
    r.controller.destroy();
});

test("a playing scrub's queued resume survives connection loss during the local seek", async () => {
    const r = await rig();
    await play(r);
    r.controller.setPaused(true);
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.seekToSeconds(40);
    r.controller.setPaused(false);
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    r.avplay.finishSeek();
    await r.h.clock.advance(1000);
    await resumePlan(r);
    assert.equal(r.avplay.state, "PLAYING");
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    r.controller.destroy();
});
