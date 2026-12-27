// "Lower quality when buffering" wired into the native player: AVPlay's buffering events drive
// silo-apple's BufferingQualityController (PlaybackSessionBridge, BufferingSignalMapper), and what
// it decides leaves as `quality_change` replans. These tests drive the whole controller through
// AVPlay sequences and read the replan bodies the fake server receives.

import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { BUFFERING_MODE_KEY } from "../../src/contracts/v2/settingsRows.ts";
import { COPY } from "../../src/player/bufferingQuality.ts";
import { PlaybackController, type PlaybackView, type PlayRequest } from "../../src/player/controller.ts";
import { ManualClock } from "./support/clock.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback, type NextDecision, type PlanShape } from "./support/fakePlayback.ts";
import { SettingsState } from "../../src/ui/settingsState.ts";
import { FakeCatalog } from "./support/fakeCatalog.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { FakeSilo, fixture, problem } from "./support/fakeSilo.ts";
import { connected, signIn, type Harness } from "./support/harness.ts";

// Node's navigator has no onLine; a TV's webview does.
beforeEach(() => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
});

afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>).onLine;
});

const MOVIE: PlayRequest = { contentId: "movie-1", fileId: "42", title: "Movie", startSeconds: 12.5 };
const FEATURE = "buffering_quality_v1";
const BASE_FEATURES = fixture("playback_start_opaque_ids").server_features as string[];
const LADDER = [
    { label: "original", preserves_source: true },
    { label: "1080p-medium", height: 1080, bitrate_kbps: 6000, preserves_source: false },
    { label: "720p", height: 720, bitrate_kbps: 3000, preserves_source: false },
];
/** The fixture plan delivers 8000 kb/s, so the step-down estimate is floor(8000 * 7 / 10). */
const STEP_DOWN_KBPS = 5600;

interface Rig {
    readonly h: Harness;
    readonly server: FakePlayback;
    readonly settings: FakeSettings;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly views: PlaybackView[];
}

async function rig(mode?: "never" | "ask" | "always", via: "profile" | "row" = "profile"): Promise<Rig> {
    const clock = new ManualClock();
    const h = await connected({ clock, fake: new FakeSilo(clock) });
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    // The Settings state also loads the library list, which only the catalog fake answers.
    if (via === "row") h.fake.catalog = new FakeCatalog();
    const server = new FakePlayback(h.fake);
    const settings = new FakeSettings(h.fake);
    if (mode !== undefined) {
        settings.bufferingRows = true;
        if (via === "profile") settings.profile().set(BUFFERING_MODE_KEY as never, mode);
        else {
            // The Settings row's own write path: device scope for this TV, not the profile row.
            const state = new SettingsState(h.core.session, () => undefined, h.clock);
            await state.load();
            await state.save(BUFFERING_MODE_KEY, mode);
            state.stop();
            assert.equal(settings.profile().has(BUFFERING_MODE_KEY as never), false);
        }
    }
    const avplay = new FakeAVPlay();
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: (bytes) => bytes.fill(++serial),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: { onBack() {}, onEnd() {}, onError: (error) => assert.fail(error.kind) },
    });
    const views: PlaybackView[] = [];
    controller.subscribe((view) => views.push(view));
    return { h, server, settings, avplay, controller, views };
}

function advertised(extra: Partial<PlanShape> = {}): PlanShape {
    return { availableQualities: LADDER, serverFeatures: [...BASE_FEATURES, FEATURE], ...extra };
}

function bodies(r: Rig, suffix: string): Record<string, unknown>[] {
    return r.h.fake.requests.filter((request) => request.path.endsWith(suffix)).map((request) => request.body ?? {});
}

/** The `quality_change` replans: the buffering controller's, and the viewer's own pick. */
function qualityChanges(r: Rig): Record<string, unknown>[] {
    return bodies(r, "/replan").filter((body) => body.operation === "quality_change");
}

function last(r: Rig): PlaybackView {
    const view = r.views[r.views.length - 1];
    assert.ok(view !== undefined);
    return view;
}

function pill(r: Rig): { kind: string } | undefined {
    const view = last(r);
    return view.phase === "playing" || view.phase === "paused" || view.phase === "loading" ? view.bufferingPill : undefined;
}

function notice(r: Rig): string | undefined {
    const view = last(r);
    return view.phase === "playing" || view.phase === "paused" || view.phase === "loading" ? view.bufferingNotice?.text : undefined;
}

async function finishOpen(r: Rig): Promise<void> {
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await r.h.clock.advance(0);
    }
    assert.equal(r.avplay.state, "PLAYING");
}

/** Plays MOVIE and lets the 10 s startup grace pass, so the next stall counts. */
async function playPastGrace(r: Rig): Promise<void> {
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    await finishOpen(r);
    r.avplay.tick(13_000);
    await r.h.clock.advance(11_000);
}

/** AVPlay buffers for `ms` and resumes. */
async function stall(r: Rig, ms: number): Promise<void> {
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(ms);
    r.avplay.listener?.onbufferingcomplete();
    await r.h.clock.advance(0);
}

test("a long stall on Auto lowers with Apple's quality_change fields, and the lowered plan offers an undo", async () => {
    const r = await rig();
    r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }));
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    const replan = bodies(r, "/replan");
    assert.equal(replan.length, 1);
    const body = replan[0];
    assert.ok(body !== undefined);
    assert.equal(body.operation, "quality_change");
    assert.equal(body.quality_preference, "auto");
    assert.equal(body.bandwidth_estimate_kbps, STEP_DOWN_KBPS);
    assert.equal(body.bandwidth_estimate_source, "observed_rebuffer");
    assert.equal(Object.hasOwn(body, "learned_limit"), false);
    assert.equal(Object.hasOwn(body, "bandwidth_cap_kbps"), false);
    assert.ok((body.client_features as string[]).includes(FEATURE));
    await finishOpen(r);
    assert.deepEqual(pill(r)?.kind, "undo");
    r.controller.destroy();
});

test("Restore quality sends Auto with learned_limit clear and no estimate", async () => {
    const r = await rig();
    r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }), advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    await finishOpen(r);
    r.controller.selectBufferingPrimary();
    await r.h.clock.advance(0);
    const replans = bodies(r, "/replan");
    assert.equal(replans.length, 2);
    const restore = replans[1];
    assert.ok(restore !== undefined);
    assert.equal(restore.operation, "quality_change");
    assert.equal(restore.quality_preference, "auto");
    assert.equal(restore.learned_limit, "clear");
    assert.equal(Object.hasOwn(restore, "bandwidth_estimate_kbps"), false);
    assert.equal(Object.hasOwn(restore, "bandwidth_estimate_source"), false);
    assert.equal(pill(r), undefined);
    r.controller.destroy();
});

test("two stalls of a second each inside two minutes also lower", async () => {
    const r = await rig();
    r.server.next.push(advertised());
    await playPastGrace(r);
    await stall(r, 1000);
    assert.equal(bodies(r, "/replan").length, 0);
    await r.h.clock.advance(5000);
    await stall(r, 1000);
    assert.equal(bodies(r, "/replan").length, 1);
    r.controller.destroy();
});

test("a server that does not advertise buffering_quality_v1 gets the estimate but not the feature or its members", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: LADDER });
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    const body = bodies(r, "/replan")[0];
    assert.ok(body !== undefined);
    assert.equal(body.bandwidth_estimate_kbps, STEP_DOWN_KBPS);
    for (const member of ["bandwidth_estimate_source", "learned_limit", "observed_throughput_kbps"]) assert.equal(Object.hasOwn(body, member), false, member);
    assert.equal((body.client_features as string[]).includes(FEATURE), false);
    r.controller.destroy();
});

test("never detects stalls and does nothing: no replan, no pill, and the start ignores a learned limit", async () => {
    const r = await rig("never");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    r.avplay.listener?.onbufferingcomplete();
    await r.h.clock.advance(0);
    assert.equal(bodies(r, "/replan").length, 0);
    assert.equal(pill(r), undefined);
    const start = bodies(r, "/playback/start")[0];
    assert.ok(start !== undefined);
    assert.equal(start.learned_limit, "ignore");
    assert.ok((start.client_features as string[]).includes(FEATURE));
    r.controller.destroy();
});

test("ask offers Lower quality and Keep quality, and Lower sends the same replan", async () => {
    const r = await rig("ask");
    r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }));
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(bodies(r, "/replan").length, 0);
    const shown = pill(r);
    assert.equal(shown?.kind, "prompt");
    r.controller.selectBufferingPrimary();
    await r.h.clock.advance(0);
    const body = bodies(r, "/replan")[0];
    assert.ok(body !== undefined);
    assert.equal(body.quality_preference, "auto");
    assert.equal(body.bandwidth_estimate_kbps, STEP_DOWN_KBPS);
    assert.equal(body.bandwidth_estimate_source, "observed_rebuffer");
    assert.equal(pill(r), undefined);
    r.controller.destroy();
});

test("the prompt waits while a skip pill is up, so the skip pill and the prompt are never both focus targets", async () => {
    const r = await rig("ask");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.controller.setSkipPillShown(true);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(pill(r), undefined);
    r.controller.setSkipPillShown(false);
    assert.equal(pill(r)?.kind, "prompt");
    r.controller.destroy();
});

test("Keep quality answers the prompt without a replan, and the prompt's 15 s timer ends it", async () => {
    const r = await rig("ask");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(pill(r)?.kind, "prompt");
    r.controller.selectBufferingKeep();
    await r.h.clock.advance(0);
    assert.equal(pill(r), undefined);
    assert.equal(bodies(r, "/replan").length, 0);
    r.controller.destroy();

    const timed = await rig("ask");
    timed.server.next.push(advertised());
    await playPastGrace(timed);
    timed.avplay.listener?.onbufferingstart();
    await timed.h.clock.advance(6000);
    assert.equal(pill(timed)?.kind, "prompt");
    await timed.h.clock.advance(14_000);
    assert.equal(pill(timed)?.kind, "prompt");
    await timed.h.clock.advance(1000);
    assert.equal(pill(timed), undefined);
    assert.equal(bodies(timed, "/replan").length, 0);
    timed.controller.destroy();
});

test("Back on the prompt answers like Keep and is consumed once", async () => {
    const r = await rig("ask");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(r.controller.dismissBufferingPill(), true);
    assert.equal(pill(r), undefined);
    assert.equal(r.controller.dismissBufferingPill(), false);
    r.controller.destroy();
});

test("a quality the viewer picked is asked about first, even in always, and lowers to the next rung", async () => {
    const r = await rig("always");
    r.server.next.push(advertised(), advertised({ activeQuality: "1080p-medium", recipeKbps: 6000 }), advertised({ activeQuality: "720p", recipeKbps: 3000 }));
    await playPastGrace(r);
    r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    await finishOpen(r);
    r.avplay.tick(20_000);
    await r.h.clock.advance(11_000);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(bodies(r, "/replan").length, 1);
    assert.equal(pill(r)?.kind, "prompt");
    r.controller.selectBufferingPrimary();
    await r.h.clock.advance(0);
    const replans = bodies(r, "/replan");
    assert.equal(replans.length, 2);
    const body = replans[1];
    assert.ok(body !== undefined);
    assert.equal(body.operation, "quality_change");
    assert.equal(body.quality_preference, "720p");
    assert.equal(body.bandwidth_cap_kbps, 3000);
    assert.equal(Object.hasOwn(body, "bandwidth_estimate_kbps"), false);
    r.controller.destroy();
});

test("a plan with no lower rung shows the cannot-lower notice for five seconds and sends nothing", async () => {
    const r = await rig();
    r.server.next.push({ serverFeatures: [...BASE_FEATURES, FEATURE], availableQualities: [{ label: "original", preserves_source: true }] });
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(bodies(r, "/replan").length, 0);
    assert.equal(notice(r), COPY.cantLower);
    await r.h.clock.advance(4999);
    assert.equal(notice(r), COPY.cantLower);
    await r.h.clock.advance(1);
    assert.equal(notice(r), undefined);
    r.controller.destroy();
});

test("buffering that is not a stall never triggers", async () => {
    const r = await rig();
    r.server.next.push(advertised());
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    // The start's own wait, inside the startup grace.
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(8000);
    r.avplay.listener?.onbufferingcomplete();
    await finishOpen(r);
    r.avplay.tick(13_000);
    await r.h.clock.advance(11_000);
    // A sub-second hiccup.
    await stall(r, 900);
    // Buffering after the viewer paused.
    r.controller.setPaused(true);
    await r.h.clock.advance(0);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    r.avplay.listener?.onbufferingcomplete();
    r.controller.setPaused(false);
    await r.h.clock.advance(0);
    assert.equal(bodies(r, "/replan").length, 0);
    assert.equal(pill(r), undefined);
    r.controller.destroy();
});

test("buffering after a seek belongs to the seek, not the network", async () => {
    const r = await rig();
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.controller.seekToSeconds(300);
    await r.h.clock.advance(0);
    r.avplay.finishSeek();
    await r.h.clock.advance(0);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    r.avplay.listener?.onbufferingcomplete();
    await r.h.clock.advance(0);
    assert.equal(qualityChanges(r).length, 0);
    r.controller.destroy();
});

test("a lost connection ends the stall in progress without lowering", async () => {
    const r = await rig();
    r.server.next.push(advertised(), advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await r.h.clock.advance(20_000);
    assert.equal(bodies(r, "/replan").filter((body) => body.operation === "quality_change").length, 0);
    r.controller.destroy();
});

test("Restore quality pressed while the lowered plan still loads goes out once it plays", async () => {
    const r = await rig();
    r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }), advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    // The lowered plan is adopted and its undo shows while AVPlay is still preparing it.
    assert.equal(r.avplay.pendingPrepares, 1);
    assert.equal(pill(r)?.kind, "undo");
    r.controller.selectBufferingPrimary();
    await r.h.clock.advance(0);
    assert.equal(qualityChanges(r).length, 1, "not sent while the stream is loading");
    assert.equal(pill(r), undefined);
    // The stream plays, and the viewer's answer goes out at once, closing it again.
    r.avplay.finishPrepare();
    await r.h.clock.advance(0);
    if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) r.avplay.finishSeek();
    await r.h.clock.advance(0);
    const restore = qualityChanges(r)[1];
    assert.ok(restore !== undefined);
    assert.equal(restore.learned_limit, "clear");
    r.controller.destroy();
});

for (const trigger of ["track change", "reconnect"]) test(`a ${trigger} repeats the kept estimate without a source after lowering`, async () => {
    const r = await rig();
    r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }), advertised({ recipeKbps: STEP_DOWN_KBPS }));
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    await finishOpen(r);
    if (trigger === "reconnect") {
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await r.h.clock.advance(1000);
    } else {
        r.controller.selectAudio("file:42:audio:1");
        await r.h.clock.advance(0);
    }
    const change = bodies(r, "/replan").find((body) => body.operation === "track_change");
    assert.ok(change !== undefined);
    assert.equal(change.bandwidth_estimate_kbps, STEP_DOWN_KBPS);
    assert.equal(Object.hasOwn(change, "bandwidth_estimate_source"), false);
    assert.equal(change.quality_preference, "auto");
    r.controller.destroy();
});

test("a backgrounded app neither waits nor lowers, and the stall does not carry over", async () => {
    const r = await rig();
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(3000);
    r.controller.suspend();
    await r.h.clock.advance(20_000);
    assert.equal(qualityChanges(r).length, 0);
    assert.equal(pill(r), undefined);
    r.controller.destroy();
});

test("an ask prompt does not run out of time while the app is backgrounded", async () => {
    const r = await rig("ask");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(pill(r)?.kind, "prompt");
    r.controller.suspend();
    await r.h.clock.advance(60_000);
    // Paused: the controller withdraws nothing and the title is not marked unanswered.
    r.controller.restore();
    await r.h.clock.advance(0);
    assert.equal(qualityChanges(r).length, 0);
    r.controller.destroy();
});

test("a lowering the server refuses leaves the plan playing and shows no error", async () => {
    for (const how of ["terminal", "refused"] as const) {
        const r = await rig();
        r.server.next.push(advertised());
        if (how === "terminal") r.server.next.push({ terminal: "adaptation_unavailable" });
        await playPastGrace(r);
        const id = [...r.server.sessions.keys()].pop();
        assert.ok(id !== undefined);
        // Exact path: a refusal, or a server that does not answer until the resends run out.
        if (how === "refused") r.h.fake.script(`/playback/${id}/replan`, problem(422, "validation_failed", "Refused"));
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6000);
        await r.h.clock.advance(60_000);
        assert.equal(r.avplay.state, "PLAYING", `${how}: the transport that was playing is not closed`);
        const view = last(r);
        assert.ok(view.phase === "playing", `${how}: still playing, not ${view.phase}`);
        assert.equal(view.tracks.change.state, "idle", how);
        r.controller.destroy();
    }
});

test("a channel seek made while the server refuses a lowering still runs", async () => {
    const r = await rig();
    r.server.next.push(advertised(), { terminal: "adaptation_unavailable" });
    r.controller.play({ ...MOVIE, tvReceivedAt: r.h.clock.now() });
    await r.h.clock.advance(0);
    await finishOpen(r);
    r.avplay.tick(13_000);
    await r.h.clock.advance(11_000);
    const id = [...r.server.sessions.keys()].pop();
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    assert.equal(last(r).phase === "playing" && (last(r) as { tracks: { change: { state: string } } }).tracks.change.state, "changing");
    const before = r.avplay.calls.length;
    r.controller.seekToSeconds(5);
    held.release();
    await r.h.clock.advance(0);
    assert.deepEqual(r.avplay.calls.slice(before).filter(call => call.startsWith("seekTo")), ["seekTo 5000"]);
    r.controller.destroy();
});

test("a refused lowering restores the playing context, so a later missing session is not a buffering failure (#873)", async () => {
    for (const how of ["terminal", "refused"] as const) {
        const r = await rig();
        r.server.next.push(advertised());
        if (how === "terminal") r.server.next.push({ terminal: "adaptation_unavailable" });
        await playPastGrace(r);
        const id = [...r.server.sessions.keys()].pop();
        assert.ok(id !== undefined);
        if (how === "refused") r.h.fake.script(`/playback/${id}/replan`, problem(422, "validation_failed", "Refused"));
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6000);
        assert.equal(qualityChanges(r).length, 1, `${how}: the automatic lowering went out`);
        r.avplay.listener?.onbufferingcomplete();
        await r.h.clock.advance(60_000);
        assert.ok(last(r).phase === "playing", how);
        const kept = r.controller.incidentTrace();
        assert.equal(kept?.stage, "playing", `${how}: the kept transport is playing, not still in the replan`);
        r.server.sessions.delete(id);
        await r.h.clock.advance(10_000);
        await r.h.clock.advance(0);
        assert.deepEqual(r.controller.incidentTrace()?.first, { stage: "progress", code: "http_404", buffering: false }, how);
        r.controller.destroy();
    }
});

/** The replan answer is lost or unusable, so the server may already have adopted the lowered plan. */
const AMBIGUOUS_ANSWERS = {
    unanswered: Array.from({ length: 3 }, () => ({ status: 503 })),
    malformed: [{ status: 200, body: { unexpected: true } }],
} as const;

test("a lowering whose answer is lost or unusable reconnects instead of keeping the old plan", async () => {
    for (const how of ["unanswered", "malformed"] as const) {
        const r = await rig();
        r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }));
        await playPastGrace(r);
        const id = [...r.server.sessions.keys()].pop();
        assert.ok(id !== undefined);
        r.h.fake.script(`/playback/${id}/replan`, ...AMBIGUOUS_ANSWERS[how]);
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6000);
        await r.h.clock.advance(4000);
        const view = last(r);
        assert.equal(view.phase === "loading" && view.detail, "reconnecting", `${how}: the server may have adopted the new plan, so the old one is not kept`);
        assert.notEqual(r.avplay.state, "PLAYING", `${how}: the old transport is closed`);
        await r.h.clock.advance(0);
        await finishOpen(r);
        assert.equal(last(r).phase, "playing", `${how}: the plan the server holds plays`);
        r.controller.destroy();
    }
});

test("going offline mid-stall is an outage: the stall in progress does not lower", async () => {
    const listeners = new Map<string, () => void>();
    const target = globalThis as unknown as Record<string, unknown>;
    target.addEventListener = (type: string, listener: () => void) => { listeners.set(type, listener); };
    target.removeEventListener = (type: string) => { listeners.delete(type); };
    try {
        const r = await rig();
        r.server.next.push(advertised());
        await playPastGrace(r);
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(2000);
        Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
        listeners.get("offline")?.();
        await r.h.clock.advance(20_000);
        assert.equal(qualityChanges(r).length, 0);
        r.controller.destroy();
        assert.equal(listeners.size, 0, "destroy removes the connectivity listeners");
    } finally {
        delete target.addEventListener;
        delete target.removeEventListener;
    }
});

test("a mode that cannot be read falls back to the last one read, not to the default", async () => {
    const r = await rig("never");
    r.server.next.push(advertised(), advertised());
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    await finishOpen(r);
    r.controller.back();
    // The next attempt's settings read fails.
    r.h.fake.script("/settings/values/effective?keys=playback.buffering_quality_mode", problem(500, "internal", "Down"));
    r.controller.play(MOVIE);
    await r.h.clock.advance(0);
    await finishOpen(r);
    r.avplay.tick(13_000);
    await r.h.clock.advance(11_000);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    assert.equal(qualityChanges(r).length, 0);
    r.controller.destroy();
});

test("the mode the Settings row saves for this TV is the mode the player reads", async () => {
    const r = await rig("never", "row");
    r.server.next.push(advertised());
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    r.avplay.listener?.onbufferingcomplete();
    await r.h.clock.advance(0);
    assert.equal(bodies(r, "/replan").length, 0);
    assert.equal(pill(r), undefined);
    assert.equal(bodies(r, "/playback/start")[0]?.learned_limit, "ignore");
    r.controller.destroy();
});

// --- A lowering whose HLS playlist AVPlay cannot read (#1112): the stream that still plays must outlive it ---

const UNREADABLE_PLAYLIST = ["#EXTM3U", "#EXT-X-VERSION:8", '#EXT-X-DEFINE:NAME="silo_query",VALUE="st=abc"', "#EXTINF:2.000,", "segment/seg_0.ts?{$silo_query}", "#EXT-X-ENDLIST"].join("\n");
const READABLE_PLAYLIST = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXTINF:2.000,", "segment/seg_0.ts?st=abc", "#EXT-X-ENDLIST"].join("\n");
const LOWERED_HLS = advertised({ delivery: "server_transcode_hls", protocol: "hls", container: "mpegts", recipeKbps: STEP_DOWN_KBPS });

beforeEach(() => {
    // playlistUnreadable says on the console why it refused a stream.
    mock.method(console, "warn", () => undefined);
});

afterEach(() => {
    mock.restoreAll();
});

function session(r: Rig): { readonly id: string; readonly planId: string } {
    const open = [...r.server.sessions.values()].pop();
    assert.ok(open !== undefined);
    return open;
}

function playlistReads(r: Rig): string[] {
    return r.h.fake.requests.filter((request) => request.path.startsWith("/stream/")).map((request) => request.path);
}

/** Holds back the next playlist answer. The address names the first session the fake server opens. */
function holdPlaylist(r: Rig): { release(): void } {
    return r.h.fake.hold("/stream/5e550001-0000-4000-8000-000000000000", true);
}

/** What AVPlay was told that replaces or ends a stream. */
function transportCalls(r: Rig): string[] {
    return r.avplay.calls.filter((call) => call === "close" || call === "stop" || call.startsWith("open "));
}

/** `open` refused the playlist: an error is shown, AVPlay never got the address, and the server's session is stopped. */
function assertUnreadableFailure(r: Rig): void {
    const view = last(r);
    assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
    assert.equal(r.controller.incidentTrace()?.first?.code, "hls_playlist_unreadable");
    assert.equal(transportCalls(r).some((call) => call.startsWith("open ")), false);
    assert.equal(r.h.fake.requests.filter((request) => request.method === "DELETE").length, 1, "the session is stopped");
}

/** Plays past the grace on Direct Play, then stalls for six seconds, which asks for `lowered`. */
async function stallOnDirectPlay(r: Rig, playlist: string | FakeSilo["streamPlaylist"], ...lowered: NextDecision[]): Promise<void> {
    r.h.fake.streamPlaylist = typeof playlist === "string" ? { status: 200, text: playlist } : playlist;
    r.server.next.push(advertised(), ...lowered);
    await playPastGrace(r);
    r.avplay.calls.length = 0;
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
}

test("a lowering to an HLS playlist AVPlay cannot read leaves Direct Play playing (#1112)", async () => {
    const r = await rig();
    await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS);
    assert.equal(playlistReads(r).length, 1, "the new playlist is read once");
    assert.deepEqual(transportCalls(r), [], "the stream that plays is neither closed nor replaced");
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(notice(r), COPY.cantLower);
    r.avplay.listener?.onbufferingcomplete();
    r.avplay.tick(25_000);
    const view = last(r);
    assert.ok(view.phase === "playing", `still playing, not ${view.phase}`);
    assert.equal(view.positionSeconds, 25);
    assert.equal(view.tracks.change.state, "idle");
    const trace = r.controller.incidentTrace();
    assert.equal(trace?.stage, "playing");
    assert.equal(trace.first, undefined, "nothing failed");
    assert.doesNotMatch(trace.steps.join(" "), /hls_playlist_unreadable/);
    assert.equal(r.h.fake.requests.some((request) => request.method === "DELETE"), false, "the session is not stopped");
    r.controller.destroy();
});

test("a refused lowering asks the server for the playing quality back, naming the plan it holds (#1112)", async () => {
    const r = await rig();
    r.settings.profile().set("playback.max_bitrate_kbps", 20_000);
    const held = holdPlaylist(r);
    await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS);
    const refused = session(r).planId;
    held.release();
    await r.h.clock.advance(0);
    const changes = qualityChanges(r);
    assert.equal(changes.length, 2);
    const restore = changes[1];
    assert.ok(restore !== undefined);
    assert.equal(restore.failed_plan_id, refused);
    assert.equal(restore.quality_preference, "auto");
    assert.equal(restore.learned_limit, "clear");
    assert.equal(restore.bandwidth_cap_kbps, 20_000);
    for (const member of ["bandwidth_estimate_kbps", "bandwidth_estimate_source", "observed_throughput_kbps"]) assert.equal(Object.hasOwn(restore, member), false, member);
    assert.deepEqual(transportCalls(r), [], "the plan that comes back is the stream already playing, so nothing reopens");

    // The server refuses a replan that names another plan than the one it holds.
    const current = session(r).planId;
    r.controller.selectAudio("file:42:audio:1");
    await r.h.clock.advance(0);
    const change = bodies(r, "/replan").find((body) => body.operation === "track_change");
    assert.equal(change?.failed_plan_id, current);
    assert.equal(Object.hasOwn(change, "bandwidth_estimate_kbps"), false, "the refused estimate is not repeated");
    await finishOpen(r);
    r.controller.destroy();
});

test("a restore that comes back as a stream AVPlay cannot read fails and stops the session, without the members an older server does not know (#1112)", async () => {
    const r = await rig();
    const { serverFeatures: _, ...plain } = LOWERED_HLS;
    r.h.fake.streamPlaylist = { status: 200, text: UNREADABLE_PLAYLIST };
    // Every answer is unreadable: the restore's must not ask for another restore.
    r.server.next.push({ availableQualities: LADDER }, plain, plain, plain);
    await playPastGrace(r);
    r.avplay.calls.length = 0;
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    const changes = qualityChanges(r);
    assert.equal(changes.length, 2);
    for (const member of ["bandwidth_estimate_kbps", "learned_limit"]) assert.equal(Object.hasOwn(changes[1] ?? {}, member), false, member);
    // Direct Play must not go on against a server that holds another plan.
    assertUnreadableFailure(r);
    r.controller.destroy();
});

test("a restore the server cannot answer, or refuses, reconnects to the plan it holds (#1112)", async () => {
    for (const [how, ...replies] of [
        ["refused", problem(422, "validation_failed", "Refused")],
        ["unanswered", { status: 503 }, { status: 503 }, { status: 503 }],
        ["malformed", { status: 200, body: { unexpected: true } }],
        ["session gone", problem(404, "not_found", "Gone")],
        ["unknown decision", { status: 200, body: { ...fixture("playback_start_opaque_ids"), outcome: "from_a_newer_server" } }],
        ["terminal"],
    ] as const) {
        const r = await rig();
        const held = holdPlaylist(r);
        await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS, ...(how === "terminal" ? [{ terminal: "adaptation_unavailable" }] : []));
        if (replies.length > 0) r.h.fake.script(`/playback/${session(r).id}/replan`, ...replies);
        held.release();
        await r.h.clock.advance(0);
        if (how === "unanswered") await r.h.clock.advance(3000);
        const view = last(r);
        assert.equal(view.phase === "loading" && view.detail, "reconnecting", how);
        if (how === "unknown decision" || how === "terminal") {
            assert.equal(r.controller.incidentTrace()?.first?.code, how === "terminal" ? "adaptation_unavailable" : "server_error");
        }
        await r.h.clock.advance(1000);
        await finishOpen(r);
        assert.equal(last(r).phase, "playing", how);
        assert.equal(transportCalls(r).filter((call) => call.startsWith("open ")).length, 1, how);
        assert.equal(bodies(r, "/playback/start").length, how === "session gone" ? 2 : 1, `${how}: a session the server still has is kept`);
        r.controller.destroy();
    }
});

test("after a lowering AVPlay could not read, the title is never lowered automatically again (#1112)", async () => {
    const r = await rig();
    await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS);
    assert.equal(qualityChanges(r).length, 2);
    r.avplay.listener?.onbufferingcomplete();
    // Past the notice and the 60 s in which an unanswered lowering holds off the next one.
    await r.h.clock.advance(70_000);
    await stall(r, 8000);
    await stall(r, 8000);
    // And past the five minutes a plan that came back no lower waits.
    await r.h.clock.advance(300_000);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(20_000);
    assert.equal(qualityChanges(r).length, 2);
    assert.equal(pill(r), undefined);
    assert.equal(notice(r), undefined);
    assert.deepEqual(transportCalls(r), []);
    r.controller.destroy();
});

test("a quality the viewer picks still fails when AVPlay cannot read its playlist (#1112)", async () => {
    const r = await rig();
    r.h.fake.streamPlaylist = { status: 200, text: UNREADABLE_PLAYLIST };
    r.server.next.push(advertised(), LOWERED_HLS);
    await playPastGrace(r);
    r.controller.selectQuality("1080p-medium");
    await r.h.clock.advance(0);
    const view = last(r);
    assert.equal(view.phase === "error" && view.error.kind, "playback_failed");
    assert.equal(r.controller.incidentTrace()?.first?.code, "hls_playlist_unreadable");
    assert.equal(qualityChanges(r).length, 1);
    r.controller.destroy();
});

test("a lowering to an HLS playlist AVPlay can read, or that cannot be checked, is adopted after one read (#1112)", async () => {
    for (const reply of [{ status: 200, text: READABLE_PLAYLIST }, { status: 503, text: "" }]) {
        const r = await rig();
        const held = holdPlaylist(r);
        await stallOnDirectPlay(r, reply, LOWERED_HLS);
        assert.deepEqual(transportCalls(r), [], "Direct Play plays on while the playlist is read");
        held.release();
        await r.h.clock.advance(0);
        const reads = playlistReads(r);
        assert.equal(reads.length, 1);
        assert.deepEqual(transportCalls(r), ["close", `open ${r.h.fake.origin}/api/v2${reads[0]}`], "AVPlay opens the address the check read");
        await finishOpen(r);
        assert.equal(pill(r)?.kind, "undo");
        assert.equal(qualityChanges(r).length, 1);
        r.controller.destroy();
    }
});

test("a restore that comes back as another stream AVPlay can read is adopted (#1112)", async () => {
    const r = await rig();
    const remux = advertised({ delivery: "server_remux_hls", protocol: "hls", container: "mpegts", url: (id) => `/api/v2/stream/${id}/remux.m3u8?st=signed` });
    await stallOnDirectPlay(r, (path) => ({ status: 200, text: path.includes("remux") ? READABLE_PLAYLIST : UNREADABLE_PLAYLIST }), LOWERED_HLS, remux);
    assert.equal(qualityChanges(r).length, 2);
    assert.equal(transportCalls(r).length, 2);
    assert.match(transportCalls(r)[1] ?? "", /^open .*remux\.m3u8/);
    await finishOpen(r);
    assert.equal(last(r).phase, "playing");
    r.controller.destroy();
});

test("a second lowering AVPlay cannot read goes back to the first one's quality, not the source's (#1112)", async () => {
    const r = await rig();
    const smaller = advertised({ effectiveFileId: "43", recipeKbps: STEP_DOWN_KBPS });
    r.h.fake.streamPlaylist = { status: 200, text: UNREADABLE_PLAYLIST };
    r.server.next.push(advertised(), smaller, advertised({ ...LOWERED_HLS, recipeKbps: 3000 }), smaller);
    await playPastGrace(r);
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    await finishOpen(r);
    // The undo pill leaves and the new plan's own grace passes.
    await r.h.clock.advance(20_000);
    r.avplay.calls.length = 0;
    r.avplay.listener?.onbufferingstart();
    await r.h.clock.advance(6000);
    const changes = qualityChanges(r);
    assert.equal(changes.length, 3);
    assert.equal(changes[1]?.bandwidth_estimate_kbps, 3920);
    assert.equal(changes[2]?.learned_limit, "clear");
    assert.equal(changes[2]?.bandwidth_estimate_kbps, STEP_DOWN_KBPS);
    assert.equal(Object.hasOwn(changes[2] ?? {}, "bandwidth_estimate_source"), false);
    assert.deepEqual(transportCalls(r), []);
    r.controller.destroy();
});

test("Restore quality that AVPlay cannot read fails as a viewer's pick does and asks once, whatever the server advertises (#1112)", async () => {
    for (const serverFeatures of [[...BASE_FEATURES, FEATURE], BASE_FEATURES]) {
        const r = await rig();
        const source: PlanShape = { availableQualities: LADDER, serverFeatures };
        const unreadable: PlanShape = { ...LOWERED_HLS, serverFeatures };
        r.h.fake.streamPlaylist = { status: 200, text: UNREADABLE_PLAYLIST };
        r.server.next.push(source, { ...source, effectiveFileId: "43", recipeKbps: STEP_DOWN_KBPS }, unreadable, unreadable);
        await playPastGrace(r);
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6000);
        await finishOpen(r);
        r.avplay.calls.length = 0;
        r.controller.selectBufferingPrimary();
        await r.h.clock.advance(0);
        assert.equal(qualityChanges(r).length, 2, "the restore is not followed by a rollback");
        assert.equal(qualityChanges(r)[1]?.learned_limit, serverFeatures.includes(FEATURE) ? "clear" : undefined);
        assert.equal(notice(r), undefined, "a restore never says the quality cannot be lowered");
        assertUnreadableFailure(r);
        r.controller.destroy();
    }
});

test("a stall that outlasts a lowering AVPlay could not read stays Stalled past the 60 s rearm (#1112)", async () => {
    const r = await rig();
    await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS);
    await r.h.clock.advance(10_000);
    for (let second = 0; second < 70; second++) {
        const view = last(r);
        assert.equal(view.phase === "playing" && view.hud?.stats.stream.find((row) => row.label === "Playback status")?.value, "Stalled", `${second} s`);
        await r.h.clock.advance(1000);
    }
    r.controller.destroy();
});

test("a lowering that is not HLS gets its media token only when it opens (#1112)", async () => {
    for (const fails of [false, true]) {
        const r = await rig();
        r.server.next.push(advertised(), advertised({ recipeKbps: STEP_DOWN_KBPS }));
        await playPastGrace(r);
        r.avplay.calls.length = 0;
        const { session: signedIn } = r.h.core;
        const read = signedIn.mediaToken.bind(signedIn);
        const closedBefore: boolean[] = [];
        signedIn.mediaToken = (signal) => {
            closedBefore.push(r.avplay.calls.includes("close"));
            return fails ? Promise.reject(new Error("no credential")) : read(signal);
        };
        r.avplay.listener?.onbufferingstart();
        await r.h.clock.advance(6000);
        assert.deepEqual(closedBefore, [true], "asked for once, by the open that follows the close");
        if (fails) assert.equal(r.controller.incidentTrace()?.first?.stage, "media_token");
        else await finishOpen(r);
        r.controller.destroy();
    }
});

test("leaving while a lowering's playlist is read neither restores nor opens anything (#1112)", async () => {
    for (const playlist of [UNREADABLE_PLAYLIST, READABLE_PLAYLIST]) {
        const r = await rig();
        const held = holdPlaylist(r);
        await stallOnDirectPlay(r, playlist, LOWERED_HLS);
        r.controller.back();
        held.release();
        await r.h.clock.advance(0);
        assert.equal(qualityChanges(r).length, 1);
        assert.equal(transportCalls(r).some((call) => call.startsWith("open ")), false);
        assert.equal(last(r).phase, "closed");
        r.controller.destroy();
    }
});

test("Direct Play that fails while a lowering's playlist is read is recovered, not left frozen (#1112)", async () => {
    const r = await rig();
    const held = holdPlaylist(r);
    await stallOnDirectPlay(r, UNREADABLE_PLAYLIST, LOWERED_HLS);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    held.release();
    await r.h.clock.advance(0);
    const recovery = bodies(r, "/replan").at(-1);
    assert.equal(recovery?.operation, "failure_recovery");
    await finishOpen(r);
    assert.equal(last(r).phase, "playing");
    r.controller.destroy();
});
