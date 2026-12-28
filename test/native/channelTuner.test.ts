import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeLiveTVChannelPage, decodeProgram } from "../../src/contracts/v2/liveTV.ts";
import { ChannelTuner, type TuneState } from "../../src/player/channelTuner.ts";
import { AudiobookSleepTimer } from "../../src/player/audiobookSleepTimer.ts";
import { PlaybackController, type ChannelVisit, type PlaybackView } from "../../src/player/controller.ts";
import { OnNow } from "../../src/ui/liveTVOnNow.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { fixture, problem, type Reply } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";

const channel = decodeLiveTVChannelPage(fixture("tv_channels_list")).items[0]!;
const path = "/tv/channels/ch-000/tune";
const tune = fixture("tv_tune_on_air");
const onAir = (id: string, duration = 10000) => ({
    status: 200, body: { ...tune, media_item_id: "movie-1", file_id: "42", start_position_seconds: 12.5,
        program: { ...tune.program as object, id },
        slot_end_at: new Date(Date.parse(String(tune.server_time)) + duration).toISOString() },
});

async function rig(selectProfile = true) {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    if (selectProfile) h.core.profiles.select(profiles[0]!);
    const states: TuneState[] = [];
    const tuner = new ChannelTuner(h.core.session, h.clock, state => states.push(state));
    const reads = () => h.fake.requests.filter(r => r.path === path);
    return { ...h, tuner, states, profiles, reads };
}

const station = "/tv/on-now?channel_id=ch-000&upcoming=5";
const watch = "/watch/episode%3A2";
const scoped = watch + "?file_id=43";
const at = (ms: number) => new Date(Date.parse(String(tune.server_time)) + ms).toISOString();
const first = { ...tune.program as object, id: "a", media_item_id: "movie-1", end_at: at(10000) };
const following = { ...first, id: "b", media_item_id: "episode:2", start_at: at(10000), end_at: at(70000) };
const second = { status: 200, body: {
    ...tune, program: following, media_item_id: "episode:2", file_id: "43", server_time: at(10400),
    start_position_seconds: 0.4, slot_end_at: at(70000),
} };
function listing(next: object | null = following) {
    const page = fixture("tv_on_now_channel");
    const row = (page.items as object[])[0];
    return { status: 200, body: { ...page, server_time: at(0), items: [
        { ...row, now: { program: first }, next: next ? { program: next } : undefined, upcoming: undefined },
    ] } };
}

async function programmes(nextTune: Reply = second) {
    const h = await rig();
    const { fake, core, clock, states, tuner } = h;
    const schedule = new OnNow(core.session, clock, () => assert.fail(), () => assert.fail());
    const playback = new FakePlayback(fake);
    playback.items.set("episode:2", ["43"]);
    const detail = { content_id: "episode:2", type: "episode", title: "Landfall", series_title: "Voyage",
        season_number: 2, episode_number: 5, effective_subtitle_mode: "off",
        versions: [{ file_id: "43", audio_tracks: playback.file("43").audio,
            chapters: [{ index: 0, title: "Opening", start_seconds: 3, end_seconds: 20 }] }] };
    const avplay = new FakeAVPlay();
    let seed = 0;
    const views: PlaybackView[] = [];
    const visit: ChannelVisit = { pause: undefined, aspect: "Fit", sleepTimer: new AudiobookSleepTimer(clock, () => {}) };
    const start = () => {
        const airing = states.at(-1);
        assert.ok(airing?.kind === "scheduled");
        const controller = new PlaybackController({
            channel: visit, session: core.session, avplay, clock, randomBytes: bytes => bytes.fill(++seed),
            device: { model: "TV", appVersion: "0.1.0" },
            exits: { onBack: () => assert.fail(), onEnd: () => tuner.ended(airing), onError: () => assert.fail() },
        });
        controller.subscribe(view => views.push(view));
        controller.play(airing.request);
        return controller;
    };
    const play = async () => {
        const controller = start();
        await settle();
        avplay.finishPrepare();
        await settle();
        if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
        await settle();
        assert.equal(views.at(-1)?.phase, "playing");
        return controller;
    };
    const watchPaths = () => fake.requests.filter(r => r.path.startsWith(watch)).map(r => r.path);
    const observe = (reply: Reply = { status: 200, body: detail }) => {
        fake.script(station, listing());
        fake.script(watch, reply);
        return schedule.watch(channel.id, tuner.prepareNext);
    };
    fake.script(path, onAir("a"), nextTune);
    fake.script(scoped, { status: 200, body: detail });
    tuner.start(channel);
    await settle();
    return { ...h, playback, detail, avplay, views, start, play, watchPaths, observe };
}

test("the next programme moves one Watch read eight seconds ahead of the boundary and still waits for tune", async () => {
    const { tuner, fake, clock, reads, playback, avplay, views, play, watchPaths, observe } = await programmes();
    const current = await play();
    const stop = observe();
    await clock.advance(1999);
    assert.deepEqual(watchPaths(), []);
    await clock.advance(1);
    const before = watchPaths();
    const held = fake.hold(path);
    await clock.advance(8399);
    assert.equal(reads().length, 1);
    await clock.advance(1);
    assert.equal(reads().length, 2);
    assert.equal(playback.sessions.size, 1);
    assert.equal(avplay.pendingPrepares, 0);
    held.release();
    await settle();
    current.destroy();
    const next = await play();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.deepEqual([view.title, view.seriesTitle, view.seasonNumber, view.episodeNumber], ["Landfall", "Voyage", 2, 5]);
    assert.deepEqual(view.hud?.chapters, [{ title: "Opening", seconds: 3 }]);
    assert.deepEqual({ before, after: watchPaths().slice(before.length) }, { before: [watch], after: [] });
    assert.equal(fake.requests.find(r => r.path === watch)?.headers["x-profile-id"], "p-owner");
    assert.deepEqual([...playback.sessions.values()].map(s => [s.effectiveFileId, !!s.receipt]), [["42", true], ["43", false]]);
    next.destroy();
    stop();
    tuner.stop();
});

for (const pending of ["progress", "start"]) test(`a handoff waits for the old session while its ${pending} is in flight`, async () => {
    const { tuner, fake, clock, playback, avplay, start, play } = await programmes();
    const first = pending === "progress" ? await play() : undefined;
    const hold = fake.hold(first ? `/playback/${[...playback.sessions.keys()][0]}/progress` : "/playback/start");
    const current = first ?? start();
    await clock.advance(10400);
    assert.equal(fake.heldReplies, 1);
    current.destroy();
    const next = start();
    await settle();
    assert.equal(playback.sessions.size, 1);
    assert.equal(avplay.pendingPrepares, 0);
    hold.release();
    await settle();
    assert.deepEqual(fake.requests.filter(r => r.method === "DELETE" || r.path === "/playback/start").map(r => r.method),
        ["POST", "DELETE", "POST"]);
    assert.equal(avplay.pendingPrepares, 1);
    next.destroy();
    tuner.stop();
});

for (const miss of ["another airing", "retimed", "unlisted", "wrong item", "missing file", "invalid tracks", "multiple versions", "failed", "unfinished"] as const) {
    test(`a Watch preload for ${miss} falls back to the tuned file without delaying playback`, async () => {
        const program = { ...following, ...(miss === "another airing" && { id: "c" }),
            ...(miss === "retimed" && { start_at: at(9999) }), ...(miss === "unlisted" && { listing: "none" }) };
        const { tuner, fake, clock, detail, views, play, watchPaths, observe } = await programmes({ ...second, body: { ...second.body, program } });
        const file = detail.versions[0]!;
        const other = { ...file, file_id: "44" };
        const body = { ...detail, title: "Stale",
            ...(miss === "wrong item" && { content_id: "episode:3" }),
            ...(miss === "missing file" && { versions: [other] }),
            ...(miss === "invalid tracks" && { versions: [{ ...file, subtitle_tracks: 1 }] }),
            ...(miss === "multiple versions" && { versions: [file, other] }),
        };
        const held = miss === "unfinished" ? fake.hold(watch, true) : undefined;
        const stop = observe(miss === "failed" ? problem(503, "unavailable", "private") : { status: 200, body });
        await clock.advance(10400);
        assert.deepEqual(watchPaths(), [watch]);
        const next = await play();
        assert.deepEqual(watchPaths(), [watch, scoped]);
        const view = views.at(-1);
        assert.ok(view?.phase === "playing" && view.title === "Landfall");
        held?.release();
        await settle();
        assert.deepEqual(watchPaths(), [watch, scoped]);
        next.destroy();
        stop();
        tuner.stop();
    });
}

test("a late listing inside the preparation window starts once, but a listing at the boundary is too late", async () => {
    for (const delay of [9999, 10000]) {
        const { tuner, fake, clock, observe, watchPaths } = await programmes();
        const held = fake.hold(station);
        const stop = observe();
        await clock.advance(delay);
        held.release();
        await settle();
        stop();
        const again = observe();
        await clock.advance(401);
        assert.deepEqual(watchPaths(), delay === 9999 ? [watch] : []);
        again();
        tuner.stop();
    }
});

test("a fresh listing replaces a stale Watch read once and cancels it when the slot disappears", async () => {
    const { tuner, fake, clock, reads } = await programmes();
    const replacement = "/watch/episode%3A3";
    const stale = fake.hold(watch);
    const fresh = fake.hold(replacement);
    await clock.advance(3000);
    const cached = decodeProgram(following);
    tuner.prepareNext(cached);
    await settle();
    assert.equal(fake.heldReplies, 1);
    const revised = { ...cached, id: "c", mediaItemId: "episode:3" };
    tuner.prepareNext(revised);
    tuner.prepareNext({ ...revised, title: "Updated" });
    await settle();
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/watch/")).map(r => r.path), [watch, replacement]);
    assert.equal(fake.heldReplies, 1);
    tuner.prepareNext(undefined);
    await settle();
    assert.equal(fake.heldReplies, 0);
    assert.equal(reads().length, 1);
    stale.release();
    fresh.release();
    tuner.stop();
});

test("a listing for the following slot during tune slack keeps the prepared handoff", async () => {
    const { tuner, clock, observe, watchPaths, play } = await programmes();
    const stop = observe();
    await clock.advance(10000);
    tuner.prepareNext(decodeProgram({ ...following, id: "c", media_item_id: "episode:3", start_at: at(70000), end_at: at(90000) }));
    await clock.advance(400);
    const next = await play();
    assert.deepEqual(watchPaths(), [watch]);
    next.destroy();
    stop();
    tuner.stop();
});

test("gaps, repeats, missing or unlisted programmes, other stations, live channels and absent Profiles never prepare a file", async () => {
    for (const next of [null, { start_at: at(10001) }, { id: "a" }, { media_item_id: "movie-1" },
        { media_item_id: undefined }, { listing: "none" }, { channel_id: "elsewhere" }, "live", "no profile"] as const) {
        const { tuner, fake, clock, core, reads } = await rig(next !== "no profile");
        const schedule = new OnNow(core.session, clock, () => assert.fail(), () => assert.fail());
        const live = { status: 200, body: { status: "session_required", mode: "live", server_time: at(0), lineup_revision: "one" } };
        fake.script(path, next === "live" ? live : onAir("a"), second);
        fake.script(station, listing(next === null ? null : typeof next === "string" ? following : { ...following, ...next }));
        tuner.start(next === "live" ? { ...channel, mode: "live" } : channel);
        await settle();
        const stop = schedule.watch(channel.id, tuner.prepareNext);
        await clock.advance(10400);
        assert.deepEqual(fake.paths().filter(p => p.startsWith("GET /watch/")), []);
        assert.equal(reads().length, next === "live" ? 1 : 2);
        stop();
        tuner.stop();
    }
});

for (const how of ["stop", "switch", "Profile"] as const) test(`${how} aborts an in-flight Watch read and retires the scheduled tune`, async () => {
    const { tuner, fake, clock, core, profiles, reads, observe, watchPaths } = await programmes();
    const held = fake.hold(watch);
    const stop = observe();
    await clock.advance(2000);
    assert.equal(fake.heldReplies, 1);
    if (how === "switch") tuner.start({ ...channel, id: "ch-001", unplayable: "offline" });
    else if (how === "Profile") core.profiles.select(profiles[1]!);
    else tuner.stop();
    await settle();
    assert.equal(fake.heldReplies, 0);
    held.release();
    stop();
    await clock.advance(30000);
    assert.equal(reads().length, 1);
    assert.deepEqual(watchPaths(), [watch]);
    tuner.stop();
});

test("returning to the channel after stop cannot reuse its settled Watch read for the same airing", async () => {
    const { tuner, clock, observe, watchPaths, play } = await programmes();
    const stop = observe();
    await clock.advance(2000);
    assert.deepEqual(watchPaths(), [watch]);
    stop();
    tuner.stop();
    await clock.advance(8400);
    tuner.start(channel);
    await settle();
    const next = await play();
    assert.deepEqual(watchPaths(), [watch, scoped]);
    next.destroy();
    tuner.stop();
});

test("Auto resolves preloaded Japanese subtitles against the audio selected by the start plan", async () => {
    for (const audio of [0, 1]) {
        const { tuner, clock, playback, observe, detail, watchPaths, play } = await programmes();
        playback.automaticAudioIndex = audio;
        const stop = observe({ status: 200, body: { ...detail, effective_subtitle_mode: "auto", effective_subtitle_language: "ja" } });
        await clock.advance(10400);
        const next = await play();
        assert.deepEqual(watchPaths(), [watch]);
        assert.deepEqual([...playback.sessions.values()].map(s => s.subtitle), [audio === 0 ? undefined : 1]);
        next.destroy();
        stop();
        tuner.stop();
    }
});

for (const offAir of [false, true]) test(`a tune that ${offAir ? "reports a gap" : "fails with 503"} cancels the pending Watch read before retrying`, async () => {
    const failure = problem(503, "unavailable", "private");
    const gap = { status: 200, body: { ...fixture("tv_tune_unavailable"), retry_after_seconds: 2 } };
    const { tuner, fake, clock, reads, states, observe, watchPaths, play } = await programmes(offAir ? gap : failure);
    if (!offAir) fake.script(path, failure);
    fake.script(path, second);
    const held = fake.hold(watch);
    const stop = observe();
    await clock.advance(2000);
    assert.equal(fake.heldReplies, 1);
    await clock.advance(8400);
    if (!offAir) await clock.advance(1000);
    assert.equal(reads().length, offAir ? 2 : 3);
    assert.equal(states.at(-1)?.kind, offAir ? "offAir" : "scheduled");
    assert.equal(fake.heldReplies, 0);
    held.release();
    await clock.advance(2000);
    const next = await play();
    assert.deepEqual(watchPaths(), [watch, scoped]);
    next.destroy();
    stop();
    tuner.stop();
});

test("a settled read cannot authorize playback after tune refuses the station", async () => {
    const { tuner, clock, states, observe, watchPaths, playback } = await programmes(problem(403, "forbidden", "private"));
    const stop = observe();
    await clock.advance(10400);
    assert.deepEqual(watchPaths(), [watch]);
    assert.deepEqual(states.map(s => s.kind), ["tuning", "scheduled", "gone"]);
    assert.equal(playback.sessions.size, 0);
    stop();
    tuner.stop();
});

test("abandoning a transient scheduled start cancels its retry and leaves no stale failure", async () => {
    const { tuner, fake, clock, start, views } = await programmes();
    fake.script("/playback/start", problem(503, "unavailable", "private"));
    const controller = start();
    await settle();
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 1);
    controller.destroy();
    await clock.advance(60000);
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 1);
    assert.equal(views.some(view => view.phase === "error"), false);
    tuner.stop();
});

test("an abandoned start and its DELETE share one deadline, even with a superseded waiter", async () => {
    const { tuner, fake, clock, playback, start, views } = await programmes();
    const post = fake.hold("/playback/start");
    const first = start();
    await settle();
    const id = [...playback.sessions.keys()][0]!;
    const stop = fake.hold(`/playback/${id}`);
    const writes = () => fake.paths().filter(p => p === "POST /playback/start" || p.startsWith("DELETE /playback/"));
    first.destroy();
    const skipped = start();
    await clock.advance(5000);
    skipped.destroy();
    playback.next.push({ terminal: "stream_limit_reached" });
    const current = start();
    await clock.advance(5000);
    assert.deepEqual(writes(), ["POST /playback/start"]);
    post.release();
    await clock.advance(4999);
    assert.equal(fake.heldReplies, 1);
    assert.deepEqual(writes(), ["POST /playback/start", `DELETE /playback/${id}`]);
    await clock.advance(1);
    assert.deepEqual(writes(), ["POST /playback/start", `DELETE /playback/${id}`, "POST /playback/start"]);
    assert.equal(fake.heldReplies, 0);
    const view = views.at(-1);
    assert.ok(view?.phase === "error" && view.error.kind === "terminal");
    assert.equal(view.error.reason, "stream_limit_reached");
    stop.release();
    current.destroy();
    tuner.stop();
});

for (const refused of [false, true]) test(`a late abandoned START ${refused ? "refusal stays silent" : "allocation is stopped once"} after the release deadline`, async () => {
    const { tuner, fake, clock, playback, start, views, avplay } = await programmes();
    if (refused) playback.next.push({ terminal: "stream_limit_reached" });
    // Simulate a complete response delivered even after the HTTP timeout.
    const held = fake.hold("/playback/start", true);
    const first = start();
    await settle();
    first.destroy();
    const current = start();
    await clock.advance(14999);
    assert.equal(fake.requests.filter(r => r.path === "/playback/start").length, 1);
    await clock.advance(1);
    assert.equal(avplay.pendingPrepares, 1);
    assert.equal(fake.heldReplies, 1);
    held.release();
    await settle();
    const id = [...playback.sessions.keys()][0];
    assert.deepEqual(fake.paths().filter(p => p.startsWith("DELETE /playback/")), refused ? [] : [`DELETE /playback/${id}`]);
    assert.equal(avplay.pendingPrepares, 1);
    assert.equal(views.some(view => view.phase === "error"), false);
    current.destroy();
    tuner.stop();
});

test("switching during a scheduled Retry-After frees the next start immediately", async () => {
    const { tuner, fake, clock, start, views } = await programmes();
    fake.script("/playback/start", problem(503, "unavailable", "private", { "Retry-After": "60" }));
    const old = start();
    await settle();
    old.destroy();
    const current = start();
    await settle();
    const starts = () => fake.requests.filter(r => r.path === "/playback/start");
    assert.equal(starts().length, 2);
    assert.notEqual(starts()[0]?.body?.playback_attempt_id, starts()[1]?.body?.playback_attempt_id);
    assert.equal(views.some(view => view.phase === "error"), false);
    current.destroy();
    tuner.stop();
    await clock.advance(60000);
    assert.equal(starts().length, 2);
});

test("a held channel stop admits the next tune at the fifteen-second release bound", async () => {
    const { tuner, fake, clock, playback, start, play } = await programmes();
    const first = await play();
    const sessionId = [...playback.sessions.keys()][0]!;
    const held = fake.hold(`/playback/${sessionId}`);
    first.destroy();
    const next = start();
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 1);
    await clock.advance(14999);
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 1);
    await clock.advance(1);
    await settle();
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 2);
    next.destroy();
    held.release();
    tuner.stop();
});

test("a channel leaving during prepare waits for the allocated session stop", async () => {
    const { tuner, fake, clock, playback, start } = await programmes();
    const first = start();
    await settle();
    const sessionId = [...playback.sessions.keys()][0];
    assert.ok(sessionId !== undefined);
    const held = fake.hold(`/playback/${sessionId}`);
    first.destroy();
    const next = start();
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 1);
    held.release();
    await settle();
    assert.equal(fake.requests.filter(request => request.path === "/playback/start").length, 2);
    next.destroy();
    await clock.advance(0);
    tuner.stop();
});

test("a natural end, repeated late callbacks and the slot timer release the outgoing session once", async () => {
    const { tuner, avplay, fake, clock, playback, start, play, views } = await programmes();
    const current = await play();
    const listener = avplay.listener!;
    const id = [...playback.sessions.keys()][0]!;
    const held = fake.hold(`/playback/${id}`);
    listener.onstreamcompleted();
    await clock.advance(10400);
    current.destroy();
    const next = start();
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.equal(playback.sessions.size, 1);
    held.release();
    await settle();
    listener.onstreamcompleted();
    listener.onerror("PLAYER_ERROR_CONNECTION_FAILED");
    await settle();
    assert.deepEqual(fake.paths().filter(p => p === "POST /playback/start" || p.startsWith("DELETE /playback/")),
        ["POST /playback/start", `DELETE /playback/${id}`, "POST /playback/start"]);
    assert.deepEqual([...playback.sessions.values()].map(s => [s.effectiveFileId, !!s.receipt]), [["42", true], ["43", false]]);
    assert.equal(views.some(view => view.phase === "error"), false);
    next.destroy();
    tuner.stop();
});

test("changing Profile cancels both the held release and its queued start", async () => {
    const { tuner, fake, core, profiles, clock, playback, start, play } = await programmes();
    const current = await play();
    const id = [...playback.sessions.keys()][0]!;
    const held = fake.hold(`/playback/${id}`);
    current.destroy();
    const next = start();
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.select(profiles[1]!);
    await settle();
    assert.equal(fake.heldReplies, 0);
    held.release();
    await clock.advance(30000);
    assert.deepEqual(fake.paths().filter(p => p === "POST /playback/start" || p.startsWith("DELETE /playback/")),
        ["POST /playback/start", `DELETE /playback/${id}`]);
    next.destroy();
    tuner.stop();
});

test("a channel advances once by the server clock, keeps the same airing and ignores a stale file end", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a"), onAir("a", 0), onAir("b"));
    tuner.start(channel);
    await settle();
    const first = states.at(-1);
    assert.ok(first?.kind === "scheduled");
    await clock.advance(10399);
    assert.equal(reads().length, 1);
    await clock.advance(1);
    assert.equal(reads().length, 2);
    assert.equal(states.at(-1), first);
    await clock.advance(999);
    assert.equal(reads().length, 2);
    await clock.advance(1);
    const next = states.at(-1);
    assert.ok(next?.kind === "scheduled");
    assert.notEqual(next, first);
    tuner.ended(first);
    assert.equal(states.at(-1), next);
    assert.equal(reads().length, 3);
    assert.ok(reads().every(r => r.method === "POST" && r.headers["x-profile-id"] === "p-owner"));
    tuner.stop();
    await clock.advance(30000);
    assert.equal(reads().length, 3);
});

test("a file that ends early waits for the next programme even when the same slot comes back", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a"), onAir("a"), onAir("b"));
    tuner.start(channel);
    await settle();
    const first = states.at(-1);
    assert.ok(first?.kind === "scheduled");
    tuner.ended(first);
    assert.equal(states.at(-1)?.kind, "between");
    await clock.advance(10400);
    assert.equal(states.at(-1)?.kind, "between");
    assert.equal(reads().length, 2);
    await clock.advance(10400);
    assert.equal(states.filter(s => s.kind === "scheduled").length, 2);
    tuner.stop();
});

test("a late answer after a Profile change cannot start playback or schedule another tune", async () => {
    const { tuner, states, fake, reads, clock, profiles, core } = await rig();
    fake.script(path, onAir("a"));
    const held = fake.hold(path, true);
    tuner.start(channel);
    await settle();
    core.profiles.select(profiles[1]!);
    held.release();
    await clock.advance(60000);
    assert.deepEqual(states.map(s => s.kind), ["tuning"]);
    assert.equal(reads().length, 1);
});

test("the normal playback start pins the scheduled file, includes startup time and leaves library progress alone", async () => {
    const { tuner, states, fake, clock, core } = await rig();
    fake.script(path, onAir("a"));
    new FakePlayback(fake);
    tuner.start(channel);
    await settle();
    const play = states.at(-1);
    assert.ok(play?.kind === "scheduled");
    const avplay = new FakeAVPlay();
    let seed = 0;
    const controller = new PlaybackController({
        session: core.session, avplay, clock, randomBytes: bytes => bytes.fill(++seed),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: { onBack: () => assert.fail(), onEnd: () => tuner.ended(play), onError: () => assert.fail() },
    });
    const held = fake.hold("/playback/capabilities");
    controller.play(play.request);
    await clock.advance(1250);
    held.release();
    await settle();
    const start = fake.requests.filter(r => r.path === "/playback/start");
    assert.equal(start.length, 1);
    assert.equal(start[0]!.body?.file_id, "42");
    assert.equal(start[0]!.body?.start_position, 13.75);
    assert.equal(start[0]!.body?.allow_alternate_versions, false);
    assert.equal(start[0]!.body?.origin, "tv");
    assert.equal(start[0]!.body?.progress_persistence, "client");
    avplay.finishPrepare();
    await settle();
    if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
    await settle();
    controller.seekToSeconds(300);
    assert.equal(avplay.calls.at(-1), "seekTo 13750");
    avplay.finishSeek();
    await settle();
    avplay.tick(20000);
    avplay.listener!.onstreamcompleted();
    await settle();
    assert.equal(states.at(-1)?.kind, "between");
    assert.equal(fake.requests.filter(r => /on-deck|next-episode|next-up/.test(r.path)).length, 0);
    assert.equal(fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 1);
    controller.destroy();
    tuner.stop();
});

test("only a valid session_required for a live selection hands off to live playback", async () => {
    const { tuner, states, fake, reads } = await rig();
    const live = { ...channel, mode: "live" as const };
    const ready = { status: 200, body: { status: "session_required", mode: "live", server_time: tune.server_time, lineup_revision: "rev" } };
    fake.script(path, ready, onAir("a"), ready);
    tuner.start(channel);
    await settle();
    tuner.start(live);
    await settle();
    assert.deepEqual(states.map(s => s.kind), ["tuning", "gone", "tuning", "gone"]);
    tuner.start(live);
    await settle();
    assert.equal(states.at(-1)?.kind, "live");
    assert.equal(reads().length, 3);
    tuner.stop();
});

test("off-air retry respects the server delay, network errors back off, and removed channels stop polling", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    const gap = fixture("tv_tune_unavailable");
    fake.script(path, { status: 200, body: { ...gap, retry_after_seconds: 4 } },
        problem(400, "other", "private"), problem(400, "other", "private"), problem(404, "not_found", "private"));
    tuner.start(channel);
    await clock.advance(3999);
    assert.equal(states.at(-1)?.kind, "offAir");
    assert.equal(reads().length, 1);
    await clock.advance(1);
    assert.equal(states.at(-1)?.kind, "unreachable");
    await clock.advance(1999);
    assert.equal(reads().length, 2);
    await clock.advance(1);
    await clock.advance(4999);
    assert.equal(reads().length, 3);
    await clock.advance(1);
    assert.equal(states.at(-1)?.kind, "gone");
    await clock.advance(300000);
    assert.equal(reads().length, 4);
    assert.doesNotMatch(JSON.stringify(states), /private/);
    tuner.stop();
});

test("a tune refused at a stream limit is final and does not use server text", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    const denied = problem(409, "tv_stream_limit_reached", "private");
    fake.script(path, { ...denied, body: { ...denied.body as object, errors: [{ location: "path.channel_id", code: "account" }] } });
    tuner.start({ ...channel, mode: "live" });
    await clock.advance(60000);
    assert.deepEqual(states.at(-1), { kind: "refused", message: "tv.live.refused.limit.account" });
    assert.equal(reads().length, 1);
    tuner.stop();
});
