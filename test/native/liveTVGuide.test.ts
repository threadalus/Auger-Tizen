import assert from "node:assert/strict";
import { test } from "node:test";
import { liveTV } from "../../src/api/liveTVOperations.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { LiveBrowse } from "../../src/ui/liveTVBrowse.ts";
import { loadGuide, gridCells, guideZone, destination, terms, windowStart } from "../../src/ui/liveTVGuide.ts";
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
