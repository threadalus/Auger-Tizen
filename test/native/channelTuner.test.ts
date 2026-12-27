import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeLiveTVChannelPage } from "../../src/contracts/v2/liveTV.ts";
import { ChannelTuner, type TuneState } from "../../src/player/channelTuner.ts";
import { PlaybackController } from "../../src/player/controller.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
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

async function rig() {
    const h = await connected();
    await signIn(h);
    const profiles = await h.core.profiles.list();
    h.core.profiles.select(profiles[0]!);
    const states: TuneState[] = [];
    const tuner = new ChannelTuner(h.core.session, h.clock, state => states.push(state));
    const reads = () => h.fake.requests.filter(r => r.path === path);
    return { ...h, tuner, states, profiles, reads };
}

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
