import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import { ChannelHistory } from "../../src/player/channelHistory.ts";
import { MemoryPublicStorage } from "./support/keyManager.ts";
import { ChannelPages } from "../../src/player/channelPages.ts";
import { OnNow } from "../../src/ui/liveTVOnNow.ts";
import { settle } from "./support/clock.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";

test("the player centres On Now on a channel, then uses only the cursor and the same filters", () => {
    const filter = { group: "A & B", program_kind: "movie" as const };
    const start = liveTV.onNow(undefined, filter, 40, "a/b");
    assert.equal(start.path, "/tv/on-now?limit=40&around=a%2Fb&group=A%20%26%20B&program_kind=movie");
    assert.throws(() => start.decode(fixture("tv_on_now")), /search_revision/);
    const page = start.decode({ ...fixture("tv_on_now"), search_revision: "search", position: { offset: 80, total: 320, previous_cursor: "a/b" } });
    assert.equal(liveTV.onNow(page.previousCursor, filter, 40, "a/b").path,
        "/tv/on-now?limit=40&cursor=a%2Fb&group=A%20%26%20B&program_kind=movie");
});

test("Recent holds the last twenty distinct pictures in viewing order for this server and Profile", () => {
    const storage = new MemoryPublicStorage();
    const history = new ChannelHistory(storage, "one", "p");
    for (let i = 0; i < 22; i++) history.note(String(i));
    history.note("5");
    history.note("5");
    assert.deepEqual(new ChannelHistory(storage, "one", "p").ids,
        ["5", "21", "20", "19", "18", "17", "16", "15", "14", "13", "12", "11", "10", "9", "8", "7", "6", "4", "3", "2"]);
    assert.deepEqual(new ChannelHistory(storage, "one", "other").ids, []);
    assert.deepEqual(new ChannelHistory(storage, "two", "p").ids, []);
});

test("the shortcut tip retires on the third successful hold or Hide Tips, across launches", () => {
    const storage = new MemoryPublicStorage();
    const launch = (profile = "p") => new ChannelHistory(storage, "server", profile);
    for (let i = 0; i < 3; i++) {
        assert.equal(launch().needsTip, true);
        launch().held();
    }
    assert.equal(launch().needsTip, false);
    assert.equal(launch("other").needsTip, true);
    launch("other").hideTip();
    assert.equal(launch("other").needsTip, false);
    assert.equal(new ChannelHistory(storage, "another", "p").needsTip, true);
});

const source = fixture("tv_on_now");
const rows = source.items as Record<string, unknown>[];
const first = rows[0]!;
const answer = (items: unknown[], extra: object = {}) => ({ status: 200, body: { ...source, items, ...extra } });

async function browser() {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list())[0]!);
    const session = h.core.session;
    const history = new ChannelHistory(h.storage, session.server.serverId, session.activeProfile?.id);
    const refused = () => assert.fail("unexpected refusal");
    const schedule = new OnNow(session, h.clock, () => {}, refused);
    const pages = new ChannelPages(session, h.clock, schedule, history, false, () => {});
    const paths = () => h.fake.requests.filter(r => r.path.startsWith("/tv/")).map(r => r.path);
    return { ...h, pages, history, schedule, session, paths };
}

test("a favorite set while Recent is being read outlives that answer, here and in the kept copy", async () => {
    const { history, schedule, fake, session, paths } = await browser();
    const player = schedule.forPlayer([], Date.parse(String(source.server_time)));
    history.note("ch-000");
    fake.script(watched("ch-000"), answer([{ ...first, channel: { ...first.channel as object, favorite: false } }]));
    const held = fake.hold(watched("ch-000"), true);
    const read = history.list(session, player, session.authoritySignal);
    await settle();
    history.mark("ch-000", true);
    held.release();
    assert.deepEqual((await read).map(item => item.channel.favorite), [true]);
    assert.deepEqual((await history.list(session, player, session.authoritySignal)).map(item => item.channel.favorite), [true]);
    assert.equal(paths().length, 1, "the second list used the kept copy");
    history.forget("ch-000");
    fake.script(watched("ch-000"), problem(404, "not_found", "private"));
    assert.deepEqual(await history.list(session, player, session.authoritySignal), []);
    assert.equal(paths().length, 2, "a forgotten channel is asked for again");
    fake.script(watched("ch-000"), answer([first]), answer([first]));
    const late = fake.hold(watched("ch-000"), true);
    const pending = history.list(session, player, session.authoritySignal);
    await settle();
    history.forget("ch-000");
    late.release();
    assert.deepEqual(await pending, [], "an answer asked for before it was gone cannot bring it back");
    assert.equal((await history.list(session, player, session.authoritySignal)).length, 1);
    assert.equal(paths().length, 4, "nor was that answer kept");
});

test("a collection without listed channels names none, so it cannot place a neighbour", () => {
    const page = fixture("tv_collections_list_with_hidden");
    const [listed, other] = page.items as Record<string, unknown>[];
    const { channel_ids: _, ...unlisted } = listed!;
    assert.deepEqual(liveTV.collections().decode({ ...page, items: [unlisted, other] }).items[0]?.channelIds, []);
});

test("Recent rechecks missing stations, keeps viewing order and omits inaccessible and unplayable channels", async () => {
    const { history, pages, fake, paths } = await browser();
    for (const id of ["ch-001", "gone", "blocked", "ch-000"]) history.note(id);
    fake.script(watched("ch-000"), answer([first]));
    fake.script(watched("ch-001"), answer([rows[1]]));
    fake.script(watched("gone"), problem(404, "not_found", "private"));
    fake.script(watched("blocked"), answer([{ channel: { ...first.channel as object, id: "blocked", unplayable: "unsupported" } }]));
    pages.choose({ kind: "recent" });
    await settle();
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-001"]);
    assert.deepEqual(paths(), ["ch-000", "blocked", "gone", "ch-001"].map(watched));
    pages.stop();
});

test("a superseded group cannot overwrite a collection, even if its cancelled reply arrives", async () => {
    const { pages, fake, paths, clock } = await browser();
    const group = "/tv/on-now?limit=40&group=News";
    const collection = "/tv/on-now?limit=40&collection_id=local";
    const old = fake.hold(group, true);
    fake.script(group, answer([first]));
    fake.script(collection, answer([rows[1]]));
    pages.choose({ kind: "group", name: "News" });
    await settle();
    assert.equal(fake.heldReplies, 1);
    pages.choose({ kind: "collection", id: "local", name: "Local" });
    await settle();
    old.release();
    await settle();
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-001"]);
    pages.stop();
    await clock.advance(310000);
    assert.deepEqual(paths(), [group, collection]);
});

test("an incomplete Type read checks again at 1.5 seconds and refreshes just the centred filtered page after 30 seconds", async () => {
    const { pages, fake, paths, clock } = await browser();
    const movies = "/tv/on-now?limit=40&program_kind=movie";
    const centred = "/tv/on-now?limit=40&around=ch-000&program_kind=movie";
    fake.script(movies, answer([], { search_partial: true, search_revision: "checking" }),
        answer([first, rows[1]], { search_revision: "ready" }));
    fake.script(centred, answer([], { search_revision: "new" }));
    pages.choose({ kind: "all", programKind: "movie" });
    await clock.advance(1499);
    assert.deepEqual(paths(), [movies]);
    assert.equal(pages.state.phase, "loading");
    await clock.advance(1);
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000"]);
    pages.anchor = "ch-000";
    await clock.advance(29999);
    assert.deepEqual(paths(), [movies, movies]);
    await clock.advance(1);
    assert.deepEqual(paths(), [movies, movies, centred]);
    assert.equal(pages.stations.length, 0);
    pages.stop();
});

test("a current station outside the saved Type resumes at the first match without dropping Type", async () => {
    const { pages, fake, paths } = await browser();
    const start = "/tv/on-now?limit=40&around=other&program_kind=movie";
    const movies = "/tv/on-now?limit=40&program_kind=movie";
    fake.script(start, problem(404, "not_found", "private"));
    fake.script(movies, answer([first], { search_revision: "ready" }));
    pages.choose({ kind: "all", programKind: "movie" }, "other");
    await settle();
    assert.deepEqual(paths(), [start, movies]);
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000"]);
    pages.stop();
});

test("an expired page never spins on one stale Server answer", async () => {
    const { pages, fake, paths, clock } = await browser();
    const movies = "/tv/on-now?limit=40&group=News";
    const past = { ...first, next: undefined, now: { program: { ...(first.now as { program: object }).program,
        start_at: "2025-01-02T00:00:00Z", end_at: "2025-01-02T01:00:00Z" } } };
    fake.script(movies, answer([past]), answer([]));
    pages.choose({ kind: "group", name: "News" });
    await clock.advance(19999);
    assert.deepEqual(paths(), [movies]);
    await clock.advance(1);
    assert.deepEqual(paths(), [movies, movies]);
    pages.stop();
});

test("a page from a different revision restarts at the focused station", async () => {
    const { pages, fake, paths } = await browser();
    const path = "/tv/on-now?limit=40";
    const after = path + "&cursor=more";
    const anchored = path + "&around=ch-000";
    fake.script(path, answer([first], { page: { has_more: true, next_cursor: "more" } }));
    fake.script(after, answer([rows[1]], { lineup_revision: "new", position: { offset: 1, total: 3 } }));
    fake.script(anchored, answer([first, rows[2]], { lineup_revision: "new" }));
    pages.choose({ kind: "all" });
    await settle();
    pages.anchor = "ch-000";
    pages.near(0, 1);
    await settle();
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-002"]);
    assert.deepEqual(paths(), [path, after, anchored]);
    pages.stop();
});

test("an expired later page restarts at the focused station with the same filter", async () => {
    const { pages, fake, paths } = await browser();
    const news = "/tv/on-now?limit=40";
    const after = news + "&cursor=more&group=News";
    const anchored = news + "&around=ch-000&group=News";
    fake.script(news + "&group=News", answer([first], { page: { has_more: true, next_cursor: "more" } }));
    fake.script(after, problem(400, "invalid_cursor", "expired"));
    fake.script(anchored, answer([first, rows[1]]));
    pages.choose({ kind: "group", name: "News" });
    await settle();
    pages.anchor = "ch-000";
    pages.near(0, 1);
    await settle();
    assert.equal(pages.state.phase, "ready");
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-001"]);
    assert.deepEqual(paths(), [news + "&group=News", after, anchored]);
    pages.stop();
});

test("a later page that no longer joins on restarts at the focused station instead of failing for good", async () => {
    const { pages, fake, paths } = await browser();
    const path = "/tv/on-now?limit=40";
    const after = path + "&cursor=more";
    const anchored = path + "&around=ch-000";
    fake.script(path, answer([first], { page: { has_more: true, next_cursor: "more" } }));
    fake.script(after, answer([rows[1]], { position: { offset: 2, total: 3 } }));
    fake.script(anchored, answer([first, rows[1], rows[2]]));
    pages.choose({ kind: "all" });
    await settle();
    pages.anchor = "ch-000";
    pages.near(0, 1);
    await settle();
    assert.equal(pages.state.phase, "ready");
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-001", "ch-002"]);
    assert.deepEqual(paths(), [path, after, anchored]);
    pages.stop();
});

const all = "/tv/on-now?limit=40";
const watched = (id: string) => "/tv/on-now?channel_id=" + id + "&upcoming=5";
const missing = problem(404, "not_found", "private");
const failed = problem(500, "unexpected", "private");

test("Recent ignores malformed and duplicate saved IDs before applying the twenty-channel limit", () => {
    const storage = new MemoryPublicStorage();
    const ids = Array.from({ length: 20 }, (_, n) => String(n));
    storage.setItem('auger.channelHistory.["one","p"]', JSON.stringify({ ids: ["0", null, "", 1, ...ids] }));
    const history = new ChannelHistory(storage, "one", "p");
    history.note("0");
    assert.deepEqual(history.ids, ids);
});

test("Recent never treats the launch grid as proof a station is still available", async () => {
    const { history, schedule, core, fake, paths } = await browser();
    const snapshot = liveTV.onNow().decode(source);
    const player = schedule.forPlayer(snapshot.items, snapshot.serverTime);
    history.note("ch-000");
    fake.script(watched("ch-000"), missing);
    assert.equal((await history.list(core.session, player, new AbortController().signal)).length, 0);
    assert.deepEqual(paths(), [watched("ch-000")]);
});

test("Recent isolates a failed station and reuses a good answer only until the programme ends", async () => {
    const { history, schedule, core, fake, paths, clock } = await browser();
    const snapshot = liveTV.onNow().decode(source);
    const player = schedule.forPlayer([], snapshot.items[0]!.now!.program.endAt - 1000);
    const read = () => history.list(core.session, player, new AbortController().signal);
    history.note("ch-000");
    history.note("bad");
    fake.script(watched("ch-000"), answer([first]), missing);
    fake.script(watched("bad"), failed, failed, failed);
    for (let i = 0; i < 2; i++) assert.deepEqual((await read()).map(row => row.channel.id), ["ch-000"]);
    await clock.advance(1000);
    assert.deepEqual(await read(), []);
    assert.deepEqual(paths(), ["bad", "ch-000", "bad", "bad", "ch-000"].map(watched));
});

test("Recent drops cached programmes when another page reports a new lineup and propagates lost access", async () => {
    const { history, schedule, core, fake } = await browser();
    const player = schedule.forPlayer([], Date.parse(String(source.server_time)));
    const signal = new AbortController().signal;
    history.note("ch-000");
    fake.script(watched("ch-000"), answer([first]), problem(403, "permission_denied", "private"));
    fake.script(all, answer([], { lineup_revision: "changed" }));
    assert.equal((await history.list(core.session, player, signal)).length, 1);
    await player.channelPage({}, signal);
    await assert.rejects(history.list(core.session, player, signal), { status: 403 });
});

test("All channels falls back once when the playing channel is outside the lineup", async () => {
    const { pages, fake, paths } = await browser();
    fake.script(all + "&around=hidden", missing);
    fake.script(all, answer([first]));
    pages.choose({ kind: "all" }, "hidden");
    await settle();
    assert.deepEqual(paths(), [all + "&around=hidden", all]);
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000"]);
    pages.stop();
});

test("a deleted collection returns to All channels and keeps the selected programme type", async () => {
    const { pages, fake, paths } = await browser();
    const collection = "&collection_id=local&program_kind=movie";
    const movies = all + "&program_kind=movie";
    fake.script(all + "&around=hidden" + collection, missing);
    fake.script(all + collection, missing);
    fake.script(movies, answer([first], { search_revision: "movies" }));
    pages.choose({ kind: "collection", id: "local", name: "Local", programKind: "movie" }, "hidden");
    await settle();
    assert.deepEqual(paths(), [all + "&around=hidden" + collection, all + collection, movies]);
    assert.deepEqual(pages.choice, { kind: "all", programKind: "movie" });
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000"]);
    pages.stop();
});

test("a response size limit cannot truncate the drawer refill of a complete lineup", async () => {
    const { pages, fake, paths } = await browser();
    const stations = liveTV.onNow().decode(source).items.map(item => item.channel);
    const feed = "/tv/on-now?limit=100";
    fake.script(feed, answer([first], { page: { has_more: true, next_cursor: "second" } }));
    fake.script(feed + "&cursor=second", answer(rows.slice(1)));
    pages.choose({ kind: "all" }, "ch-000", stations);
    await settle();
    assert.deepEqual(paths(), [feed, feed + "&cursor=second"]);
    assert.equal(pages.rows.get("ch-001")?.next?.program.title, "The Long Voyage");
    pages.stop();
});

test("a failed refresh stops the previous complete lineup's refill clock", async () => {
    const { pages, fake, paths, clock } = await browser();
    const stations = liveTV.onNow().decode(source).items.map(item => item.channel);
    fake.script("/tv/on-now?limit=100", answer(rows));
    fake.script(all + "&around=ch-000", failed);
    pages.choose({ kind: "all" }, "ch-000", stations);
    await settle();
    pages.refresh();
    await clock.advance(300001);
    assert.equal(pages.state.phase, "failed");
    assert.deepEqual(paths(), ["/tv/on-now?limit=100", all + "&around=ch-000"]);
    pages.stop();
});

test("a failed later page leaves the earlier cursor usable and Retry still asks for the later page", async () => {
    const { pages, fake, paths } = await browser();
    const earlier = all + "&cursor=before";
    const later = all + "&cursor=after";
    fake.script(all, answer([rows[1]], { position: { offset: 1, total: 3, previous_cursor: "before" },
        page: { has_more: true, next_cursor: "after" } }));
    fake.script(later, failed, answer([rows[2]], { position: { offset: 2, total: 3 } }));
    fake.script(earlier, answer([first]));
    pages.choose({ kind: "all" });
    await settle();
    pages.near(0, 1);
    await settle();
    assert.equal(pages.state.phase, "failed");
    pages.near(0, -1);
    await settle();
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-001"]);
    pages.retry();
    await settle();
    assert.deepEqual(paths(), [all, later, earlier, later]);
    assert.deepEqual(pages.stations.map(item => item.id), ["ch-000", "ch-001", "ch-002"]);
    pages.stop();
});

test("a later page of one read leaves the clock on the first page's answer", async () => {
    const { schedule, fake, clock } = await browser();
    const signal = new AbortController().signal;
    fake.script(all, answer([first]));
    fake.script(all + "&cursor=after", answer([]));
    await schedule.channelPage({}, signal);
    const start = schedule.now;
    await clock.advance(240_000);
    await schedule.channelPage({}, signal, "after");
    assert.equal(schedule.now - start, 240_000);
});

test("a watched programme from a previous lineup cannot make a revoked channel appear in Recent", async () => {
    const { history, schedule, core, fake, paths } = await browser();
    const signal = new AbortController().signal;
    history.note("ch-000");
    fake.script(watched("ch-000"), answer([first]), missing);
    fake.script(all, answer([], { lineup_revision: "changed" }));
    const stop = schedule.watch("ch-000");
    await settle();
    assert.equal((await history.list(core.session, schedule, signal)).length, 1);
    await schedule.channelPage({}, signal);
    assert.equal((await history.list(core.session, schedule, signal)).length, 0);
    assert.deepEqual(paths(), [watched("ch-000"), all, watched("ch-000")]);
    stop();
});

test("the shelf reads a channel group and the first matching collection in Server order", () => {
    const station = liveTV.onNow().decode({ ...source, items: [{ ...first, channel: { ...first.channel as object, group: "Coastal" } }] });
    assert.equal(station.items[0]?.channel.group, "Coastal");
    const collections = liveTV.collections().decode(fixture("tv_collections_list_with_hidden"));
    assert.deepEqual(collections.items.map(item => item.channelIds), [["ch-000", "ch-001"], ["ch-001"]]);
});

test("a late Recent read cannot display a channel under a different Profile", async () => {
    const { core, history, schedule, fake } = await browser();
    const profiles = await core.profiles.list();
    history.note("ch-000");
    const path = "/tv/on-now?channel_id=ch-000&upcoming=5";
    const late = fake.hold(path, true);
    fake.script(path, answer([first]));
    const pending = history.read(core.session, schedule, new AbortController().signal, "ch-002", 7);
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.select(profiles[1]!);
    late.release();
    assert.deepEqual((await pending).items, []);
});

test("Recent fills seven places in viewing order, skipping the current and revoked channels", async () => {
    const { core, history, schedule, fake, paths } = await browser();
    const watched = (id: string) => "/tv/on-now?channel_id=" + id + "&upcoming=5";
    for (let i = 9; i >= 0; i--) {
        const id = String(i);
        history.note(id);
        fake.script(watched(id), i === 3 ? problem(404, "not_found", "private") : answer([{ channel: { ...first.channel as object, id } }]));
    }
    const { items, whole } = await history.read(core.session, schedule, new AbortController().signal, "0", 7);
    assert.equal(whole, true);
    assert.deepEqual(items.map(item => item.channel.id), ["1", "2", "4", "5", "6", "7", "8"]);
    assert.deepEqual(paths(), ["1", "2", "3", "4", "5", "6", "7", "8"].map(watched));
});

test("removing a channel fills its place with the next one and keeps what was already read", async () => {
    const { core, history, schedule, fake, paths } = await browser();
    const signal = new AbortController().signal;
    const player = schedule.forPlayer([], Date.parse(String(source.server_time)));
    for (let i = 8; i >= 0; i--) {
        history.note(String(i));
        fake.script(watched(String(i)), answer([{ ...first, channel: { ...first.channel as object, id: String(i) } }]));
    }
    const ids = async () => (await history.read(core.session, player, signal, "0", 7)).items.map(item => item.channel.id);
    assert.deepEqual(await ids(), ["1", "2", "3", "4", "5", "6", "7"]);
    history.mark("2", true);
    history.remove("1");
    assert.deepEqual(await ids(), ["2", "3", "4", "5", "6", "7", "8"]);
    assert.deepEqual(paths(), ["1", "2", "3", "4", "5", "6", "7", "8"].map(watched));
    assert.equal((await history.read(core.session, player, signal, "0", 1)).items[0]?.channel.favorite, true);
});

test("a failed Recent read is not whole, and lost access is passed on", async () => {
    const { core, history, schedule, fake } = await browser();
    const signal = new AbortController().signal;
    history.note("bad");
    fake.script(watched("bad"), failed, problem(403, "permission_denied", "private"));
    assert.deepEqual(await history.read(core.session, schedule, signal, undefined, 7), { items: [], whole: false });
    await assert.rejects(history.read(core.session, schedule, signal, undefined, 7), { status: 403 });
});
