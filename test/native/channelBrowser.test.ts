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
    const pages = new ChannelPages(session, h.clock, schedule, history, () => {});
    const paths = () => h.fake.requests.filter(r => r.path.startsWith("/tv/")).map(r => r.path);
    return { ...h, pages, history, schedule, paths };
}

test("Recent rechecks missing stations, keeps viewing order and omits inaccessible and unplayable channels", async () => {
    const { history, pages, fake, paths } = await browser();
    for (const id of ["ch-001", "gone", "blocked", "ch-000"]) history.note(id);
    const watched = (id: string) => "/tv/on-now?channel_id=" + id + "&upcoming=5";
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
    const pending = history.list(core.session, schedule, new AbortController().signal, "ch-002");
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.select(profiles[1]!);
    late.release();
    assert.deepEqual(await pending, []);
});

test("Recent fills seven places in viewing order, skipping the current and revoked channels", async () => {
    const { core, history, schedule, fake, paths } = await browser();
    const watched = (id: string) => "/tv/on-now?channel_id=" + id + "&upcoming=5";
    for (let i = 9; i >= 0; i--) {
        const id = String(i);
        history.note(id);
        fake.script(watched(id), i === 3 ? problem(404, "not_found", "private") : answer([{ channel: { ...first.channel as object, id } }]));
    }
    const items = await history.list(core.session, schedule, new AbortController().signal, "0");
    assert.deepEqual(items.map(item => item.channel.id), ["1", "2", "4", "5", "6", "7", "8"]);
    assert.deepEqual(paths(), ["1", "2", "3", "4", "5", "6", "7", "8"].map(watched));
});
