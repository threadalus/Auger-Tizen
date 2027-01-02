import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeLiveTVChannelPage, decodeProgram } from "../../src/contracts/v2/liveTV.ts";
import { ChannelTuner, type TuneState } from "../../src/player/channelTuner.ts";
import { AudiobookSleepTimer } from "../../src/player/audiobookSleepTimer.ts";
import { PlaybackController, type ChannelVisit, type PlaybackView, type PlayRequest } from "../../src/player/controller.ts";
import { PlayerSettingsFlusher, sessionPlayerSettingsTransport } from "../../src/player/playerSettingsFlusher.ts";
import { StartupSettingsCache } from "../../src/player/startupSettings.ts";
import { OnNow } from "../../src/ui/liveTVOnNow.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { fixture, problem, type Reply } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";
import { settle } from "./support/clock.ts";

const channel = decodeLiveTVChannelPage(fixture("tv_channels_list")).items[0]!;
const path = "/tv/channels/ch-000/tune";
const tune = fixture("tv_tune_on_air");
const onAir = (id: string, duration = 10000, position = 12.5) => ({
    status: 200, body: { ...tune, media_item_id: "movie-1", file_id: "42", start_position_seconds: position,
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
function listing(next: object | null = following, current: object = first) {
    const page = fixture("tv_on_now_channel");
    const row = (page.items as object[])[0];
    return { status: 200, body: { ...page, server_time: at(current === first ? 0 : 10000), items: [
        { ...row, now: { program: current }, next: next ? { program: next } : undefined, upcoming: undefined },
    ] } };
}

async function programmes(nextTune: Reply = second, duration = 10000) {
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
    const settingsFlusher = new PlayerSettingsFlusher(sessionPlayerSettingsTransport(core.session), clock);
    const startupSettings = new StartupSettingsCache(clock, () => core.session.activeProfile?.id ?? "", settingsFlusher);
    const start = (tvResume?: PlayRequest["tvResume"]) => {
        const airing = states.at(-1);
        assert.ok(airing?.kind === "scheduled");
        const controller = new PlaybackController({
            channel: visit, session: core.session, settingsFlusher, startupSettings, avplay, clock, randomBytes: bytes => bytes.fill(++seed),
            device: { model: "TV", appVersion: "0.1.0" },
            exits: { onBack: () => assert.fail(), onEnd: (_, early) => tuner.ended(airing, early), onError: () => assert.fail() },
        });
        controller.subscribe(view => views.push(view));
        controller.play(tvResume ? { ...airing.request, tvResume } : airing.request);
        return controller;
    };
    const play = async (tvResume?: PlayRequest["tvResume"]) => {
        const controller = start(tvResume);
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
        fake.script(station, listing(), listing(null, following));
        fake.script(watch, reply);
        return schedule.watch(channel.id, tuner.prepareNext);
    };
    fake.script(path, onAir("a", duration), nextTune);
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
    assert.equal(fake.requests.filter(r => r.path === station).length, 2);
    assert.equal(playback.sessions.size, 1);
    assert.equal(avplay.pendingPrepares, 0);
    held.release();
    await settle();
    current.destroy();
    const next = await play();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.deepEqual([view.title, view.seriesTitle, view.seasonNumber, view.episodeNumber], ["Landfall", "Voyage", 2, 5]);
    assert.deepEqual(view.hud?.chapters, [{ index: 0, title: "Opening", seconds: 3 }]);
    assert.deepEqual({ before, after: watchPaths().slice(before.length) }, { before: [watch], after: [] });
    assert.equal(fake.requests.find(r => r.path === watch)?.headers["x-profile-id"], "p-owner");
    assert.deepEqual([...playback.sessions.values()].map(s => [s.effectiveFileId, !!s.receipt]), [["42", true], ["43", false]]);
    next.destroy();
    stop();
    tuner.stop();
});

test("restoring the same scheduled file keeps the prepared episode and chapters without another Watch read", async () => {
    const { tuner, clock, play, watchPaths, observe, views } = await programmes();
    const stop = observe();
    await clock.advance(10400);
    const current = await play();
    const resume = current.channelResume("b");
    assert.ok(resume);
    current.destroy();
    const restored = await play(resume);
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.equal(view.title, "Landfall");
    assert.deepEqual(view.hud?.chapters, [{ index: 0, title: "Opening", seconds: 3 }]);
    assert.deepEqual(watchPaths(), [watch]);
    restored.destroy();
    stop();
    tuner.stop();
});

test("a prepared multi-version programme ranks once and reads subtitles for the playing file", async () => {
    const { tuner, fake, clock, detail, playback, play, watchPaths, observe, views } = await programmes();
    playback.items.set("episode:2", ["43", "42"]);
    const high = { ...detail.versions[0], duration_seconds: 60, resolution: "2160p" };
    const low = { file_id: "42", duration_seconds: 63, resolution: "1080p", audio_tracks: playback.file("42").audio };
    const selected = watch + "?file_id=42";
    fake.script(qualityPath, quality);
    fake.script(selected, { status: 200, body: { ...detail, versions: [low], title: "Playing file" } });
    const stop = observe({ status: 200, body: { ...detail, versions: [high, low] } });
    await clock.advance(2000);
    assert.deepEqual(watchPaths(), [watch]);
    await clock.advance(8400);
    const next = await play();
    assert.deepEqual(watchPaths(), [watch, selected]);
    assert.deepEqual(fake.requests.filter(r => r.path === "/playback/start").map(r => [r.body?.file_id, r.body?.start_position]), [["42", 3.4]]);
    const view = views.at(-1);
    assert.ok(view?.phase === "playing" && view.title === "Playing file");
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
        fake.script(station, listing(next === null ? null : typeof next === "string" ? following : { ...following, ...next }), listing(null, following));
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

test("a scheduled programme uses its watch fallback without another read", async () => {
    const { tuner, clock, playback, observe, detail, watchPaths, play } = await programmes();
    playback.automaticAudioIndex = 1;
    const stop = observe({ status: 200, body: { ...detail, effective_subtitle_mode: "auto", effective_subtitle_language: "nl", effective_subtitle_fallback_language: "ja" } });
    await clock.advance(10400);
    const next = await play();
    assert.deepEqual(watchPaths(), [watch]);
    assert.deepEqual([...playback.sessions.values()].map(s => s.subtitle), [1]);
    next.destroy();
    stop();
    tuner.stop();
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
    avplay.tick(7200000);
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

for (const wait of ["offAir", "unreachable"] as const) test(`a guide change replaces the ${wait} retry with one immediate tune`, async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    const gap = { status: 200, body: { ...fixture("tv_tune_unavailable"), retry_after_seconds: 300 } };
    fake.script(path, wait === "offAir" ? gap : problem(400, "other", "private"), onAir("a", 360000));
    tuner.start(channel);
    await settle();
    assert.equal(states.at(-1)?.kind, wait);
    assert.equal(reads().length, 1);
    tuner.verify();
    await settle();
    assert.equal(reads().length, 2);
    assert.deepEqual(states.map(s => s.kind), ["tuning", wait, "scheduled"]);
    await clock.advance(300000);
    assert.equal(reads().length, 2);
    tuner.stop();
});

test("a guide change during a tune checks again once without starting a second copy", async () => {
    const { tuner, states, fake, reads } = await rig();
    const hold = fake.hold(path);
    fake.script(path, onAir("a"), onAir("a"), onAir("b"));
    tuner.start(channel);
    await settle();
    tuner.verify();
    tuner.verify();
    assert.equal(reads().length, 1);
    hold.release();
    await settle();
    assert.equal(reads().length, 2);
    assert.deepEqual(states.map(s => s.kind), ["tuning", "scheduled"]);
    tuner.verify();
    await settle();
    assert.deepEqual(states.map(s => s.kind === "scheduled" ? s.program.id : s.kind), ["tuning", "a", "b"]);
    tuner.stop();
});

test("a guide change during a failing tune checks again at once", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    const hold = fake.hold(path);
    fake.script(path, problem(400, "other", "private"), onAir("a", 360000));
    tuner.start(channel);
    await settle();
    tuner.verify();
    tuner.verify();
    assert.equal(reads().length, 1);
    hold.release();
    await settle();
    assert.equal(reads().length, 2);
    assert.deepEqual(states.map(s => s.kind), ["tuning", "scheduled"]);
    await clock.advance(300000);
    assert.equal(reads().length, 2);
    tuner.stop();
});

test("a guide change during every failing tune still waits between tunes", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, ...Array.from({ length: 4 }, () => problem(400, "other", "private")), onAir("a", 360000));
    const fail = async () => {
        tuner.verify();
        hold.release();
        hold = fake.hold(path);
        await settle();
    };
    let hold = fake.hold(path);
    tuner.start(channel);
    await settle();
    await fail();
    assert.equal(reads().length, 2);
    await fail();
    assert.equal(reads().length, 2);
    assert.equal(states.at(-1)?.kind, "unreachable");
    await clock.advance(5000);
    assert.equal(reads().length, 3);
    await fail();
    assert.equal(reads().length, 4);
    await fail();
    assert.equal(reads().length, 4);
    await clock.advance(5000);
    hold.release();
    await settle();
    assert.equal(reads().length, 5);
    assert.equal(states.at(-1)?.kind, "scheduled");
    tuner.stop();
});

test("a change of the TV clock in either direction rechecks the live point and the next deadline in place", async () => {
    const { tuner, states, fake, reads, clock, play } = await programmes(onAir("a", 300000, 44), 300000);
    const wall = clock.now.bind(clock);
    let shift = 0;
    clock.now = () => wall() + shift;
    fake.script(path, onAir("a", 5000, 73), onAir("b"));
    const current = await play();
    assert.equal(current.livePosition(), 12.5);
    for (const [jump, count, position] of [[60000, 2, 44], [-120000, 3, 73]] as const) {
        shift += jump;
        await clock.advance(30000);
        assert.equal(reads().length, count);
        assert.equal(current.livePosition(), position);
        assert.equal(states.length, 2);
        assert.equal(fake.requests.filter(r => r.path === "/playback/start").length, 1);
    }
    await clock.advance(5399);
    assert.equal(reads().length, 3);
    await clock.advance(1);
    assert.equal(reads().length, 4);
    assert.deepEqual(states.map(s => s.kind === "scheduled" ? s.program.id : s.kind), ["tuning", "a", "b"]);
    tuner.stop();
    current.destroy();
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

const qualityPath = "/settings/values/effective?keys=playback.preferred_quality&keys=playback.max_bitrate_kbps";
const watchPath = "/watch/movie-1?file_id=42";
const playingPath = "/watch/movie-1?file_id=43";
const quality = { status: 200, body: { items: [{ key: "playback.preferred_quality", value: "1080p" }] } };
const scheduled = { file_id: "42", resolution: "2160p", codec_video: "hevc", dolby_vision: "7", duration_seconds: 3600 };
const compatible = { file_id: "43", resolution: "1080p", codec_video: "h264", duration_seconds: 3595 };
const watchReply = (versions: object[], playback_variants?: object[]) => ({
    status: 200, body: { content_id: "movie-1", type: "movie", title: "Film", versions, playback_variants },
});

async function scheduledRig() {
    const h = await rig();
    const { tuner, states, fake, clock, core } = h;
    fake.script(path, onAir("a"), onAir("a"), onAir("b"));
    const server = new FakePlayback(fake);
    tuner.start(channel);
    await settle();
    const play = states.at(-1);
    assert.ok(play?.kind === "scheduled");
    const avplay = new FakeAVPlay();
    let seed = 0;
    const controller = new PlaybackController({
        session: core.session, avplay, clock, randomBytes: bytes => bytes.fill(++seed),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: { onBack: () => assert.fail(), onEnd: (reason, early) => { if (reason === "completed") tuner.ended(play, early); }, onError: () => assert.fail() },
    });
    const views: PlaybackView[] = [];
    controller.subscribe(view => views.push(view));
    const starts = () => fake.requests.filter(r => r.path === "/playback/start").map(r => r.body!);
    return { ...h, avplay, controller, play, server, starts, views };
}

test("a scheduled start applies the Profile quality within five seconds of the slot file and keeps the airing", async () => {
    const { fake, controller, clock, play, tuner, starts, reads, states } = await scheduledRig();
    fake.script(qualityPath, quality);
    fake.script(watchPath, watchReply([scheduled, compatible]));
    const held = fake.hold(watchPath);
    controller.play(play.request);
    await clock.advance(1250);
    held.release();
    await settle();
    assert.deepEqual(starts().map(b => [b.file_id, b.start_position, b.quality_preference]), [["43", 8.75, "1080p"]]);
    assert.ok(!Object.hasOwn(starts()[0]!, "allow_alternate_versions"));
    await clock.advance(9150);
    assert.equal(reads().length, 2);
    assert.equal(states.at(-1), play);
    const requests = fake.requests.filter(r => [qualityPath, watchPath, "/playback/start", playingPath].includes(r.path));
    assert.deepEqual(requests.map(r => r.path), [qualityPath, watchPath, "/playback/start", playingPath]);
    assert.ok(requests.every(r => r.headers["x-profile-id"] === "p-owner"));
    controller.destroy();
    tuner.stop();
});

for (const [reason, answer] of [
    ["six seconds longer", watchReply([scheduled, { ...compatible, duration_seconds: 3606 }])],
    ["six seconds shorter", watchReply([scheduled, { ...compatible, duration_seconds: 3594 }])],
    ["unknown length", watchReply([{ ...scheduled, duration_seconds: 0 }, compatible])],
    ["another edition", watchReply([scheduled, { ...compatible, edition_key: "extended" }])],
    ["another variant", watchReply([scheduled, compatible], [
        { edition_key: "cinema", parts: [{ part_index: 1, versions: [{ file_id: "42" }] }] },
        { edition_key: "extended", parts: [{ part_index: 1, versions: [{ file_id: "43" }] }] },
    ])],
    ["first of two parts", watchReply([scheduled, { ...compatible, presentation_part_index: 1, presentation_part_total: 2 }])],
    ["multipart variant", watchReply([scheduled, compatible], [
        { parts: [{ part_index: 1, versions: [{ file_id: "42" }] }] },
        { part_count: 2, parts: [{ part_index: 1, versions: [{ file_id: "43" }] }] },
    ])],
    ["failed details read", problem(403, "permission_denied", "private")],
    ["older Server", problem(404, "not_found", "private")],
] as const) test("keep the scheduled file with no qualifying alternative: " + reason, async () => {
    const { fake, controller, play, tuner, starts } = await scheduledRig();
    fake.script(qualityPath, quality);
    fake.script(watchPath, answer);
    controller.play(play.request);
    await settle();
    assert.deepEqual(starts().map(b => [b.file_id, b.start_position]), [["42", 12.5]]);
    assert.equal(fake.requests.filter(r => r.path === watchPath).length, 1);
    controller.destroy();
    tuner.stop();
});

test("a Profile change during the version read cancels the start", async () => {
    const { fake, controller, play, starts, core, profiles, clock, reads } = await scheduledRig();
    fake.script(watchPath, watchReply([compatible, scheduled]));
    const held = fake.hold(watchPath, true);
    controller.play(play.request);
    await settle();
    assert.equal(fake.requests.filter(r => r.path === watchPath).length, 1);
    core.profiles.select(profiles[1]!);
    held.release();
    await clock.advance(30000);
    assert.equal(reads().length, 1);
    assert.equal(starts().length, 0);
    controller.destroy();
});

test("closing a channel cancels its held version read before another Profile request", async () => {
    const { fake, controller, play, tuner, starts } = await scheduledRig();
    const held = fake.hold(watchPath);
    controller.play(play.request);
    await settle();
    assert.equal(fake.heldReplies, 1);
    tuner.stop();
    controller.destroy();
    await settle();
    assert.equal(fake.heldReplies, 0);
    held.release();
    await settle();
    assert.equal(starts().length, 0);
});

test("a missing quality setting on an older Server keeps the scheduled file without ranking", async () => {
    const { fake, controller, play, tuner, starts } = await scheduledRig();
    fake.script(qualityPath, problem(404, "not_found", "private"));
    fake.script(watchPath, watchReply([compatible, scheduled]));
    controller.play(play.request);
    await settle();
    assert.deepEqual(starts().map(b => [b.file_id, b.start_position, b.quality_preference]), [["42", 12.5, "auto"]]);
    assert.equal(fake.requests.filter(r => r.path === qualityPath).length, 1);
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/watch/") || r.path === "/playback/start").map(r => r.path),
        ["/playback/start", watchPath]);
    controller.destroy();
    tuner.stop();
});

test("a channel retries missing quality settings and reuses the next complete read", async () => {
    const { tuner, fake, play } = await programmes();
    new FakeSettings(fake).profile().set("playback.preferred_quality", "1080p");
    fake.script(qualityPath, problem(404, "not_found", "private"));
    const versions = watchReply([scheduled, compatible]);
    fake.script(watchPath, versions, versions, versions);
    for (let i = 0; i < 3; i++) {
        const current = await play();
        current.destroy();
        await settle();
    }
    assert.equal(fake.requests.filter(r => r.path === qualityPath).length, 2);
    assert.deepEqual(fake.requests.filter(r => r.path === "/playback/start").map(r => [r.body?.file_id, r.body?.quality_preference]),
        [["42", "auto"], ["43", "1080p"], ["43", "1080p"]]);
    tuner.stop();
});

test("if the picked file disappears, try the scheduled file once at its own live position", async () => {
    const { fake, controller, play, tuner, starts, clock, avplay } = await scheduledRig();
    fake.script(qualityPath, quality);
    fake.script(watchPath, watchReply([scheduled, { ...compatible, duration_seconds: 3605 }]));
    fake.script("/playback/start", problem(404, "not_found", "private"));
    const held = fake.hold("/playback/start");
    controller.play(play.request);
    await clock.advance(750);
    held.release();
    await settle();
    assert.deepEqual(starts().map(b => [b.file_id, b.start_position, b.origin, b.progress_persistence]),
        [["43", 17.5, "tv", "client"], ["42", 13.25, "tv", "client"]]);
    assert.notEqual(starts()[0]?.playback_attempt_id, starts()[1]?.playback_attempt_id);
    assert.equal(fake.requests.filter(r => r.path === watchPath).length, 1);
    assert.equal(avplay.pendingPrepares, 1);
    controller.destroy();
    tuner.stop();
});

for (const retry of [true, false]) test(`resuming on the scheduled file after ${retry ? "a 404" : "a Server switch"} uses its tracks, chapters and live point`, async () => {
    const { fake, controller, play, tuner, starts, server, avplay, views } = await scheduledRig();
    if (retry) fake.script("/playback/start", problem(404, "not_found", "private"));
    else server.next.push({ effectiveFileId: "42", clearSubtitle: true, timeline: { source_start_seconds: 8.5, player_start_seconds: 8.5 } });
    const watch = watchReply([{ ...scheduled, audio_tracks: server.file("42").audio,
        chapters: [{ index: 0, title: "Only on 42", start_seconds: 4, end_seconds: 90 }] }]);
    fake.script(watchPath, { ...watch, body: { ...watch.body, effective_show_forced_subtitles: false } });
    controller.play({ ...play.request, audioTrackId: "file:43:audio:0", tvResume: {
        fileId: "43", offset: -5, position: 3.5, subtitle: "file:43:subtitle:1",
        info: { episode: undefined, trickplay: false, chapters: [{ title: "Only on 43", seconds: 2 }] },
    } });
    await settle();
    const requests = starts();
    assert.equal(requests.length, retry ? 2 : 1);
    const first = requests[0]!;
    assert.deepEqual([first.file_id, first.start_position, first.audio_track_id, first.subtitle_track_id],
        ["43", 3.5, "file:43:audio:0", "file:43:subtitle:1"]);
    if (retry) {
        const fallback = requests[1]!;
        assert.deepEqual([fallback.file_id, fallback.start_position], ["42", 12.5]);
        assert.notEqual(fallback.playback_attempt_id, first.playback_attempt_id);
        assert.ok(!Object.hasOwn(fallback, "audio_track_id"));
        assert.ok(!Object.hasOwn(fallback, "subtitle_track_id"));
    }
    // A later chapter refresh would hide a skipped startup read for the replacement file.
    assert.equal(fake.requests.filter(r => r.path === watchPath).length, 1);
    avplay.finishPrepare();
    assert.equal(avplay.calls.at(-1), retry ? "seekTo 12500" : "seekTo 8500");
    avplay.finishSeek();
    await settle();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.equal(view.tracks.selectedAudioId, "file:42:audio:0");
    assert.equal(view.tracks.selectedSubtitleId, undefined);
    assert.deepEqual(view.hud?.chapters, [{ index: 0, title: "Only on 42", seconds: 4 }]);
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/watch/")).map(r => r.path), [watchPath]);
    assert.equal(controller.livePosition(), 12.5);
    controller.destroy();
    tuner.stop();
});

for (const [source, liveSeconds, goLiveMs, ceilingMs] of [
    ["scheduled file", 14.5, 14500, 15500],
    ["scheduled retry", 15.25, 15250, 16250],
    ["Server alternate", 9.5, 9500, 10500],
] as const) test(`the live point advances during a delayed start on the ${source}`, async () => {
    const { fake, clock, controller, play, tuner, starts, server, avplay, reads } = await scheduledRig();
    const retuneAt = clock.now() + 10400;
    if (source === "Server alternate") {
        server.next.push({ effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } });
    }
    if (source === "scheduled retry") {
        fake.script(qualityPath, quality);
        fake.script(watchPath, watchReply([scheduled, { ...compatible, duration_seconds: 3605 }]));
        fake.script("/playback/start", problem(404, "not_found", "private"));
    }
    const missing = source === "scheduled retry" ? fake.hold("/playback/start") : undefined;
    const held = fake.hold("/playback/start");
    controller.play(play.request);
    if (missing) {
        await clock.advance(750);
        missing.release();
    }
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.deepEqual(starts().map(b => [b.file_id, b.start_position]), missing ? [["43", 17.5], ["42", 13.25]] : [["42", 12.5]]);
    await clock.advance(2000);
    held.release();
    await settle();
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    assert.equal(controller.livePosition(), liveSeconds);
    controller.goLive();
    assert.equal(avplay.calls.at(-1), `seekTo ${goLiveMs}`);
    avplay.finishSeek();
    await clock.advance(1000);
    controller.seekToSeconds(300);
    assert.equal(avplay.calls.at(-1), `seekTo ${ceilingMs}`);
    avplay.finishSeek();
    await clock.advance(retuneAt - clock.now() - 1);
    assert.equal(reads().length, 1);
    await clock.advance(1);
    assert.equal(reads().length, 2);
    controller.destroy();
    tuner.stop();
});

test("leaving during a scheduled fallback releases the second start before the next programme", async () => {
    const { tuner, fake, clock, playback, start, avplay } = await programmes();
    fake.script(qualityPath, quality);
    fake.script(watchPath, watchReply([scheduled, compatible]));
    fake.script("/playback/start", problem(404, "not_found", "private"));
    const missing = fake.hold("/playback/start");
    const fallback = fake.hold("/playback/start");
    const current = start();
    await settle();
    missing.release();
    await clock.advance(10400);
    const writes = () => fake.requests.filter(r => r.method === "DELETE" || r.path === "/playback/start")
        .map(r => r.method === "DELETE" ? r.path : r.body?.file_id);
    const id = [...playback.sessions.keys()][0]!;
    assert.deepEqual(writes(), ["43", "42"]);
    current.destroy();
    const next = start();
    await settle();
    assert.deepEqual(writes(), ["43", "42"]);
    fallback.release();
    await settle();
    assert.deepEqual(writes(), ["43", "42", `/playback/${id}`, "43"]);
    assert.ok(playback.sessions.get(id)?.receipt);
    assert.equal(avplay.pendingPrepares, 1);
    next.destroy();
    tuner.stop();
});

for (const remaining of [5000, 5001]) test(`a short alternate ends with ${remaining} ms to the slot boundary`, async () => {
    const { fake, clock, controller, play, tuner, avplay, server, reads, states, starts } = await scheduledRig();
    fake.scripted.set(path, [onAir("b")]);
    server.next.push({ effectiveFileId: "43", durationSeconds: 7, timeline: { source_start_seconds: 0, player_start_seconds: 0 } });
    controller.play(play.request);
    await settle();
    avplay.finishPrepare();
    await clock.advance(10000 - remaining);
    avplay.tick(7000);
    avplay.listener!.onstreamcompleted();
    await settle();
    assert.equal(states.at(-1)?.kind, remaining > 5000 ? "between" : "scheduled");
    await clock.advance(remaining + 399);
    assert.equal(reads().length, 1);
    assert.equal(starts().length, 1);
    await clock.advance(1);
    assert.equal(reads().length, 2);
    const next = states.at(-1);
    assert.ok(next?.kind === "scheduled" && next.program.id === "b");
    controller.destroy();
    tuner.stop();
});

test("Go to live past a shorter file waits for the next slot without seeking to EOF", async () => {
    const { clock, controller, play, tuner, avplay, server, states, reads } = await scheduledRig();
    server.next.push({ effectiveFileId: "43", durationSeconds: 5, timeline: { source_start_seconds: 0, player_start_seconds: 0 } });
    controller.play(play.request);
    await settle();
    avplay.finishPrepare();
    await settle();
    controller.setPaused(true);
    await clock.advance(5000);
    controller.goLive();
    assert.deepEqual(avplay.calls.filter(call => call.startsWith("seekTo")), []);
    assert.equal(states.at(-1)?.kind, "scheduled");
    assert.equal(reads().length, 1);
    controller.destroy();
    tuner.stop();
});

test("a Server fallback moves the live point at plan receipt and uses the playing file through recovery", async () => {
    const { fake, controller, clock, play, tuner, starts, avplay, server, views } = await scheduledRig();
    fake.script(watchPath, watchReply([scheduled, compatible]));
    const metadata = playingPath;
    fake.script(metadata, watchReply([{ ...compatible, audio_tracks: server.file("43").audio,
        chapters: [{ index: 0, title: "New cut", start_seconds: 4, end_seconds: 90 }] }]));
    server.next.push({ effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } });
    const held = fake.hold(metadata);
    controller.play(play.request);
    await clock.advance(2000);
    held.release();
    await settle();
    avplay.finishPrepare();
    assert.equal(avplay.calls.at(-1), "seekTo 7500");
    avplay.finishSeek();
    await settle();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.equal(view.tracks.selectedAudioId, "file:43:audio:0");
    assert.deepEqual(view.hud?.chapters, [{ index: 0, title: "New cut", seconds: 4 }]);
    controller.seekToSeconds(500);
    assert.equal(avplay.calls.at(-1), "seekTo 9500");
    avplay.finishSeek();
    await clock.advance(1000);
    controller.goLive();
    assert.equal(avplay.calls.at(-1), "seekTo 10500");
    avplay.finishSeek();
    server.sessions.clear();
    await clock.advance(7000);
    assert.deepEqual(starts().map(b => [b.file_id, b.origin, b.progress_persistence, Object.hasOwn(b, "allow_alternate_versions")]),
        [["42", "tv", "client", false], ["43", "tv", "client", false]]);
    assert.equal(starts()[1]?.audio_track_id, "file:43:audio:0");
    assert.equal(fake.requests.filter(r => r.path === metadata).length, 1);
    controller.destroy();
    tuner.stop();
});

test("changing files during a track replan moves the live point without losing time spent paused", async () => {
    const { fake, controller, clock, play, tuner, avplay, server, views, starts } = await scheduledRig();
    server.next.push({ effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } },
        { effectiveFileId: "42", timeline: { source_start_seconds: 12.5, player_start_seconds: 12.5 } });
    controller.play(play.request);
    await settle();
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    controller.setPaused(true);
    await clock.advance(2000);
    controller.selectAudio("file:43:audio:1");
    await settle();
    const replans = fake.requests.filter(r => r.path.endsWith("/replan"));
    assert.deepEqual(replans.map(r => r.body?.selected_tracks), [{ audio: { id: "file:43:audio:1" } }]);
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    const view = views.at(-1);
    assert.ok(view?.phase === "paused");
    assert.equal(view.tracks.selectedAudioId, "file:42:audio:0");
    assert.equal(controller.channelResume("a")?.fileId, "42");
    controller.goLive();
    assert.equal(avplay.calls.at(-1), "seekTo 14500");
    assert.equal(starts().length, 1);
    controller.destroy();
    tuner.stop();
});

test("Go to live includes playback during a subtitle replan that switches files", async () => {
    const { tuner, fake, clock, playback, play, avplay } = await programmes();
    playback.next.push(
        { effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } },
        { effectiveFileId: "42", timeline: { source_start_seconds: 12.5, player_start_seconds: 12.5 } },
    );
    const controller = await play();
    const path = `/playback/${[...playback.sessions.keys()][0]}/replan`;
    const held = fake.hold(path);
    controller.selectSubtitle("file:43:subtitle:0");
    await clock.advance(2000);
    assert.deepEqual(fake.requests.filter(r => r.path === path).map(r => r.body?.position_seconds), [7.5]);
    avplay.tick(9500);
    held.release();
    await settle();
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    controller.goLive();
    assert.equal(avplay.calls.at(-1), "seekTo 14500");
    controller.destroy();
    tuner.stop();
});

test("a paused seek queued during a channel subtitle switch moves with the playing file", async () => {
    const { tuner, fake, clock, playback, play, avplay, views } = await programmes();
    playback.next.push(
        { effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } },
        { effectiveFileId: "42", timeline: { source_start_seconds: 12.5, player_start_seconds: 12.5 } },
    );
    const controller = await play();
    const held = fake.hold(`/playback/${[...playback.sessions.keys()][0]}/replan`);
    controller.selectSubtitle("file:43:subtitle:0");
    await clock.advance(2000);
    assert.equal(fake.heldReplies, 1);
    avplay.tick(9500);
    controller.seekToSeconds(4);
    controller.setPaused(true);
    held.release();
    await settle();
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    assert.deepEqual(avplay.calls.filter(c => c.startsWith("seekTo")), ["seekTo 7500", "seekTo 12500", "seekTo 9000"]);
    avplay.finishSeek();
    assert.equal(views.at(-1)?.phase, "paused");
    assert.equal(controller.livePosition(), 14.5);
    controller.destroy();
    tuner.stop();
});

for (const [file, rewind, targetMs] of [
    ["43", 3, 4500],
    ["43", 10, 0],
    ["42", 3, 9500],
] as const) test(`a ${rewind}s rewind during a Direct Play subtitle change lands at ${targetMs}ms on file ${file}`, async () => {
    const { tuner, fake, playback, play, avplay, views } = await programmes();
    playback.next.push({ delivery: "original_http" }, { effectiveFileId: file, delivery: "server_transcode_hls",
        timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } });
    const controller = await play();
    const held = fake.hold(`/playback/${[...playback.sessions.keys()][0]}/replan`);
    controller.selectSubtitle("file:42:subtitle:1");
    await settle();
    assert.equal(fake.heldReplies, 1);
    controller.seekBy(-rewind);
    held.release();
    await settle();
    assert.equal(controller.channelResume("a")?.position, targetMs / 1000);
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    assert.deepEqual(avplay.calls.filter(c => c.startsWith("seekTo")), ["seekTo 12500", "seekTo 7500", `seekTo ${targetMs}`]);
    avplay.finishSeek();
    assert.equal(views.at(-1)?.phase, "playing");
    assert.equal(controller.livePosition(), file === "43" ? 7.5 : 12.5);
    controller.destroy();
    tuner.stop();
});

test("a seek queued during restore follows the new file if the channel reconnects", async () => {
    const { tuner, clock, playback, play, avplay } = await programmes();
    const controller = await play();
    controller.suspend();
    controller.restore();
    await clock.advance(0);
    controller.seekToSeconds(9.5);
    playback.next.push({ effectiveFileId: "43", timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } });
    avplay.finishRestore("InvalidAccessError");
    await clock.advance(1000);
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    assert.deepEqual(avplay.calls.filter(c => c.startsWith("seekTo")), ["seekTo 12500", "seekTo 7500", "seekTo 4500"]);
    avplay.finishSeek();
    controller.destroy();
    tuner.stop();
});

test("Off chosen during a channel subtitle switch still applies on the replacement file", async () => {
    const { tuner, fake, playback, play, avplay, views } = await programmes();
    playback.next.push({ delivery: "original_http" }, { effectiveFileId: "43", delivery: "server_transcode_hls", subtitle: 1 });
    const controller = await play();
    const path = `/playback/${[...playback.sessions.keys()][0]}/replan`;
    const held = fake.hold(path);
    controller.selectSubtitle("file:42:subtitle:1");
    await settle();
    assert.equal(fake.heldReplies, 1);
    controller.selectSubtitle(undefined);
    held.release();
    await settle();
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    assert.deepEqual(fake.requests.filter(r => r.path === path).map(r => r.body?.selected_tracks), [
        { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:1" } },
        { audio: { id: "file:43:audio:0", index: 0 } },
    ]);
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.equal(view.tracks.selectedSubtitleId, undefined);
    controller.destroy();
    tuner.stop();
});

test("an early end during an audio change continues on the picked track with a queued seek", async () => {
    const { tuner, fake, clock, playback, play, avplay, states, views } = await programmes();
    playback.next.push({ durationSeconds: 22 }, { durationSeconds: 22 });
    const controller = await play();
    const id = [...playback.sessions.keys()][0]!;
    const held = fake.hold(`/playback/${id}/replan`);
    controller.selectAudio("file:42:audio:1");
    await settle();
    assert.equal(fake.heldReplies, 1);
    controller.seekToSeconds(4);
    avplay.tick(5000);
    avplay.listener!.onstreamcompleted();
    held.release();
    await settle();
    assert.equal(avplay.pendingPrepares, 1);
    avplay.finishPrepare();
    await settle();
    avplay.finishSeek();
    await settle();
    assert.equal(avplay.calls.filter(c => c.startsWith("seekTo")).at(-1), "seekTo 4000");
    avplay.finishSeek();
    await settle();
    assert.equal(views.at(-1)?.phase, "playing");
    assert.deepEqual(fake.requests.filter(r => r.path === `/playback/${id}/replan`).map(r => r.body?.selected_tracks), [{ audio: { id: "file:42:audio:1" } }]);
    assert.deepEqual(fake.requests.filter(r => r.path === "/playback/start" || r.method === "DELETE").map(r => r.path), ["/playback/start"]);
    // The lost stream is history: reaching the real end later holds the slot instead of rejoining.
    await clock.advance(9600);
    controller.goLive();
    await settle();
    assert.equal(states.at(-1)?.kind, "scheduled");
    controller.destroy();
    tuner.stop();
});

test("a programme ending during a subtitle file change holds for the final five seconds", async () => {
    const { tuner, fake, clock, playback, play, avplay, states, reads } = await programmes();
    playback.next.push({ durationSeconds: 17.5 }, { effectiveFileId: "43" });
    const controller = await play();
    const id = [...playback.sessions.keys()][0]!;
    const held = fake.hold(`/playback/${id}/replan`);
    controller.selectSubtitle("file:42:subtitle:3");
    await clock.advance(5000);
    assert.equal(fake.heldReplies, 1);
    avplay.tick(17500);
    avplay.listener!.onstreamcompleted();
    held.release();
    await settle();
    assert.equal(states.at(-1)?.kind, "scheduled");
    assert.equal(avplay.pendingPrepares, 0);
    assert.equal(fake.requests.filter(r => r.method === "DELETE" && r.path === `/playback/${id}`).length, 1);
    await clock.advance(5399);
    assert.equal(reads().length, 1);
    await clock.advance(1);
    assert.equal(reads().length, 2);
    controller.destroy();
    tuner.stop();
});

test("a channel accepts a different file during the initial subtitle replan", async () => {
    const { fake, controller, play, tuner, avplay, server, views, starts } = await scheduledRig();
    fake.script(watchPath, { status: 200, body: {
        ...watchReply([scheduled]).body, effective_subtitle_mode: "off", effective_show_forced_subtitles: false,
    } });
    server.next.push({ subtitle: 1 }, { effectiveFileId: "43", clearSubtitle: true, timeline: { source_start_seconds: 7.5, player_start_seconds: 7.5 } });
    controller.play(play.request);
    await settle();
    assert.equal(fake.requests.filter(r => r.path.endsWith("/replan")).length, 1);
    assert.equal(avplay.pendingPrepares, 1);
    avplay.finishPrepare();
    avplay.finishSeek();
    await settle();
    const view = views.at(-1);
    assert.ok(view?.phase === "playing");
    assert.equal(view.tracks.selectedAudioId, "file:43:audio:0");
    assert.equal(view.tracks.selectedSubtitleId, undefined);
    assert.equal(controller.livePosition(), 7.5);
    assert.equal(fake.requests.filter(r => r.path === playingPath).length, 1);
    assert.equal(starts().length, 1);
    controller.destroy();
    tuner.stop();
});

test("the normal playback start allows Server fallback, includes startup time and leaves library progress alone", async () => {
    const { tuner, states, fake, clock, play, controller, avplay } = await scheduledRig();
    const held = fake.hold("/playback/capabilities");
    controller.play(play.request);
    await clock.advance(1250);
    held.release();
    await settle();
    const start = fake.requests.filter(r => r.path === "/playback/start");
    assert.equal(start.length, 1);
    assert.equal(start[0]!.body?.file_id, "42");
    assert.equal(start[0]!.body?.start_position, 13.75);
    assert.ok(!Object.hasOwn(start[0]!.body!, "allow_alternate_versions"));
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
    assert.equal(states.at(-1)?.kind, "unreachable");
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/watch/")).map(r => r.path), [watchPath]);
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

test("a successful Watch without the scheduled file fails before START, even from a preload", async () => {
    const { fake, controller, play, tuner, starts, views, server } = await scheduledRig();
    fake.script(qualityPath, quality);
    fake.script(watchPath, watchReply([compatible]));
    controller.play(play.request);
    await settle();
    assert.deepEqual(starts(), []);
    assert.equal(views.at(-1)?.phase, "error");
    assert.equal(server.sessions.size, 0);
    controller.destroy();
    tuner.stop();

    const h = await programmes();
    const stop = h.observe({ status: 200, body: { ...h.detail, versions: [scheduled] } });
    await h.clock.advance(10400);
    const next = h.start();
    await settle();
    assert.deepEqual(h.watchPaths(), [watch]);
    assert.equal(h.views.at(-1)?.phase, "error");
    assert.equal(h.fake.requests.filter(r => r.path === "/playback/start").length, 0);
    assert.equal(h.playback.sessions.size, 0);
    next.destroy();
    stop();
    h.tuner.stop();
});

test("a lost stream rejoins the same airing after 5, 15, 30 and 60 seconds, never past its slot", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a", 170000), onAir("b"));
    tuner.start(channel);
    await settle();
    let plays = 1;
    for (const delay of [5000, 15000, 30000, 60000, 60000]) {
        const play = states.at(-1);
        assert.ok(play?.kind === "scheduled" && play.program.id === "a");
        tuner.ended(play, true);
        tuner.ended(play, true);
        assert.equal(states.at(-1)?.kind, "unreachable");
        await clock.advance(delay - 1);
        assert.equal(states.filter(s => s.kind === "scheduled").length, plays);
        await clock.advance(1);
        if (plays < 5) {
            plays++;
            assert.notEqual(states.at(-1), play);
            tuner.ended(play, false);
            assert.equal(states.at(-1)?.kind, "scheduled");
        }
        assert.equal(reads().length, 1);
    }
    assert.equal(states.filter(s => s.kind === "scheduled").length, 5);
    await clock.advance(400);
    assert.equal(reads().length, 2);
    const next = states.at(-1);
    assert.ok(next?.kind === "scheduled" && next.program.id === "b");
    tuner.stop();
});

for (const id of ["a", "b"]) test("a pending rejoin drops its old deadline when Guide confirms " +
    (id === "a" ? "an extension" : "a different programme"), async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a", 10000), onAir(id, 60000), onAir("c"));
    tuner.start(channel);
    await settle();
    const first = states.at(-1);
    assert.ok(first?.kind === "scheduled");
    tuner.ended(first, true);
    await clock.advance(5000);
    const retry = states.at(-1);
    assert.ok(retry?.kind === "scheduled" && retry !== first);
    tuner.verify();
    await settle();
    const verified = states.at(-1);
    assert.ok(verified?.kind === "scheduled" && verified.program.id === id);
    assert.equal(verified === retry, id === "a");
    await clock.advance(5000);
    assert.equal(states.at(-1), verified);
    await clock.advance(54999);
    assert.equal(states.at(-1), verified);
    await clock.advance(1);
    assert.equal(states.at(-1)?.kind, id === "a" ? "tuning" : "scheduled");
    assert.equal(reads().length, 2);
    await clock.advance(400);
    const next = states.at(-1);
    assert.ok(next?.kind === "scheduled" && next.program.id === "c");
    assert.equal(reads().length, 3);
    tuner.stop();
});

for (const [kind, reply] of [
    ["offAir", { status: 200, body: { ...fixture("tv_tune_unavailable"), retry_after_seconds: 300 } }],
    ["gone", problem(404, "not_found", "private")],
    ["refused", problem(409, "tv_stream_limit_reached", "private")],
] as const) test("a pending rejoin cannot replace a verified " + kind + " card", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a", 10000), reply);
    tuner.start(channel);
    await settle();
    const first = states.at(-1);
    assert.ok(first?.kind === "scheduled");
    tuner.ended(first, true);
    await clock.advance(5000);
    tuner.verify();
    await settle();
    assert.equal(states.at(-1)?.kind, kind);
    await clock.advance(5000);
    assert.equal(states.at(-1)?.kind, kind);
    assert.equal(reads().length, 2);
    tuner.stop();
});

for (const action of ["stop", "change", "profile"] as const) test("a pending rejoin is cancelled on " + action, async () => {
    const { tuner, states, fake, reads, clock, profiles, core } = await rig();
    fake.script(path, onAir("a", 60000));
    tuner.start(channel);
    await settle();
    const play = states.at(-1);
    assert.ok(play?.kind === "scheduled");
    tuner.ended(play, true);
    await clock.advance(4999);
    if (action === "profile") core.profiles.select(profiles[1]!);
    else if (action === "change") tuner.start({ ...channel, id: "other", unplayable: "unsupported" });
    else tuner.stop();
    await clock.advance(60000);
    assert.equal(reads().length, 1);
    assert.equal(states.filter(s => s.kind === "scheduled").length, 1);
    tuner.stop();
});

test("network recovery takes the one outstanding tune retry and leaves the slot timer alone", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, problem(400, "other", "private"), onAir("a"), onAir("b"));
    tuner.start(channel);
    await clock.advance(100);
    assert.equal(states.at(-1)?.kind, "unreachable");
    tuner.recover();
    tuner.recover();
    await settle();
    assert.equal(reads().length, 2);
    tuner.recover();
    await clock.advance(10399);
    assert.equal(reads().length, 2);
    await clock.advance(1);
    assert.equal(reads().length, 3);
    tuner.stop();
});

test("a lost airing ignores a stale true end and can rejoin a repeat tune with the same file", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a", 4000), onAir("a", 60000));
    tuner.start(channel);
    await settle();
    const play = states.at(-1);
    assert.ok(play?.kind === "scheduled");
    tuner.ended(play, true);
    tuner.ended(play, false);
    await clock.advance(4400);
    assert.equal(reads().length, 2);
    assert.equal(states.at(-1)?.kind, "scheduled");
    assert.notEqual(states.at(-1), play);
    await clock.advance(600);
    assert.equal(states.filter(s => s.kind === "scheduled").length, 2);
    tuner.stop();
});

for (const retry of [false, true]) test(`an early end during the boundary tune${retry ? " retry delay" : ""} restarts a confirmed repeat only once`, async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    fake.script(path, onAir("a"), ...(retry ? [problem(400, "other", "private")] : []), onAir("a", 60000));
    tuner.start(channel);
    await settle();
    const play = states.at(-1);
    assert.ok(play?.kind === "scheduled");
    const held = retry ? undefined : fake.hold(path);
    await clock.advance(10400);
    assert.equal(reads().length, 2);
    tuner.ended(play, true);
    await clock.advance(retry ? 1999 : 5000);
    assert.equal(states.filter(s => s.kind === "scheduled").length, 1);
    held?.release();
    await clock.advance(retry ? 1 : 0);
    const next = states.at(-1);
    assert.ok(next?.kind === "scheduled");
    assert.equal(next.request.tvReceivedAt, clock.now());
    await clock.advance(5000);
    assert.equal(states.filter(s => s.kind === "scheduled").length, 2);
    assert.equal(reads().length, retry ? 3 : 2);
    tuner.stop();
});

test("a repeated clip refused during tune uses the same final reason as a refused live session", async () => {
    const { tuner, states, fake, reads, clock } = await rig();
    const trouble = problem(503, "dependency_unavailable", "private", { "Retry-After": "60" });
    fake.script(path, { ...trouble, body: { ...trouble.body as object, errors: [{ location: "path.channel_id", code: "repeating_clip" }] } });
    tuner.start({ ...channel, mode: "live" });
    await clock.advance(60000);
    assert.deepEqual(states.at(-1), { kind: "refused", message: "tv.live.ended.repeatingClip" });
    assert.equal(reads().length, 1);
    tuner.stop();
});
