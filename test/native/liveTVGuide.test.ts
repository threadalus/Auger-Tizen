import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { LiveBrowse } from "../../src/ui/liveTVBrowse.ts";
import { loadGuide, gridCells, guideZone, destination, terms, windowStart } from "../../src/ui/liveTVGuide.ts";
import { guideTimes } from "../../src/ui/liveTVTime.ts";
import { facts } from "../../src/ui/liveTVView.ts";
import { registerSourceCatalogs } from "./support/catalogs.ts";
import { connected, signIn } from "./support/harness.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { settle } from "./support/clock.ts";

const start = Date.parse("2026-01-02T18:00:00Z");
const hour = 3600000;

test("Guide, On Now and search share the same encoded listing filters", () => {
    const listing = { group: "A/B", q: "one & two" };
    const spec = liveTV.guide(start, start + 6 * hour, listing, { limit: 40, cursor: "a/b" });
    assert.equal(spec.path, "/tv/guide?start=2026-01-02T18%3A00%3A00.000Z&end=2026-01-03T00%3A00%3A00.000Z&limit=40&include=summary&backdrop_width=640&cursor=a%2Fb&group=A%2FB&q=one%20%26%20two");
    assert.equal(liveTV.onNow(undefined, listing).path, "/tv/on-now?limit=100&group=A%2FB&q=one%20%26%20two");
    assert.equal(liveTV.onNow(undefined, { collection_id: "a+b" }).path, "/tv/on-now?limit=100&collection_id=a%2Bb");
    assert.equal(liveTV.onNow(undefined, { favorites_only: true }).path, "/tv/on-now?limit=100&favorites_only=true");
    assert.throws(() => liveTV.guide(start, start + 6 * hour + 1, {}, { limit: 40 }));
    assert.throws(() => liveTV.guide(start, start + hour, {}, { limit: 51 }));
    const page = spec.decode(fixture("tv_guide_block"));
    assert.equal(page.items[0]?.cells[0]?.program?.startAt, start - hour / 2);
    assert.equal(page.items[0]?.cells[1]?.count, 12);
    assert.equal(page.items[0]?.cells[1]?.program, undefined);
    assert.equal(page.summaries.get("movie:the-glass-horizon")?.year, 1995);
    assert.equal(page.summaries.get("movie:the-glass-horizon")?.runtimeMinutes, 112);
    assert.throws(() => spec.decode({ ...fixture("tv_guide_block"), end: new Date(start).toISOString() }), WireError);
    assert.throws(() => spec.decode({ ...fixture("tv_guide_block"), page: { has_more: true } }), WireError);
});

test("expanded guide facts add the library runtime without changing compact On Now facts", () => {
    const { now, next } = liveTV.onNow().decode(fixture("tv_on_now")).items[0]!;
    assert.equal(facts(now!), "Science Fiction · Thriller · 2024 · PG-13");
    assert.equal(facts(next!), "S2 E5 · Landfall · TV-14");
    assert.equal(facts(now!, "expanded"), "Science Fiction · Thriller · 2024 · PG-13 · 1h 52m");
    assert.equal(facts(next!, "expanded"), "S2 · E5 · Landfall · TV-14 · 52m");
    assert.equal(facts({ program: next!.program, summary: undefined }, "expanded"), "S2 · E5 · Landfall · TV-14");
    registerSourceCatalogs();
    setAppLanguage("es");
    try {
        assert.equal(facts(next!, "expanded"), "T2 · E5 · Landfall · TV-14 · 52 min");
    } finally { setAppLanguage(null); }
});

test("Guide actions validate the requested program, decode hidden choices and send idempotent Profile writes", () => {
    const program = liveTV.program("prog-1", "ch-000");
    assert.equal(program.decode(fixture("tv_program_read")).mediaItemId, "episode:the-long-voyage-s02e05");
    assert.throws(() => program.decode({ ...fixture("tv_program_read"), channel_id: "other" }), WireError);
    assert.throws(() => program.decode({ ...fixture("tv_program_read"), id: "other" }), WireError);
    assert.equal(liveTV.program("p/1", "ch-000").path, "/tv/programs/p%2F1");
    assert.equal(liveTV.groups("a/b").path, "/tv/groups?cursor=a%2Fb");
    assert.equal(liveTV.groups().decode(fixture("tv_groups_list")).items[1]?.name, "Sports");
    assert.equal(liveTV.collections().path, "/tv/collections?include_hidden=true");
    assert.equal(liveTV.collections().decode(fixture("tv_collections_list_with_hidden")).items[1]?.hidden, true);
    for (const set of [true, false]) {
        for (const kind of ["favorites", "hidden-collections"] as const) {
            const write = liveTV.mark(kind, "1/a", set);
            assert.equal(write.method, set ? "PUT" : "DELETE");
            assert.equal(write.path, "/tv/" + kind + "/1%2Fa");
            assert.equal(write.retry, "safe");
            assert.equal(write.replayAfterRefresh, true);
            assert.equal(write.successStatus, 204);
        }
    }
});

const end = start + 6 * hour;
const iso = (ms: number) => new Date(ms).toISOString();
const chunk = (from: number, to: number, ids: string[], cursor?: string, revision = "one") => ({
    status: 200, body: { ...fixture("tv_guide_page"), start: iso(from), end: iso(to), position: undefined,
        page: { has_more: !!cursor, next_cursor: cursor }, lineup_revision: revision,
        items: ids.map(id => ({
            channel: { id, name: id, mode: "live", favorite: false, listed: true },
            cells: [{ start_at: iso(from), end_at: iso(to), status: "program", program: {
                ...fixture("tv_program_read"), channel_id: id, start_at: iso(start - hour), end_at: iso(end + hour),
            } }],
        })),
    },
});

async function rig() {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list())[0]!);
    const controller = new AbortController();
    const path = (from: number, cursor?: string) => liveTV.guide(from, end, {}, { limit: cursor ? 39 : 40, cursor }).path;
    return { ...h, controller, path, read: () => loadGuide(h.core.session, h.clock, controller.signal, {}, start, { limit: 40 }) };
}

test("each guide pass joins on its earliest returned end and merges repeated broadcasts without changing their real times", async () => {
    const { read, path, fake } = await rig();
    const cut = start + 2 * hour;
    fake.script(path(start), chunk(start, end, ["a"], "more"));
    fake.script(path(start, "more"), chunk(start, cut, ["b"]));
    fake.script(path(cut), chunk(cut, end, ["a", "b"]));
    const guide = await read();
    assert.deepEqual(guide.items.map(row => [row.channel.id, row.cells.length, row.cells[0]?.end, row.cells[0]?.program?.startAt]),
        [["a", 1, end, start - hour], ["b", 1, end, start - hour]]);
    const reads = fake.requests.filter(r => r.path.startsWith("/tv/guide"));
    assert.deepEqual(reads.map(r => r.path), [path(start), path(start, "more"), path(cut)]);
    assert.ok(reads.every(r => r.headers["x-profile-id"] === "p-owner"));
});

test("a changed guide or expired cursor discards the entire previous pass, and a loop fails closed", async () => {
    const { read, path, fake } = await rig();
    const before = chunk(start, end, ["a"], "more");
    fake.script(path(start), before, before, chunk(start, end, ["c"], undefined, "new"));
    fake.script(path(start, "more"), problem(400, "invalid_cursor", "expired"), chunk(start, end, ["b"], undefined, "new"));
    assert.deepEqual((await read()).items.map(row => row.channel.id), ["c"]);
    assert.equal(fake.requests.filter(r => r.path.startsWith("/tv/guide")).length, 5);
    fake.script(path(start), before);
    fake.script(path(start, "more"), chunk(start, end, ["b"], "more"));
    await assert.rejects(read());
    assert.equal(fake.requests.filter(r => r.path.startsWith("/tv/guide")).length, 7);
});

test("cancelling an uncooperative guide response never follows its cursor", async () => {
    const { read, path, fake, controller } = await rig();
    const held = fake.hold(path(start), true);
    fake.script(path(start), chunk(start, end, ["a"], "more"));
    const result = read();
    await settle();
    controller.abort();
    held.release();
    await assert.rejects(result);
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/tv/guide")).map(r => r.path), [path(start)]);
});

test("Guide reuses clock, date and zone formatters across different programme times", t => {
    const format = t.mock.method(Intl, "DateTimeFormat");
    const times = guideTimes(start, start + 6 * hour, () => "Europe/Berlin");
    assert.equal(times.tick(start, hour), "7:00 PM");
    const setup = format.mock.callCount();
    for (let i = 1; i <= 30; i++) {
        const time = start + i * 60000;
        assert.equal(times.range(time, time + hour).start, "7:" + String(i).padStart(2, "0") + " PM");
        times.tick(time, hour);
    }
    assert.equal(format.mock.callCount(), setup);
});

test("the guide uses each UTC offset on an unknown zone and combines only adjacent broadcasts under five minutes", () => {
    const page = liveTV.guide(start, end, {}, { limit: 40 }).decode(fixture("tv_guide_offset_change"));
    const zone = guideZone({ ...page, timezone: "Future/City" });
    const change = Date.parse("2026-03-29T01:00:00Z");
    assert.equal(zone(change - 1), 3600);
    assert.equal(zone(change), 7200);
    assert.equal(guideZone({ ...page, timezone: "Europe/Berlin" })(change), "Europe/Berlin");
    const program = liveTV.program("prog-1", "ch-000").decode(fixture("tv_program_read"));
    const cells = [0, 1, 2, 7, 8].map((m, i, all) => {
        const from = start + m * 60000, to = start + (all[i + 1] ?? 9) * 60000;
        return { start: from, end: to, program: { ...program, id: String(i), startAt: from, endAt: to } };
    });
    assert.deepEqual(gridCells(cells).map(cell => [cell.count, cell.program?.id, (cell.end - start) / 60000]),
        [[2, undefined, 2], [undefined, "2", 7], [2, undefined, 9]]);
    const rows = ["a", "b", "c"].map(id => ({ channel: { id } }));
    assert.equal(destination(rows, { channel: "missing", previous: "a", index: 8 }, 6), 0);
    assert.equal(destination(rows, { channel: "missing", previous: "gone", index: 8 }, 6), 2);
    assert.equal(terms("  one  two three four five six seven eight nine  "), "one two three four five six seven eight");
    assert.equal(Array.from(terms("𐐷".repeat(202))).length, 200);
});

test("changing Profile during a shortened page prevents further reads under the next Authority", async () => {
    const { read, path, fake, core } = await rig();
    const held = fake.hold(path(start), true);
    fake.script(path(start), chunk(start, start + hour, ["a"]));
    const result = read();
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.clear();
    held.release();
    await assert.rejects(result);
    assert.deepEqual(fake.requests.filter(r => r.path.startsWith("/tv/guide")).map(r => r.path), [path(start)]);
});

test("a repeated channel does not create two focus targets for the same broadcast", async () => {
    const { read, path, fake } = await rig();
    fake.script(path(start), chunk(start, end, ["a", "a"]));
    await assert.rejects(read());
});

async function browse() {
    const h = await rig();
    const storage = new Map<string, string>();
    let paints = 0;
    const store = new LiveBrowse(h.core.session, h.clock, {
        getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    }, () => paints++, () => assert.fail("unexpected refusal"));
    const from = windowStart(h.clock.now());
    let revision = "a";
    let favorite = false;
    h.fake.extraRoutes.push((method, path) => {
        if (path === "/tv/favorites/0") {
            favorite = method === "PUT";
            revision = "b";
            return { status: 204 };
        }
        if (!path.startsWith("/tv/guide?")) return undefined;
        const query = new URLSearchParams(path.split("?")[1]);
        const offset = query.has("around") ? Math.max(0, Number(query.get("around")) - 20) : Number(query.get("offset"));
        const limit = Number(query.get("limit"));
        const ids = Array.from({ length: limit }, (_, i) => String(i + offset));
        const to = from + 6 * hour;
        const page = chunk(from, to, ids, "more", revision);
        return { status: 200, body: { ...page.body, server_time: iso(h.clock.now()), position: { offset, total: 500 },
            items: page.body.items.map(item => ({ channel: { ...item.channel, favorite: favorite && item.channel.id === "0" },
                cells: [{ status: "unavailable", start_at: iso(from), end_at: iso(to) }] })) } };
    });
    return { ...h, storage, store, paints: () => paints, change: () => { revision = "b"; },
        requests: () => h.fake.requests.filter(r => r.path.startsWith("/tv/")) };
}

const zoneSettings = "/settings/values/effective?keys=tv.timezone";
const chosenZone = { status: 200, body: {
    revision: 30, items: [{ key: "tv.timezone", source: "profile", value: "Europe/Berlin", definition_revision: 26 }],
} };

for (const view of ["guide", "onNow"] as const) for (const code of [404, 500, "network"] as const) {
    test(`${view} resets only a confirmed missing collection and keeps the search after ${code}`, async () => {
        const { store, fake, requests, clock } = await browse();
        store.view = view;
        store.filter = { kind: "collection", id: "gone", name: "Gone" };
        store.query = "news";
        const from = windowStart(clock.now());
        const list = (scope: { collection_id?: string }) => view === "guide"
            ? liveTV.guide(from, from + 6 * hour, { ...scope, q: "news" }, { limit: 40 }).path
            : liveTV.onNow(undefined, { ...scope, q: "news" }).path;
        const scoped = list({ collection_id: "gone" });
        if (code === "network") {
            fake.dropNextAnswer(scoped);
            fake.dropNextAnswer(scoped);
        } else fake.script(scoped, problem(code, code === 404 ? "not_found" : "server_error", "private"));
        if (view === "onNow") fake.script(list({}), { status: 200, body: fixture("tv_on_now") });
        const reading = store.refresh();
        await clock.advance(5000);
        await reading;
        assert.equal(store.query, "news");
        assert.equal(store.filter.kind, code === 404 ? "all" : "collection");
        assert.equal(store.readFailed, code !== 404);
        assert.equal(store.hasRows, code === 404);
        assert.deepEqual(requests().map(r => r.path), code === 404 ? [scoped, list({})] : code === "network" ? [scoped, scoped] : [scoped]);
        store.cover();
    });
}

test("closing a panel after a completed Guide event does not read the Guide again", async () => {
    const { store, change, requests } = await browse();
    await store.refresh();
    change();
    store.refreshOnChange();
    await settle();
    assert.equal(store.guide?.lineupRevision, "b");
    store.open({ kind: "time" });
    store.close();
    await settle();
    assert.equal(requests().filter(r => r.path.startsWith("/tv/guide?")).length, 2);
    store.cover();
});

test("opening a panel during a Guide event read catches up once when the panel closes", async () => {
    const { store, fake, change, requests } = await browse();
    await store.refresh();
    change();
    const held = fake.hold("/tv/guide");
    store.refreshOnChange();
    await settle();
    assert.equal(fake.heldReplies, 1);
    store.open({ kind: "time" });
    held.release();
    await settle();
    assert.equal(store.panel?.kind, "time");
    store.close();
    await settle();
    assert.equal(store.guide?.lineupRevision, "b");
    assert.equal(requests().filter(r => r.path.startsWith("/tv/guide?")).length, 3);
    store.cover();
});

test("a panel loading the old revision stays open while the Guide changes underneath it", async () => {
    const { store, fake, change, requests } = await browse();
    await store.refresh();
    const held = fake.hold("/tv/groups");
    const filters = (name: string) => ["a", "b"].map(lineup_revision => ({ status: 200, body: { ...fixture(name), lineup_revision } }));
    fake.script("/tv/groups", ...filters("tv_groups_list"));
    fake.script("/tv/collections?include_hidden=true", ...filters("tv_collections_list_with_hidden"));
    store.open({ kind: "filters", groups: [], collections: [], loading: false, failed: false });
    await settle();
    assert.equal(fake.heldReplies, 1);
    change();
    store.refreshOnChange();
    await settle();
    held.release();
    await settle();
    assert.equal(store.panel?.kind, "filters");
    assert.equal(store.panel.failed, false);
    assert.equal(store.panel.loading, false);
    assert.deepEqual(store.panel.groups.map(group => group.name), ["News", "Sports"]);
    assert.deepEqual(store.panel.collections.map(collection => collection.id), ["col-1", "col-2"]);
    assert.equal(requests().filter(r => r.path === "/tv/groups").length, 2);
    assert.equal(requests().filter(r => r.path === "/tv/collections?include_hidden=true").length, 2);
    assert.equal(store.guide?.lineupRevision, "b");
    assert.equal(requests().filter(r => r.path.startsWith("/tv/guide?")).length, 2);
    store.cover();
});

test("closing Search after an On Now event reuses the fresh rows and resumes schedule checks", async () => {
    const { store, fake, requests, clock } = await browse();
    store.view = "onNow";
    const path = liveTV.onNow().path;
    const reply = { status: 200, body: fixture("tv_on_now") };
    fake.script(path, reply, reply, reply);
    await store.refresh();
    store.open({ kind: "search", text: "", everywhere: false });
    store.refreshOnChange();
    await settle();
    assert.equal(store.panel?.kind, "search");
    store.close();
    await settle();
    const reads = () => requests().filter(r => r.path === path).length;
    assert.equal(reads(), 2);
    const boundary = store.onNow.rows[0]!.now!.program.endAt;
    await clock.advance(boundary - store.now);
    assert.equal(reads(), 3);
    store.cover();
});

test("a missing channel around the Guide position does not clear an existing collection", async () => {
    const { store, fake, requests } = await browse();
    store.filter = { kind: "collection", id: "sports", name: "Sports" };
    store.place = { channel: "gone", index: 4 };
    fake.extraRoutes.unshift((_, path) => path.includes("around=gone") ? problem(404, "not_found", "private") : undefined);
    await store.refresh();
    assert.equal(store.filter.kind, "collection");
    assert.equal(store.hasRows, true);
    assert.equal(requests().length, 2);
    assert.ok(requests().every(r => r.path.includes("collection_id=sports")));
    store.cover();
});

test("Guide retries a failed zone read on refresh, then shares the Profile choice with On Now", async () => {
    const { store, fake } = await browse();
    const reads = () => fake.requests.filter(r => r.path === zoneSettings);
    fake.script(zoneSettings, problem(404, "not_found", "private"), chosenZone);
    await store.refresh();
    assert.equal(store.guide!.zone(store.now), undefined);
    await store.nearEdge(28);
    assert.equal(store.guide!.items.length, 80);
    assert.equal(reads().length, 1);
    await store.refresh();
    assert.equal(store.guide!.zone(store.now), "Europe/Berlin");
    fake.script("/tv/on-now?limit=100", { status: 200, body: fixture("tv_on_now") });
    store.choose("onNow");
    await settle();
    assert.equal(store.onNow.loaded, true);
    store.choose("guide");
    await settle();
    assert.equal(store.guide!.zone(store.now), "Europe/Berlin");
    assert.deepEqual(reads().map(r => r.headers["x-profile-id"]), ["p-owner", "p-owner"]);
    store.cover();
});

test("a delayed settings reply cannot publish a guide after a Profile change", async () => {
    const { store, fake, core, paints } = await browse();
    fake.script(zoneSettings, chosenZone);
    const hold = fake.hold(zoneSettings, true);
    const pending = store.refresh();
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.clear();
    hold.release();
    await pending;
    assert.equal(store.guide, undefined);
    assert.equal(paints(), 0);
});

test("paging in both directions bounds retained rows and a new revision reloads around the last station", async () => {
    const { store, change, requests } = await browse();
    await store.refresh();
    for (let page = 1; page <= 7; page++) {
        const index = page * 40 - 1;
        store.place = { channel: String(index), index };
        await store.nearEdge(index - store.guide!.offset);
        assert.equal(store.guide?.items.length, Math.min(120, (page + 1) * 40));
        assert.equal(store.guide?.items.at(-1)?.channel.id, String(index + 40));
    }
    assert.equal(store.guide?.offset, 200);
    store.place = { channel: "201", index: 201 };
    await store.nearEdge(1);
    assert.equal(store.guide?.offset, 160);
    assert.equal(store.guide?.items.length, 120);
    change();
    store.place = { channel: "277", index: 277 };
    await store.nearEdge(117);
    await settle();
    assert.equal(store.guide?.lineupRevision, "b");
    assert.equal(store.guide?.items.length, 40);
    assert.equal(store.guide?.items[20]?.channel.id, "277");
    assert.equal(requests().length, 11);
    assert.match(requests().at(-1)!.path, /around=277/);
    store.cover();
});

test("a held page cannot commit across an identical later Guide visit or start another read when covered", async () => {
    const { store, fake, clock, change, paints, requests } = await browse();
    await store.refresh();
    const hold = fake.hold("/tv/guide", true);
    const pending = store.nearEdge(39);
    await settle();
    assert.equal(fake.heldReplies, 1);
    change();
    await store.refresh();
    hold.release();
    await pending;
    assert.equal(paints(), 2);
    assert.equal(store.guide?.lineupRevision, "b");
    assert.equal(store.guide?.items.length, 40);
    store.cover();
    await clock.advance(300000);
    assert.equal(requests().length, 3);
    assert.equal(paints(), 2);
});

for (const staleFirst of [true, false]) {
    test(`paging after a refresh ignores an old page that returns ${staleFirst ? "before" : "during"} the next read`, async () => {
        const { store, fake, requests } = await browse();
        await store.refresh();
        store.place = { channel: "27", index: 27 };
        const refresh = fake.hold("/tv/guide", true);
        const refreshing = store.refresh();
        await settle();
        const stale = fake.hold("/tv/guide", true);
        if (!staleFirst) fake.extraRoutes.unshift((_, path) => path.endsWith("&offset=40") ? problem(404, "not_found", "old page") : undefined);
        store.place = { channel: "28", index: 28 };
        const oldRead = store.nearEdge(28);
        await settle();
        assert.equal(fake.heldReplies, 2);
        refresh.release();
        await refreshing;
        assert.equal(store.guide?.offset, 7);
        if (staleFirst) { stale.release(); await oldRead; }
        const next = fake.hold("/tv/guide");
        store.place = { channel: "35", index: 35 };
        const currentRead = store.nearEdge(28);
        await settle();
        assert.equal(requests().length, 4);
        assert.match(requests().at(-1)!.path, /offset=47/);
        if (!staleFirst) { stale.release(); await oldRead; }
        assert.equal(store.failed, false);
        await store.nearEdge(29);
        assert.equal(requests().length, 4);
        next.release();
        await currentRead;
        assert.equal(store.guide?.items.at(-1)?.channel.id, "86");
        store.cover();
    });
}

async function closeDuringFavorite() {
    const h = await browse();
    const { store, fake } = h;
    await store.refresh();
    store.open({ kind: "menu", selection: store.selection(store.guide!.items[0]!) });
    const hold = fake.hold("/tv/favorites/0", true);
    const pending = store.mark("favorites", "0", true);
    await settle();
    assert.equal(fake.heldReplies, 1);
    store.close();
    return { ...h, hold, pending };
}

test("Back before a favorite reply reconciles the committed change on the open guide", async () => {
    const { store, hold, pending, requests } = await closeDuringFavorite();
    hold.release();
    await pending;
    await settle();
    assert.equal(store.panel, undefined);
    assert.equal(store.guide?.items[0]?.channel.favorite, true);
    assert.equal(store.guide?.lineupRevision, "b");
    assert.deepEqual(requests().map(r => r.method), ["GET", "PUT", "GET"]);
    store.cover();
});

for (const leave of ["cover", "profile"] as const) test("queued favorite presses after " + leave, async () => {
    const { store, hold, pending, core, requests, paints, clock } = await closeDuringFavorite();
    const second = store.mark("favorites", "0", false);
    store.cover();
    if (leave === "profile") core.profiles.clear();
    const before = paints();
    hold.release();
    await Promise.all([pending, second]);
    await clock.advance(60000);
    assert.equal(paints(), before);
    assert.deepEqual(requests().map(r => r.method), leave === "cover" ? ["GET", "PUT", "DELETE"] : ["GET", "PUT"]);
    if (leave === "cover") {
        await store.refresh();
        assert.equal(store.guide?.items[0]?.channel.favorite, false);
        store.cover();
    }
});

test("Back before the active collection is hidden restores the unfiltered guide", async () => {
    const { store, fake, requests } = await browse();
    store.filter = { kind: "collection", id: "col-1", name: "News" };
    await store.refresh();
    const { items } = liveTV.collections().decode(fixture("tv_collections_list_with_hidden"));
    store.open({ kind: "collections", groups: [], collections: items, loading: false, failed: false });
    const path = "/tv/hidden-collections/col-1";
    fake.script(path, { status: 204 });
    const hold = fake.hold(path, true);
    const pending = store.mark("hidden-collections", "col-1", true);
    await settle();
    assert.equal(fake.heldReplies, 1);
    store.close();
    hold.release();
    await pending;
    await settle();
    assert.equal(store.filter.kind, "all");
    assert.deepEqual(requests().map(r => r.method), ["GET", "PUT", "GET"]);
    assert.match(requests()[0]!.path, /collection_id=col-1/);
    assert.doesNotMatch(requests()[2]!.path, /collection_id/);
    store.cover();
});

for (const leave of ["cover", "profile"] as const) {
    test(`a delayed favorite reply after Back cannot refresh or paint after ${leave}`, async () => {
        const { store, hold, pending, core, requests, paints, clock } = await closeDuringFavorite();
        if (leave === "cover") store.cover();
        else core.profiles.clear();
        const before = paints();
        hold.release();
        await pending;
        await clock.advance(60000);
        assert.equal(paints(), before);
        assert.deepEqual(requests().map(r => r.method), ["GET", "PUT"]);
        assert.equal(store.guide?.items[0]?.channel.favorite, leave === "cover" ? false : undefined);
    });
}

test("On Now repeats an empty partial search after 1.5 seconds and stops on a complete result", async () => {
    const { store, clock, fake, requests } = await browse();
    const path = "/tv/on-now?limit=100&q=film";
    const page = fixture("tv_on_now");
    fake.script(path, { status: 200, body: { ...page, items: [], search_partial: true } }, { status: 200, body: page });
    store.choose("onNow", { kind: "all" }, "film");
    await settle();
    assert.equal(store.onNow.rows.length, 0);
    await clock.advance(1499);
    assert.equal(requests().length, 1);
    await clock.advance(1);
    assert.equal(requests().length, 2);
    assert.equal(store.onNow.rows.length, 3);
    await clock.advance(1500);
    assert.equal(requests().length, 2);
    store.cover();
});

test("Guide accepts an offset without inventing a channel total", () => {
    const decode = liveTV.guide(start, end, {}, { limit: 40 }).decode;
    const page = fixture("tv_guide_page");
    const legacy = decode({ ...page, position: undefined });
    assert.equal(legacy.offset, undefined);
    assert.equal(legacy.total, undefined);
    const partial = decode({ ...page, position: { offset: 40 } });
    assert.equal(partial.offset, 40);
    assert.equal(partial.total, undefined);
});

test("a reset that outlives its Profile cannot restore either listing", async () => {
    const { store, fake, core, paints } = await browse();
    await store.refresh();
    store.place = { index: 170, channel: "170" };
    await store.refresh();
    assert.equal(store.guide?.offset, 150);
    const held = fake.hold("/tv/guide", true);
    store.choose("guide");
    await settle();
    assert.equal(fake.heldReplies, 1);
    const before = paints();
    core.profiles.clear();
    held.release();
    await settle();
    assert.equal(store.guide, undefined);
    assert.equal(store.onNow.rows.length, 0);
    assert.equal(paints(), before);
});

test("a Guide tune cannot seed a failed On Now reset with another listing", async () => {
    const { store, fake } = await browse();
    const path = "/tv/on-now?limit=100";
    fake.script(path, { status: 200, body: fixture("tv_on_now") }, problem(404, "not_found", "private"));
    store.choose("onNow");
    await settle();
    store.choose("guide");
    await settle();
    store.scheduleForPlayer();
    store.cover();
    store.choose("onNow");
    await settle();
    assert.equal(store.onNow.failed, true);
    assert.deepEqual(store.onNow.rows.map(row => row.channel.id), ["ch-000", "ch-001", "ch-002"]);
    store.cover();
});

for (const view of ["guide", "onNow"] as const) for (const failed of [false, true]) {
    test(`a first ${view} read ${failed ? "that fails" : "that succeeds"} after focus moved is never left loading`, async () => {
        const { store, fake } = await browse();
        const path = view === "guide" ? "/tv/guide" : "/tv/on-now";
        store.view = view === "guide" ? "onNow" : "guide";
        if (view === "onNow") fake.script("/tv/on-now?limit=100", failed ? problem(404, "not_found", "private") : { status: 200, body: fixture("tv_on_now") });
        else if (failed) fake.extraRoutes.unshift((_method, route) => route.startsWith("/tv/guide?") ? problem(404, "not_found", "private") : undefined);
        const held = fake.hold(path, true);
        store.choose(view);
        await settle();
        assert.equal(fake.heldReplies, 1);
        store.place = { index: 170, channel: "170" };
        store.focusMoved("scope");
        held.release();
        await settle();
        assert.equal(store.readFailed, failed);
        assert.equal(store.hasRows, !failed);
        assert.equal(store.place.index, failed ? 170 : 0);
        store.cover();
    });
}

test("hiding the chosen collection drops both of its listings even when the next read fails", async () => {
    const { store, fake } = await browse();
    let failed = false;
    fake.extraRoutes.unshift((_method, route) => {
        if (route === "/tv/hidden-collections/c") return { status: 204 };
        if (failed && route.startsWith("/tv/")) return problem(404, "not_found", "private");
        return route.startsWith("/tv/on-now?") ? { status: 200, body: fixture("tv_on_now") } : undefined;
    });
    store.choose("guide", { kind: "collection", id: "c", name: "C" });
    await settle();
    store.choose("onNow");
    await settle();
    assert.ok(store.guide);
    assert.equal(store.onNow.rows.length, 3);
    failed = true;
    await store.mark("hidden-collections", "c", true);
    assert.equal(store.filter.kind, "all");
    assert.equal(store.readFailed, true);
    assert.equal(store.guide, undefined);
    assert.equal(store.onNow.rows.length, 0);
    store.cover();
});

test("On Now that recovers by itself withdraws Retry", async () => {
    const { store, fake, clock } = await browse();
    const ok = { status: 200, body: fixture("tv_on_now") };
    fake.script("/tv/on-now?limit=100", ok, problem(404, "not_found", "private"), ok);
    store.choose("onNow");
    await settle();
    store.choose("guide");
    await settle();
    store.choose("onNow");
    await settle();
    assert.equal(store.retryReset, true);
    await clock.advance(20_000);
    assert.equal(store.readFailed, false);
    assert.equal(store.retryReset, false);
    store.cover();
});

test("choosing On Now during its own refresh reads again and returns to the first card", async () => {
    const { store, fake } = await browse();
    const ok = { status: 200, body: fixture("tv_on_now") };
    const path = "/tv/on-now?limit=100";
    fake.script(path, ok, ok, ok);
    store.choose("onNow");
    await settle();
    store.place = { channel: "ch-002", index: 2 };
    const held = fake.hold("/tv/on-now", true);
    void store.refresh();
    await settle();
    assert.equal(fake.heldReplies, 1);
    store.choose("onNow");
    held.release();
    await settle();
    assert.deepEqual(store.place, { index: 0 });
    assert.equal(fake.requests.filter(r => r.path === path).length, 3);
    store.cover();
});

test("a delayed Guide reset cannot replace On Now or a changed filter", async () => {
    const { store, fake, paints } = await browse();
    await store.refresh();
    store.place = { channel: "200", index: 200 };
    await store.refresh();
    const held = fake.hold("/tv/guide", true);
    store.choose("guide");
    await settle();
    assert.equal(fake.heldReplies, 1);
    fake.script("/tv/on-now?limit=100", { status: 200, body: fixture("tv_on_now") });
    store.choose("onNow");
    await settle();
    assert.equal(store.onNow.rows.length, 3);
    const before = paints();
    held.release();
    await settle();
    assert.equal(paints(), before);
    assert.equal(store.guide?.offset, 180);
    assert.equal(store.view, "onNow");
    store.choose("guide", { kind: "favorites" });
    assert.equal(store.onNow.rows.length, 0);
    assert.equal(store.loaded, false);
    await settle();
    assert.equal(store.guide?.offset, 0);
    store.cover();
});

const kinds = ["movie", "series", "sports", "news", "kids", "music", "documentary", "shopping"] as const;
const params = (path: string) => new URLSearchParams(path.split("?")[1]);
const kindQuery = (request: { path: string }) => params(request.path).get("program_kind");

async function kindBrowse(view: "guide" | "onNow") {
    const h = await browse();
    const state = { answer: "complete", ids: ["a", "b"], boundary: Infinity, first: "matching" };
    h.store.view = view;
    h.fake.extraRoutes.unshift((_, path) => {
        if (!/^\/tv\/(guide|on-now)\?/.test(path)) return;
        const q = params(path);
        const kind = q.get("program_kind");
        if (state.answer === "refused") return problem(422, "validation_failed", "program_kind");
        const partial = state.answer === "partial" || state.answer === "partial rows";
        const ids = state.answer === "partial" || state.answer === "empty" ? [] : state.ids;
        const now = h.clock.now();
        const from = q.has("start") ? Date.parse(q.get("start")!) : windowStart(now);
        const page = chunk(from, from + 6 * hour, ids);
        const filtered = kind && state.answer !== "old" && state.answer !== "ignored";
        const common = { server_time: iso(now), search_revision: filtered || q.has("q") ? "matches" : undefined,
            search_partial: partial, page: { has_more: false }, position: { offset: 0, total: ids.length } };
        const items = page.body.items.map(({ channel, cells }) => {
            const cell = cells[0]!;
            const first = channel.id === "a" ? state.first : "matching";
            const program = { ...cell.program, start_at: cell.start_at, end_at: cell.end_at,
                kind: state.answer === "ignored" ? undefined : first === "changed" ? "series" : kind ?? "movie" };
            if (first === "gap") return path.startsWith("/tv/guide?")
                ? { channel, cells: [{ start_at: cell.start_at, end_at: cell.end_at, status: "unavailable" }] }
                : { channel, reason: "no_program" };
            if (first === "block") return { channel, cells: [{ start_at: cell.start_at, end_at: cell.end_at, status: "block", block: { program_count: 3 } }] };
            if (path.startsWith("/tv/guide?")) return { channel, cells: [{ ...cell, program }] };
            if (channel.id !== "a" || state.boundary === Infinity) return { channel, now: { program } };
            const change = iso(state.boundary);
            return { channel, now: { program: { ...program, end_at: change } },
                next: { program: { ...program, id: "next", kind: "news", start_at: change } } };
        });
        return { status: 200, body: { ...page.body, ...common, items } };
    });
    return { ...h, state, ids: () => (view === "guide" ? h.store.guide?.items : h.store.onNow.rows)?.map(row => row.channel.id) };
}

for (const view of ["guide", "onNow"] as const) {
    test(view + " clears loaded rows from a deleted collection even when All fails to load", async () => {
        const { store, fake, requests, state, ids } = await kindBrowse(view);
        store.filter = { kind: "collection", id: "gone", name: "Gone", programKind: "movie" };
        await store.refresh();
        assert.deepEqual(ids(), ["a", "b"]);
        fake.extraRoutes.unshift((_, path) => params(path).get("collection_id") === "gone"
            ? problem(404, "not_found", "private") : undefined);
        state.answer = "refused";
        store.refreshOnChange();
        await settle();
        assert.deepEqual(store.filter, { kind: "all", programKind: "movie" });
        assert.equal(store.readFailed, true);
        assert.equal(store.hasRows, false);
        assert.equal(store.loaded, false);
        assert.deepEqual(requests().map(r => [params(r.path).get("collection_id"), kindQuery(r)]),
            [["gone", "movie"], ["gone", "movie"], [null, "movie"]]);
        store.cover();
    });

    test(view + " drops a deleted collection from a pending type change and keeps that type on events", async () => {
        const { store, fake, requests, ids, state } = await kindBrowse(view);
        await store.refresh();
        fake.extraRoutes.unshift((_, path) => params(path).get("collection_id") === "gone"
            ? problem(404, "not_found", "private") : undefined);
        store.choose(view, { kind: "collection", id: "gone", name: "Gone", programKind: "sports" });
        await settle();
        assert.deepEqual(store.filter, { kind: "all", programKind: "sports" });
        assert.equal(store.readFailed, false);
        assert.deepEqual(ids(), ["a", "b"]);
        state.ids = ["b"];
        store.refreshOnChange();
        await settle();
        assert.deepEqual(ids(), ["b"]);
        assert.deepEqual(requests().map(r => [params(r.path).get("collection_id"), kindQuery(r)]),
            [[null, null], ["gone", "sports"], [null, "sports"], [null, "sports"]]);
        store.cover();
    });

    test(view + " leaves Retry and partial type checks in charge when TV events arrive", async () => {
        const { store, state, requests, clock, ids } = await kindBrowse(view);
        await store.refresh();
        state.answer = "refused";
        store.choose(view, { kind: "all", programKind: "sports" });
        await settle();
        state.answer = "partial";
        store.refreshOnChange();
        await settle();
        assert.equal(store.readFailed, true);
        assert.deepEqual(requests().map(kindQuery), [null, "sports"]);
        store.retry();
        await settle();
        assert.equal(store.checking, true);
        state.answer = "complete";
        state.ids = ["c"];
        store.refreshOnChange();
        await clock.advance(1499);
        assert.deepEqual(ids(), ["a", "b"]);
        assert.deepEqual(requests().map(kindQuery), [null, "sports", "sports"]);
        await clock.advance(1);
        assert.deepEqual(ids(), ["c"]);
        assert.deepEqual(requests().map(kindQuery), [null, "sports", "sports", "sports"]);
        store.cover();
    });

    for (const first of ["changed", "gap"]) test(view + " accepts a filtered list across a " + (first === "changed" ? "type change" : "schedule gap"), async () => {
        const { store, state, ids, requests } = await kindBrowse(view);
        state.first = first;
        store.choose(view, { kind: "all", programKind: "movie" });
        await settle();
        assert.equal(store.readFailed, false);
        assert.equal(store.filter.programKind, "movie");
        assert.deepEqual(ids(), view === "guide" ? ["a", "b"] : ["b"]);
        assert.deepEqual(requests().map(kindQuery), ["movie"]);
        store.cover();
    });

    test(view + " checks type support independently of text search", async () => {
        const { store, state, ids, requests, clock } = await kindBrowse(view);
        state.answer = "ignored";
        store.choose(view, { kind: "all" }, "film");
        await settle();
        if (view === "guide") {
            store.showTime(3 * hour);
            await settle();
            assert.equal(store.guide?.start, windowStart(clock.now()) + 3 * hour);
        }
        store.place = { channel: "b", index: 1 };
        state.ids = ["c"];
        store.choose(view, { kind: "all", programKind: "movie" });
        await settle();
        assert.equal(store.readFailed, true);
        assert.equal(store.filter.programKind, undefined);
        assert.deepEqual(store.place, { channel: "b", index: 1 });
        assert.deepEqual(ids(), ["a", "b"]);
        state.answer = "partial";
        store.retry();
        await settle();
        assert.equal(store.checking, true);
        assert.deepEqual(ids(), ["a", "b"]);
        state.answer = "complete";
        await clock.advance(1500);
        assert.equal(store.readFailed, false);
        assert.equal(store.filter.programKind, "movie");
        assert.deepEqual(ids(), ["c"]);
        const limit = view === "guide" ? "40" : "100";
        assert.deepEqual(requests().filter(kindQuery).map(r => [kindQuery(r), params(r.path).get("q"), params(r.path).get("limit"), r.headers["x-profile-id"]]),
            [["movie", null, "1", "p-owner"], ["movie", null, "1", "p-owner"], ["movie", "film", limit, "p-owner"], ["movie", "film", limit, "p-owner"]]);
        store.cover();
    });

    test(view + " keeps a pending type change through a refused favorite", async () => {
        const { store, state, clock, fake, ids } = await kindBrowse(view);
        await store.refresh();
        fake.script("/tv/favorites/a", problem(404, "not_found", "private"));
        state.answer = "partial";
        store.choose(view, { kind: "all", programKind: "movie" });
        await settle();
        assert.equal(store.checking, true);
        await store.mark("favorites", "a", true);
        assert.equal(store.warning, "tv.favorite.saveFailed");
        assert.equal(store.checking, true);
        state.answer = "complete";
        state.ids = ["c"];
        await clock.advance(1500);
        assert.equal(store.checking, false);
        assert.equal(store.filter.programKind, "movie");
        assert.deepEqual(ids(), ["c"]);
        store.cover();
    });

    test(view + " clears a refusal while a different type loads", async () => {
        const { store, state, ids, fake, requests } = await kindBrowse(view);
        await store.refresh();
        state.answer = "refused";
        store.choose(view, { kind: "all", programKind: "movie" });
        await settle();
        assert.equal(store.readFailed, true);
        state.answer = "complete";
        state.ids = ["c"];
        const held = fake.hold(view === "guide" ? "/tv/guide" : "/tv/on-now");
        store.choose(view, { kind: "all", programKind: "news" });
        await settle();
        assert.equal(fake.heldReplies, 1);
        assert.equal(store.readFailed, false);
        assert.deepEqual(ids(), ["a", "b"]);
        held.release();
        await settle();
        assert.deepEqual(ids(), ["c"]);
        assert.deepEqual(requests().map(kindQuery), [null, "movie", "news"]);
        store.cover();
    });

    test(view + " sends every supported programme kind, combines channel filters and clears search first", async () => {
        const { store, requests, core } = await kindBrowse(view);
        for (const programKind of kinds) {
            store.choose(view, { kind: "favorites", programKind });
            await settle();
            assert.equal(store.filter.programKind, programKind);
        }
        assert.deepEqual(requests().map(kindQuery), kinds);
        assert.ok(requests().every(r => params(r.path).get("favorites_only") === "true" && r.headers["x-profile-id"] === "p-owner"));
        store.choose(view, { kind: "group", name: "A/B", programKind: "news" }, "local");
        await settle();
        store.clearFilter();
        await settle();
        store.choose(view, { kind: "collection", id: "one", name: "My channels", programKind: "music" });
        await settle();
        store.clearFilter();
        await settle();
        assert.deepEqual(requests().slice(8).map(r => {
            const q = params(r.path);
            return ["program_kind", "group", "collection_id", "q"].map(key => q.get(key));
        }), [["news", "A/B", null, "local"], ["news", "A/B", null, null], ["music", null, "one", null], [null, null, null, null]]);
        store.choose(view, { kind: "all", programKind: "kids" });
        await settle();
        assert.equal(store.filter.programKind, "kids");
        core.profiles.clear();
        assert.equal(store.filter.programKind, undefined);
        assert.equal(store.hasRows, false);
    });

    test(view + " keeps the applied kind and place through refusals, ignored filters and a stale response", async () => {
        const { store, fake, state, requests, ids, paints, clock } = await kindBrowse(view);
        store.choose(view, { kind: "all", programKind: "movie" });
        await settle();
        store.place = { channel: "b", index: 1 };
        state.ids = ["c"];
        for (const answer of ["refused", "old", "ignored"]) {
            state.answer = answer;
            store.choose(view, { kind: "all", programKind: "sports" });
            await settle();
            assert.deepEqual(ids(), ["a", "b"]);
            assert.equal(store.filter.programKind, "movie");
            assert.equal(store.readFailed, true);
            assert.deepEqual(store.place, { channel: "b", index: 1 });
        }
        state.answer = "complete";
        const held = fake.hold(view === "guide" ? "/tv/guide" : "/tv/on-now", true);
        store.retry();
        await settle();
        assert.equal(fake.heldReplies, 1);
        await clock.advance(31000);
        assert.deepEqual(ids(), ["a", "b"]);
        assert.equal(store.filter.programKind, "movie");
        state.ids = ["d"];
        store.choose(view, { kind: "all", programKind: "news" });
        await settle();
        const before = paints();
        held.release();
        await settle();
        assert.equal(paints(), before);
        assert.deepEqual(ids(), ["d"]);
        assert.deepEqual(store.place, { index: 0 });
        assert.equal(store.filter.programKind, "news");
        assert.equal(store.readFailed, false);
        assert.deepEqual(requests().map(kindQuery), ["movie", "sports", "sports", "sports", "sports", "news"]);
        store.cover();
    });

    test(view + " checks partial answers before showing empty, then finds newly matching channels on the clock", async () => {
        const { store, state, requests, ids, clock } = await kindBrowse(view);
        await store.refresh();
        state.answer = "partial";
        store.choose(view, { kind: "all", programKind: "shopping" });
        await settle();
        assert.equal(store.checking, true);
        assert.deepEqual(ids(), ["a", "b"]);
        assert.equal(store.filter.programKind, undefined);
        await clock.advance(1499);
        assert.deepEqual(requests().map(kindQuery), [null, "shopping"]);
        state.answer = "empty";
        await clock.advance(1);
        assert.equal(store.checking, false);
        assert.equal(store.filter.programKind, "shopping");
        assert.deepEqual(ids(), []);
        assert.equal(store.readFailed, false);
        state.answer = "complete";
        await clock.advance(29999);
        assert.deepEqual(requests().map(kindQuery), [null, "shopping", "shopping"]);
        await clock.advance(1);
        assert.deepEqual(ids(), ["a", "b"]);
        assert.deepEqual(requests().map(kindQuery), [null, "shopping", "shopping", "shopping"]);
        store.cover();
        await clock.advance(60000);
        assert.equal(requests().length, 4);
    });

    test(view + " repeats the kind after a stale cursor and on every page", async () => {
        const { store, fake, requests, ids } = await kindBrowse(view);
        let attempt = 0;
        fake.extraRoutes.unshift((_, path) => {
            if (!/^\/tv\/(guide|on-now)\?/.test(path)) return;
            const cursor = params(path).get("cursor");
            if (cursor && ++attempt === 1) return problem(400, "invalid_cursor", "changed");
            const from = Date.parse(params(path).get("start") ?? iso(start));
            const page = chunk(from, from + 6 * hour, [cursor ? "b" : "a"], cursor ? undefined : "more");
            const items = page.body.items.map(({ channel, cells }) => {
                const program = { ...cells[0]!.program, kind: "series", start_at: iso(from), end_at: iso(from + 6 * hour) };
                return view === "guide" ? { channel, cells: [{ ...cells[0], program }] } : { channel, now: { program } };
            });
            return { status: 200, body: { ...page.body, items, server_time: iso(from), search_revision: "filtered" } };
        });
        store.choose(view, { kind: "all", programKind: "series" });
        await settle();
        assert.deepEqual(ids(), ["a", "b"]);
        assert.deepEqual(requests().map(r => [kindQuery(r), params(r.path).get("cursor")]),
            [["series", null], ["series", "more"], ["series", null], ["series", "more"]]);
        store.cover();
    });
}

test("a cancelled type check cannot start the combined search under a new Profile", async () => {
    const { store, fake, core, requests, paints } = await kindBrowse("guide");
    const held = fake.hold("/tv/on-now", true);
    store.choose("guide", { kind: "all", programKind: "movie" }, "film");
    await settle();
    assert.equal(fake.heldReplies, 1);
    core.profiles.clear();
    const before = paints();
    held.release();
    await settle();
    assert.equal(paints(), before);
    assert.deepEqual(requests().map(r => r.path), ["/tv/on-now?limit=1&program_kind=movie"]);
    assert.equal(store.loaded, false);
});

test("Guide accepts a programme block and rechecks partial rows with a changed type", async () => {
    const { store, state, clock, requests } = await kindBrowse("guide");
    state.first = "block";
    store.choose("guide", { kind: "all", programKind: "movie" });
    await settle();
    assert.equal(store.guide?.items[0]?.cells[0]?.count, 3);
    state.first = "changed";
    state.answer = "partial rows";
    await store.refresh();
    assert.equal(store.readFailed, false);
    assert.equal(store.checking, true);
    assert.equal(store.guide?.items[0]?.cells[0]?.program?.kind, "series");
    state.answer = "complete";
    state.ids = ["b"];
    await clock.advance(1500);
    assert.equal(store.checking, false);
    assert.equal(store.guide?.items[0]?.channel.id, "b");
    assert.deepEqual(requests().map(kindQuery), ["movie", "movie", "movie"]);
    store.cover();
});

test("hiding the active collection keeps the programme type on reload", async () => {
    const { store, fake, requests } = await kindBrowse("guide");
    store.choose("guide", { kind: "collection", id: "c", name: "C", programKind: "sports" });
    await settle();
    fake.script("/tv/hidden-collections/c", { status: 204 });
    await store.mark("hidden-collections", "c", true);
    assert.deepEqual(store.filter, { kind: "all", programKind: "sports" });
    assert.deepEqual(requests().map(r => [r.method, params(r.path).get("collection_id"), kindQuery(r)]),
        [["GET", "c", "sports"], ["PUT", null, null], ["GET", null, "sports"]]);
    store.cover();
});

test("Guide keeps a reset to now pending through a partial empty type check", async () => {
    const { store, state, clock, requests, ids } = await kindBrowse("guide");
    store.choose("guide", { kind: "all", programKind: "movie" });
    await settle();
    store.showTime(3 * hour);
    await settle();
    const now = windowStart(clock.now());
    const shifted = now + 3 * hour;
    const place = { channel: "b", index: 1, instant: shifted };
    store.place = place;
    state.answer = "partial";
    store.choose("guide");
    await settle();
    assert.equal(store.checking, true);
    assert.equal(store.guide?.start, shifted);
    assert.deepEqual(store.place, place);
    state.answer = "complete";
    state.ids = ["c"];
    await clock.advance(1500);
    assert.equal(store.checking, false);
    assert.equal(store.guide?.start, now);
    assert.deepEqual(store.place, { index: 0 });
    assert.deepEqual(ids(), ["c"]);
    assert.deepEqual(requests().map(r => params(r.path).get("start")), [now, shifted, now, now].map(iso));
    store.cover();
});

test("a filtered Guide waits for paging, keeps the station and time and pages the applied kind during a change", async () => {
    const { store, fake, clock, requests } = await browse();
    fake.extraRoutes.unshift((_, path) => {
        if (!path.startsWith("/tv/guide?")) return;
        const q = params(path);
        const from = Date.parse(q.get("start")!);
        if (q.get("program_kind") === "shopping") return problem(422, "validation_failed", "program_kind");
        const offset = q.has("around") ? 10 : Number(q.get("offset"));
        const page = chunk(from, from + 6 * hour, Array.from({ length: 40 }, (_, i) => String(offset + i)));
        const items = page.body.items.map(row => ({ ...row, cells: row.cells.map(cell => ({ ...cell,
            program: { ...cell.program, start_at: cell.start_at, end_at: cell.end_at, kind: q.get("program_kind") } })) }));
        return { status: 200, body: { ...page.body, server_time: iso(clock.now()), items, search_revision: "one", position: { offset, total: 100 } } };
    });
    store.choose("guide", { kind: "all", programKind: "kids" });
    await settle();
    const place = { index: 30, channel: "30", instant: clock.now() + hour, program: true };
    store.place = place;
    await clock.advance(29000);
    const held = fake.hold("/tv/guide");
    const pending = store.nearEdge(30);
    await clock.advance(1000);
    assert.equal(fake.heldReplies, 1);
    assert.equal(requests().length, 2);
    held.release();
    await pending;
    await clock.advance(30000);
    assert.equal(params(requests()[2]!.path).get("around"), "30");
    assert.deepEqual(store.place, place);
    store.choose("guide", { kind: "all", programKind: "shopping" });
    await settle();
    assert.equal(store.readFailed, true);
    const changing = fake.hold("/tv/guide");
    store.choose("guide", { kind: "all", programKind: "music" });
    await settle();
    await store.nearEdge(35);
    assert.deepEqual(requests().map(kindQuery), ["kids", "kids", "kids", "shopping", "music", "kids"]);
    assert.equal(store.guide?.items.length, 80);
    assert.equal(store.filter.programKind, "kids");
    changing.release();
    await settle();
    assert.equal(store.filter.programKind, "music");
    assert.deepEqual(store.place, { index: 0 });
    store.cover();
});

test("On Now drops a different kind at the programme boundary even before another network read", async () => {
    const { store, state, clock, requests, ids, paints } = await kindBrowse("onNow");
    state.boundary = clock.now() + 1000;
    store.choose("onNow", { kind: "all", programKind: "movie" });
    await settle();
    const before = paints();
    await clock.advance(999);
    assert.deepEqual(ids(), ["a", "b"]);
    await clock.advance(1);
    assert.deepEqual(ids(), ["b"]);
    assert.equal(paints(), before + 1);
    assert.deepEqual(requests().map(kindQuery), ["movie"]);
    store.cover();
});

test("On Now has no rows when the last movie ends before the next read", async () => {
    const { store, state, clock, requests, ids } = await kindBrowse("onNow");
    state.ids = ["a"];
    state.boundary = clock.now() + 1000;
    store.choose("onNow", { kind: "all", programKind: "movie" });
    await settle();
    assert.deepEqual(ids(), ["a"]);
    assert.equal(store.hasRows, true);
    await clock.advance(1000);
    assert.equal(store.onNow.item("a")?.now?.program.kind, "news");
    assert.deepEqual(ids(), []);
    assert.equal(store.hasRows, false);
    assert.deepEqual(requests().map(kindQuery), ["movie"]);
    store.cover();
});

test("programme type comes only from the Server and does not repeat a genre in either language", () => {
    const decode = liveTV.program("prog-1", "ch-000").decode;
    const program = decode({ ...fixture("tv_program_read"), kind: "movie", categories: ["MOVIE", "pelÍCula", "Thriller"],
        episode_number: undefined, season_number: undefined, subtitle: undefined, year: undefined });
    assert.equal(program.kind, "movie");
    assert.equal(decode({ ...fixture("tv_program_read"), kind: "future", categories: ["Movie"] }).kind, undefined);
    registerSourceCatalogs();
    setAppLanguage("es");
    try {
        assert.equal(facts({ program, summary: undefined }, "expanded"), "Thriller · TV-14");
    } finally { setAppLanguage(null); }
});

test("Guide colour belongs to one Profile on this TV, while the kind belongs to the visit", async () => {
    const { core, clock, store, storage } = await kindBrowse("guide");
    const reopen = () => new LiveBrowse(core.session, clock, {
        getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    }, () => {}, () => assert.fail());
    assert.equal(store.guideColor, "type");
    store.setGuideColor("none");
    store.choose("guide", { kind: "all", programKind: "sports" });
    await settle();
    assert.equal(store.filter.programKind, "sports");
    const again = reopen();
    assert.equal(again.guideColor, "none");
    assert.equal(again.filter.programKind, undefined);
    const profiles = await core.profiles.list();
    core.profiles.select(profiles[1]!);
    const other = reopen();
    assert.equal(other.guideColor, "type");
    other.setGuideColor("channel");
    assert.equal(reopen().guideColor, "channel");
    core.profiles.select(profiles[0]!);
    assert.equal(reopen().guideColor, "none");
});

test("On Now removes a non-match even when its boundary coincides with a held 30-second refresh", async () => {
    const { store, state, clock, requests, ids, paints, fake } = await kindBrowse("onNow");
    state.boundary = clock.now() + 30000;
    store.choose("onNow", { kind: "all", programKind: "movie" });
    await settle();
    const before = paints();
    const held = fake.hold("/tv/on-now");
    state.ids = ["b", "c"];
    await clock.advance(30000);
    assert.equal(fake.heldReplies, 1);
    assert.deepEqual(ids(), ["b"]);
    assert.equal(paints(), before + 1);
    held.release();
    await settle();
    assert.deepEqual(ids(), ["b", "c"]);
    assert.deepEqual(requests().map(kindQuery), ["movie", "movie"]);
    store.cover();
});

for (const filter of [{ kind: "favorites" }, { kind: "group", name: "News" },
    { kind: "collection", id: "sports", name: "Sports" }, { kind: "all" }] as const) {
    const query = filter.kind === "all" ? "missing" : "";
    test("empty " + (query ? "search" : filter.kind) + " stays empty without Retry across Live views", async () => {
        const { store, state, requests } = await kindBrowse("guide");
        state.answer = "empty";
        store.choose("guide", filter, query);
        await settle();
        for (const view of ["onNow", "guide"] as const) {
            store.choose(view);
            await settle();
            assert.equal(store.loaded, true);
            assert.equal(store.hasRows, false);
            assert.equal(store.readFailed, false);
            assert.equal(store.retryReset, false);
            assert.deepEqual(store.filter, filter);
            assert.equal(store.query, query);
        }
        assert.equal(requests().length, 3);
        store.cover();
    });
}

test("a shared empty type stays empty when switching views, without offering Retry", async () => {
    const { store, state, requests } = await kindBrowse("guide");
    state.answer = "empty";
    store.choose("guide", { kind: "all", programKind: "shopping" });
    await settle();
    for (const view of ["onNow", "guide"] as const) {
        store.choose(view);
        await settle();
        assert.equal(store.loaded, true);
        assert.equal(store.hasRows, false);
        assert.equal(store.readFailed, false);
        assert.equal(store.retryReset, false);
        assert.equal(store.filter.programKind, "shopping");
    }
    assert.deepEqual(requests().map(kindQuery), ["shopping", "shopping", "shopping"]);
    store.cover();
});

for (const view of ["guide", "onNow"] as const) test(view + " keeps a loaded listing when the type check never finishes", async () => {
    const { store, state, requests, ids, clock } = await kindBrowse(view);
    await store.refresh();
    state.answer = "partial";
    store.choose(view, { kind: "all", programKind: "documentary" });
    await clock.advance(30000);
    assert.equal(store.checking, false);
    assert.deepEqual(ids(), ["a", "b"]);
    assert.equal(store.filter.programKind, undefined);
    assert.equal(store.readFailed, true);
    assert.deepEqual(requests().map(kindQuery), [null, ...Array(21).fill("documentary")]);
    state.answer = "complete";
    state.ids = ["c"];
    store.retry();
    await settle();
    assert.equal(store.filter.programKind, "documentary");
    assert.deepEqual(ids(), ["c"]);
    assert.equal(requests().length, 23);
    store.cover();
});

test("Guide from a covered player uses its updated Server clock and leaves one read to Browse", async () => {
    const { store, clock, requests } = await browse();
    await store.refresh();
    const station = store.guide!.items[0]!.channel;
    store.cover();
    const current = clock.now() + 10 * 60000;
    store.showMatch(station, current, false);
    await settle();
    assert.equal(requests().length, 1);
    assert.equal(store.now, current);
    assert.equal(store.place.instant, current);
    await store.refresh();
    assert.equal(requests().length, 2);
    assert.match(requests()[1]!.path, /around=0/);
    assert.equal(store.place.channel, "0");
    store.cover();
});

test("favorite presses update both views immediately and a refusal restores the last confirmation", async () => {
    const { store, fake, requests } = await browse();
    const page = fixture("tv_on_now");
    fake.script("/tv/on-now?limit=100", { status: 200, body: { ...page, items: [
        { channel: { id: "0", name: "Seven", mode: "live", listed: true, favorite: false }, reason: "no_program" },
    ] } });
    store.choose("onNow");
    await settle();
    store.choose("guide");
    await settle();
    const selection = store.selection(store.guide!.items[0]!);
    store.open({ kind: "menu", selection });
    const values = () => [selection.channel.favorite, store.guide?.items[0]?.channel.favorite, store.onNow.rows[0]?.channel.favorite];
    const path = "/tv/favorites/0";
    const writes = () => requests().filter(r => r.path === path).map(r => r.method);
    fake.script(path, { status: 204 }, problem(404, "not_found", "private"));
    const held = fake.hold(path, true);
    const first = store.mark("favorites", "0", true);
    await settle();
    assert.equal(fake.heldReplies, 1);
    assert.deepEqual(values(), [true, true, true]);
    store.refreshOnChange();
    await settle();
    assert.deepEqual(values(), [true, true, true]);
    const second = store.mark("favorites", "0", false);
    assert.deepEqual(values(), [false, false, false]);
    assert.deepEqual(writes(), ["PUT"]);
    held.release();
    await Promise.all([first, second]);
    assert.deepEqual(writes(), ["PUT", "DELETE"]);
    assert.deepEqual(values(), [true, true, true]);
    assert.equal(store.warning, "tv.favorite.saveFailed");
    store.cover();
});

test("a refused collection change warns for five seconds, even after Back", async () => {
    const { store, fake, clock } = await browse();
    store.open({ kind: "collections", groups: [], collections: [], loading: false, failed: false });
    await settle();
    fake.script("/tv/hidden-collections/1", problem(404, "not_found", "private"));
    const held = fake.hold("/tv/hidden-collections/1", true);
    const saving = store.mark("hidden-collections", "1", true);
    await settle();
    store.close();
    await settle();
    held.release();
    await saving;
    await settle();
    assert.equal(store.warning, "tv.collections.saveFailed");
    await clock.advance(4_999);
    assert.equal(store.warning, "tv.collections.saveFailed");
    await clock.advance(1);
    assert.equal(store.warning, undefined);
    store.cover();
});

test("return to the launch station after several tunes restores the original Guide window and programme", async () => {
    const { store } = await browse();
    await store.refresh();
    const origin = { channel: "7", index: 7, instant: store.now + hour, program: true, ahead: true, left: 270, top: 5 };
    store.place = { ...origin };
    store.scheduleForPlayer();
    store.cover();
    store.selectChannel("7");
    store.selectChannel("101");
    assert.equal(store.place.channel, "101");
    assert.equal(store.place.instant, undefined);
    store.selectChannel("21");
    store.selectChannel("7");
    assert.deepEqual(store.place, origin);
    store.selectChannel("21");
    assert.deepEqual(store.place, { channel: "21", previous: "7", index: 7 });
});

test("a Later match uses Guide for this visit and an explicit Guide choice saves the view", async () => {
    const { store, storage, fake } = await browse();
    fake.script("/tv/on-now?limit=100", { status: 200, body: fixture("tv_on_now") });
    await store.refresh();
    const station = store.guide!.items[0]!.channel;
    store.choose("onNow");
    await settle();
    store.showMatch(station, store.now + hour, false);
    await settle();
    assert.equal(store.view, "guide");
    assert.equal(storage.get("auger.liveView"), "onNow");
    store.choose("guide");
    assert.equal(storage.get("auger.liveView"), "guide");
    store.cover();
});
