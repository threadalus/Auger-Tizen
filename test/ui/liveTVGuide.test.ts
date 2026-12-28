import assert from "node:assert/strict";
import { after, test } from "node:test";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { signIn } from "./support/accounts.ts";
import { FakeEventsServer } from "./support/events.ts";
import { openTv, pauseTvClock, suiteBrowser, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });
const start = Date.parse("2026-01-02T18:00:00Z");
const iso = (time: number) => new Date(time).toISOString();
const sample = fixture("tv_program_read");
const base = fixture("tv_guide_page");
const zoneSettings = "/settings/values/effective?keys=tv.timezone";
const guide = (tv: Tv) => tv.fake.requests.filter(r => r.path.startsWith("/tv/guide?"));
const details = (tv: Tv) => tv.fake.requests.filter(r => r.path.startsWith("/tv/programs/"));
const select = (tv: Tv) => tv.page.keyboard.press("Enter");
const key = (tv: Tv, name: string) => tv.page.locator('[data-focus="' + name + '"]');
const on = (tv: Tv, name: string) => tv.eventually(async () => await tv.focused() === name, "focus on " + name);

function display(from: number, index: number) {
    const channel = { id: String(index), name: "Station " + index, number: String(index), mode: "live", listed: true, favorite: false };
    const times = index === 1 || index === 2 ? [0, 360] : Array.from({ length: 13 }, (_, i) => i * 30);
    const cells = times.slice(1).map((end, i) => {
        const start_at = iso(from + times[i]! * 60000), end_at = iso(from + end * 60000);
        const id = index + "-" + i;
        return { start_at, end_at, status: index === 2 ? "unavailable" : "program", program: {
            ...sample, id, channel_id: String(index), title: "Show " + id, start_at, end_at, media_item_id: undefined, image_url: "/art/guide-" + id,
        } };
    });
    return { channel, cells };
}

async function open(count = 320, timezone = "Future/City", source = "profile", events?: FakeEventsServer) {
    const tv = await openTv(browser, { packaged: true, time: start + 10 * 60000, async prepare(page) {
        if (timezone === "UTC") await (await page.context().newCDPSession(page)).send("Emulation.setTimezoneOverride", { timezoneId: "Australia/Melbourne" });
    } });
    tv.fake.catalog = new FakeCatalog();
    tv.fake.script(zoneSettings, { status: 200, body: {
        revision: 30, items: [{ key: "tv.timezone", value: timezone, source, definition_revision: 26 }],
    } });
    const state = { revision: "a", removed: -1, fail: false, count };
    tv.fake.extraRoutes.push((method, path) => {
        if (path === "/tv/capabilities") return { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live", "scheduled"] } };
        if (path.startsWith("/tv/guide?")) {
            if (state.fail) return problem(404, "not_found", "private");
            const query = new URLSearchParams(path.split("?")[1]);
            const from = Date.parse(query.get("start")!);
            const ids = Array.from({ length: state.count }, (_, i) => i).filter(id => id !== state.removed);
            if (query.has("around") && !ids.includes(Number(query.get("around")))) return problem(404, "not_found", "missing");
            const offset = query.has("around") ? Math.max(0, ids.indexOf(Number(query.get("around"))) - 20) : Number(query.get("offset"));
            const limit = Number(query.get("limit"));
            const items = query.get("q") === "missing" ? [] : ids.slice(offset, offset + limit).map(id => display(from, id));
            return { status: 200, body: { ...base, items, start: iso(from), end: iso(from + 21600000), server_time: iso(start + 600000),
                lineup_revision: state.revision, timezone, utc_offsets: [{ from: iso(from), utc_offset_seconds: timezone === "UTC" ? 0 : 19800 }],
                page: { has_more: items.length > 0 && offset + items.length < ids.length, next_cursor: "more" }, position: { offset, total: ids.length } } };
        }
        if (path.startsWith("/tv/programs/")) {
            const id = path.split("/").at(-1)!;
            return { status: 200, body: { ...sample, id, channel_id: id.split("-")[0], description: "Synopsis " + id, media_item_id: "movie:m0001" } };
        }
        if (path === "/tv/groups") return { status: 200, body: { ...fixture("tv_groups_list"), lineup_revision: state.revision } };
        if (path === "/tv/collections?include_hidden=true") return { status: 200, body: { ...fixture("tv_collections_list_with_hidden"), lineup_revision: state.revision } };
        if (path.startsWith("/tv/on-now?")) {
            const feed = fixture("tv_on_now");
            if (path.includes("q=night")) feed.items = [{ channel: { ...display(start, 3).channel,
                matched: { by: "upcoming", program_start_at: iso(start + 3600000), program_title: "Night" } }, reason: "no_program" }];
            return { status: 200, body: { ...feed, lineup_revision: state.revision } };
        }
        if (method === "PUT" || method === "DELETE") return { status: 204 };
        return undefined;
    });
    if (events) {
        events.advertiseTV(tv);
        await events.attach(tv);
    }
    await signIn(tv);
    await pauseTvClock(tv);
    await key(tv, "live").focus();
    return { tv, state };
}

test("a TV access change closes an open Guide panel and restores Home focus", async () => {
    const events = new FakeEventsServer();
    const { tv } = await open(5, "UTC", "profile", events);
    try {
        await events.acceptTV(tv);
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").waitFor();
        tv.fake.script("/tv/capabilities", { status: 200, body: fixture("tv_capabilities_disabled") });
        await events.send(tv, { type: "event", channel: "tv", event: "tv.guide_changed", data: null });
        await tv.eventually(async () => await key(tv, "live").count() === 0 && !tv.pendingReplies, "Guide revoked");
        assert.equal(await tv.page.locator(".browse .live-panel").count(), 0);
        assert.equal(await tv.focused(), "home");
        await tv.jump(250); // Let the outgoing route's inert 200 ms copy expire.
        assert.equal(await tv.page.locator(".live-panel").count(), 0);
        assert.equal(await tv.focused(), "home");
        assert.equal(guide(tv).length, 1);
        assert.equal(events.sockets.length, 1);
    } finally { await tv.page.context().close(); }
});

for (const [source, tick, range] of [
    ["default", "5:00 AM", "5:00 AM – 5:30 AM"],
    ["profile", "6:00 PM", "6:00 PM – 6:30 PM UTC"],
] as const) {
    test(`Guide zone with ${source} UTC on a Melbourne TV`, async () => {
        const { tv } = await open(5, "UTC", source);
        try {
            await select(tv);
            await on(tv, "channel:0");
            assert.equal(await tv.page.locator(".guide-tick").first().innerText(), tick);
            assert.equal((await tv.page.locator(".guide-times").innerText()).replace(/[\u2066-\u2069]/g, ""), range);
            await key(tv, "time").click();
            assert.equal(await tv.page.locator(".live-panel h2").count(), source === "profile" ? 1 : 0);
            await key(tv, "later").click();
            await on(tv, "channel:0");
            assert.deepEqual(tv.fake.requests.filter(r => r.path === zoneSettings).map(r => r.headers["x-profile-id"]), ["p-owner"]);
        } finally { await tv.page.context().close(); }
    });
}

test("Guide keeps an instant through a long broadcast and a gap, dwells once, and hands Back to the switch and bar", async () => {
    const { tv } = await open();
    try {
        await select(tv);
        await on(tv, "channel:0");
        assert.equal(guide(tv).length, 1);
        assert.equal(guide(tv)[0]?.headers["x-profile-id"], "p-owner");
        assert.match(await tv.page.locator(".guide-hero").innerText(), /GMT\+05:30/);
        const marker = tv.page.locator(".guide-now");
        const before = (await marker.boundingBox())!.x;
        const pictures: string[] = [];
        tv.page.on("request", r => { if (r.url().includes("/art/guide-")) pictures.push(r.url()); });
        for (const code of [39, 39, 39, 40, 40, 40]) await tv.remote(code);
        assert.match(await tv.page.locator(".guide-hero").innerText(), /Show 3-2/);
        await tv.jump(179);
        assert.equal(details(tv).length, 0);
        assert.equal(pictures.length, 0);
        await tv.jump(1);
        await tv.eventually(async () => (await tv.page.locator(".guide-hero").innerText()).includes("Synopsis 3-2"), "rested description");
        await tv.eventually(async () => pictures.length === 1, "one resting picture");
        await tv.eventually(() => tv.page.locator(".guide-art img").evaluate(img => (img as HTMLImageElement).naturalWidth > 0), "picture decoded");
        assert.deepEqual(details(tv).map(r => r.path), ["/tv/programs/3-2"]);
        await tv.jump(30000);
        assert.ok((await marker.boundingBox())!.x > before);
        assert.equal(pictures.length, 1);
        assert.equal(details(tv).length, 1);
        await tv.remote(10009);
        await on(tv, "guide");
        await tv.remote(40);
        assert.match(await tv.page.locator(":focus").innerText(), /Show 3-2/);
        for (const code of [37, 37, 37]) await tv.remote(code);
        assert.equal(await tv.focused(), "channel:3");
        await tv.remote(10009);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "live");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

function guideWithPictures(title: string, subtitle: string) {
    const summary = { media_item_id: "episode:voyage", type: "episode", title, genres: [], backdrop_url: "/art/guide-voyage" };
    const other = { ...summary, media_item_id: "episode:other", backdrop_url: "/art/guide-other" };
    const at = (minutes: number) => iso(start + minutes * 60000);
    function slot(from: number, to: number, channel: string, fields: Record<string, unknown>) {
        const range = { start_at: at(from), end_at: at(to) };
        return { ...range, status: "program", program: { ...sample, ...range, channel_id: channel, id: channel + "-" + from,
            title, subtitle, media_item_id: undefined, ...fields } };
    }
    return {
        ...base, start: at(0), end: at(360), server_time: at(10), page: { has_more: false },
        summaries: { [summary.media_item_id]: summary, [other.media_item_id]: other },
        items: [
            { channel: { ...display(start, 0).channel, logo_url: "/art/station-0" }, cells: [
                slot(0, 60, "0", { media_item_id: summary.media_item_id, is_live: true }),
                slot(60, 90, "0", { is_premiere: true }),
                { start_at: at(90), end_at: at(120), status: "block", block: { program_count: 8 } },
                { start_at: at(120), end_at: at(150), status: "unavailable" },
                slot(150, 180, "0", { listing: "none" }),
                slot(180, 360, "0", { is_new: true, image_url: "/art/guide-failed" }),
            ] },
            { channel: { ...display(start, 1).channel, logo_url: "/art/station-1" },
                cells: [slot(0, 360, "1", { media_item_id: other.media_item_id })] },
        ],
    };
}

test("Guide keeps wide and narrow cells text-only when the focused picture and station logos load", async () => {
    const { tv } = await open(2);
    try {
        const title = "The Long Voyage Across the Pacific and the Search for the Lost Expedition";
        const subtitle = "Landfall on the Uncharted Islands Beyond the Southern Ocean";
        const body = guideWithPictures(title, subtitle);
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body } : undefined);
        await tv.page.route("**/art/guide-failed", route => route.abort());
        const pictures: string[] = [];
        tv.page.on("request", request => {
            const path = new URL(request.url()).pathname;
            if (path.startsWith("/art/guide-")) pictures.push(path);
        });
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await on(tv, "program:0:" + start);
        await tv.jump(179);
        assert.equal(await tv.page.locator(".guide-grid img, .guide-hero img").count(), 0);
        assert.equal(details(tv).length, 0);
        assert.deepEqual(pictures, []);
        await tv.jump(1);
        await tv.eventually(async () => (await tv.page.locator(".guide-overview").innerText()) === "Synopsis 0-0", "focused description");
        const inline = tv.page.locator(".guide-cell img, .guide-cell .guide-thumb");
        assert.equal(await inline.count(), 0);
        await tv.eventually(() => tv.page.locator(".guide-station img, .guide-hero img").evaluateAll(images =>
            images.length === 4 && images.every(img => (img as HTMLImageElement).naturalWidth > 0)), "station logos and focused art");
        const art = tv.page.locator(".guide-art");
        const copy = tv.page.locator(".guide-copy");
        const copyBounds = () => copy.evaluate(node => [node.getBoundingClientRect().left, node.clientWidth]);
        const initialBounds = await copyBounds();
        assert.ok(initialBounds[1]! > 0);
        assert.equal(await art.locator("img").getAttribute("src"), "https://silo.example.test/art/guide-voyage");
        assert.equal(await tv.page.locator(".guide-info .live-tv-logo img").getAttribute("src"), "https://silo.example.test/art/station-0");
        assert.deepEqual(pictures, ["/art/guide-voyage"]);
        assert.deepEqual(details(tv).map(r => r.path), ["/tv/programs/0-0"]);

        for (const [minute, width, mark] of [[0, 506, "Live"], [60, 236, "Premiere"]] as const) {
            const cell = key(tv, "program:0:" + (start + minute * 60000));
            assert.equal(await cell.locator(".guide-program").textContent(), title);
            assert.equal(await cell.locator(".guide-subtitle").textContent(), "S2 · E5 · " + subtitle);
            assert.equal(await cell.locator(".live-tv-mark").textContent(), mark);
            assert.ok(await cell.locator(".live-tv-mark").isVisible());
            assert.equal(await cell.locator(".guide-label").evaluate(node => node.clientWidth), width);
            assert.deepEqual(await cell.locator("bdi").evaluateAll(lines => lines.map(line =>
                line.clientWidth > 0 && line.scrollWidth > line.clientWidth && getComputedStyle(line).textOverflow === "ellipsis")), [true, true]);
        }

        await tv.remote(39);
        await tv.jump(180);
        await tv.eventually(() => art.locator("img").evaluate(img => (img as HTMLImageElement).naturalWidth > 0), "missing art uses the station logo");
        assert.equal(await art.locator("img").getAttribute("src"), "https://silo.example.test/art/station-0");
        await tv.eventually(async () => (await copy.locator(".guide-overview").innerText()) === "Synopsis 0-60", "description without artwork");
        assert.deepEqual(await copyBounds(), initialBounds);
        for (const label of ["8 short programs", "Nothing scheduled", "No listings"]) {
            await tv.down(39, true);
            assert.equal(await tv.page.locator(":focus .guide-program").textContent(), label);
        }
        await tv.down(39, true);
        await tv.up(39);
        await on(tv, "program:0:" + (start + 180 * 60000));
        assert.equal(await tv.page.locator(":focus .live-tv-mark").textContent(), "New");
        await tv.jump(179);
        assert.equal(await tv.page.locator(".guide-hero img, .guide-grid img").count(), 0);
        assert.deepEqual(details(tv).map(r => r.path), ["/tv/programs/0-0", "/tv/programs/0-60"]);
        assert.deepEqual(pictures, ["/art/guide-voyage"]);
        await tv.jump(1);
        assert.equal(await art.locator(".browse-art-fallback").innerText(), "Station 0");
        assert.equal(await art.locator("img").count(), 0);
        assert.deepEqual(await copyBounds(), initialBounds);
        assert.equal(await copy.locator(".guide-title").textContent(), title);
        await tv.eventually(async () => (await copy.locator(".guide-overview").innerText()) === "Synopsis 0-180", "description after image error");
        assert.deepEqual(details(tv).map(r => r.path), ["/tv/programs/0-0", "/tv/programs/0-60", "/tv/programs/0-180"]);
        assert.deepEqual(pictures, ["/art/guide-voyage", "/art/guide-failed"]);
        assert.equal(await inline.count(), 0);
        assert.equal(guide(tv).length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("held arrows through 320 stations mount only visible rows and cells, without artwork or details per move", async () => {
    const { tv } = await open();
    try {
        const consumed = await trackReplyBodies(tv, "/tv/guide", 200);
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        for (let batch = 0; batch < 8; batch++) {
            const target = Math.min(319, batch * 40 + 39);
            const counts = await tv.page.evaluate(target => {
                let moves = 0;
                while (Number((document.activeElement as HTMLElement).dataset.channel) < target && moves < 40) {
                    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, keyCode: 40, repeat: true }));
                    moves++;
                }
                return [document.querySelectorAll(".guide-row").length, document.querySelectorAll(".guide-cell").length,
                    Number((document.activeElement as HTMLElement).dataset.channel)];
            }, target);
            assert.ok(counts[0]! <= 10 && counts[0]! > 0 && counts[1]! <= 70, JSON.stringify(counts));
            assert.equal(counts[2], target);
            if (target < 319) await tv.eventually(async () => await consumed() === batch + 2, "next guide page");
        }
        assert.equal(guide(tv).length, 8);
        assert.equal(details(tv).length, 0);
        assert.equal(await tv.page.locator(".guide-hero img").count(), 0);
        assert.equal(await tv.page.locator(".guide-cell img, .guide-station img").count(), 0);
        await tv.jump(180);
        await tv.eventually(async () => details(tv).length === 1, "one resting read");
        assert.equal(details(tv)[0]?.path, "/tv/programs/319-0");
        assert.match(await tv.page.locator(":focus").innerText(), /Show 319-0/);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Guide shows episode captions, expanded facts and channel progress above the description", async () => {
    const { tv } = await open(1);
    try {
        const row = display(start, 0);
        const [current, ...later] = row.cells;
        const summary = { media_item_id: "episode:landfall", type: "episode", title: "Landfall", genres: [], runtime: 52 };
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body: {
            ...base, end: iso(start + 21600000), server_time: iso(start + 600000), page: { has_more: false },
            position: { offset: 0, total: 1 }, summaries: { [summary.media_item_id]: summary },
            items: [{ channel: { ...row.channel, color: "indigo" }, cells: [
                { ...current, program: { ...current!.program, media_item_id: summary.media_item_id } }, ...later,
            ] }],
        } } : undefined);
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        assert.equal(await tv.page.locator(":focus .guide-subtitle").innerText(), "S2 · E5 · Landfall");
        const facts = "S2 · E5 · Landfall · TV-14 · 52m";
        assert.equal(await tv.page.locator(".guide-hero .guide-facts").innerText(), facts);
        await tv.remote(10252);
        await on(tv, "watch");
        await key(tv, "library").waitFor();
        assert.equal(await tv.page.locator(".guide-detail .guide-facts").innerText(), facts);
        const track = tv.page.locator(".guide-elapsed");
        const bar = (await track.boundingBox())!;
        const art = (await tv.page.locator(".guide-art").boundingBox())!;
        const description = (await tv.page.locator(".guide-overview").boundingBox())!;
        assert.ok(art.y + art.height < bar.y && bar.y + bar.height < description.y);
        const fill = track.locator(".live-tv-progress");
        assert.equal(await fill.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(129, 140, 248)");
        assert.ok(Math.abs((await fill.boundingBox())!.width / bar.width - 1 / 3) < .001);
        assert.equal(await tv.page.locator(".live-panel").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(21, 21, 25)");
        const actions = (await tv.page.locator(".live-choices").boundingBox())!;
        assert.ok((await key(tv, "watch").boundingBox())!.y >= actions.y + 16);
    } finally { await tv.page.context().close(); }
});

test("Guide details check library access, roll back a refused favorite, and never tune a future program", async () => {
    const { tv } = await open(4);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await tv.remote(39);
        await select(tv);
        await on(tv, "favorite");
        await key(tv, "library").waitFor();
        assert.equal(await key(tv, "watch").count(), 0);
        assert.equal(await tv.page.locator(".guide-elapsed").count(), 0);
        assert.equal(tv.fake.requests.filter(r => r.path.endsWith("/tune")).length, 0);
        tv.fake.script("/tv/favorites/0", problem(404, "not_found", "private"), { status: 204 }, { status: 204 });
        await select(tv);
        await tv.page.locator('[role="alert"]').waitFor();
        assert.match(await key(tv, "favorite").innerText(), /Add to favorites/);
        await select(tv);
        await tv.eventually(async () => (await key(tv, "favorite").innerText()).includes("Remove"), "favorite saved");
        await select(tv);
        await tv.eventually(async () => (await key(tv, "favorite").innerText()).includes("Add"), "favorite removed");
        assert.deepEqual(tv.fake.requests.filter(r => r.path.includes("favorites/0")).map(r => r.method), ["PUT", "PUT", "DELETE"]);
        await tv.remote(10009);
        await tv.eventually(async () => (await tv.page.locator(":focus").innerText()).includes("Show 0-1"), "focused broadcast");
        await tv.remote(37);
        await tv.remote(10252);
        await on(tv, "watch");
        await tv.remote(10009);
        assert.match(await tv.page.locator(":focus").innerText(), /Show 0-0/);
    } finally { await tv.page.context().close(); }
});

test("Live shares scope between panels, clears search before filters and remembers On Now on this TV", async () => {
    const { tv } = await open(4);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "group:News").click();
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /group=News/);
        await key(tv, "search-live").click();
        const input = tv.page.locator(".live-search-input");
        await input.fill("  missing ");
        await tv.jump(260);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path.includes("on-now") && r.path.includes("q=missing")), "search preview");
        await key(tv, "apply-search").click();
        await on(tv, "clear");
        await select(tv);
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /group=News/);
        assert.doesNotMatch(guide(tv).at(-1)!.path, /q=/);
        await tv.remote(10009);
        await tv.remote(39);
        await select(tv);
        await on(tv, "channel:ch-000");
        assert.equal(await tv.page.evaluate(() => localStorage.getItem("auger.liveView")), "onNow");
        assert.ok(tv.fake.requests.some(r => r.path === "/tv/on-now?limit=100&group=News"));
        await tv.remote(10009);
        await on(tv, "onNow");
        await tv.remote(37);
        await select(tv);
        await on(tv, "channel:0");
        assert.equal(await tv.page.evaluate(() => localStorage.getItem("auger.liveView")), "guide");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an unavailable guide retries, replaces a removed channel by position and keeps the time across a revision", async () => {
    const { tv, state } = await open(120);
    try {
        const read = await trackReplyBodies(tv, "/tv/guide", 200);
        state.fail = true;
        await select(tv);
        await on(tv, "retry");
        state.fail = false;
        await select(tv);
        await on(tv, "channel:0");
        for (const code of [39, 39, 39, 40, 40, 40]) await tv.remote(code);
        const reload = () => tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        state.revision = "b";
        await reload();
        await tv.eventually(async () => await read() === 2, "same channel on replacement guide");
        assert.match(await tv.page.locator(":focus").innerText(), /Show 3-2/);
        state.removed = 3;
        state.revision = "c";
        await reload();
        await tv.eventually(async () => await read() === 3, "nearest channel on replacement guide");
        assert.match(await tv.page.locator(":focus").innerText(), /Show 4-2/);
        assert.equal(guide(tv).length, 5);
        assert.equal(await key(tv, "retry").count(), 0);
        await tv.remote(10009);
        await reload();
        await tv.eventually(async () => await read() === 4, "reload leaves controls alone");
        assert.equal(await tv.focused(), "guide");
    } finally { await tv.page.context().close(); }
});

test("collection visibility handles refusal, hide and restore, and favorites share the same filter", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "collection:col-1").click();
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /collection_id=col-1/);
        const held = tv.fake.hold("/tv/collections?include_hidden=true");
        try {
            await key(tv, "scope").click();
            await tv.eventually(async () => tv.fake.heldReplies === 1, "collection list held");
            assert.equal(await key(tv, "collections").count(), 0);
        } finally { held.release(); }
        await key(tv, "collections").click();
        await on(tv, "hide:col-1");
        const toggle = key(tv, "hide:col-1");
        const path = "/tv/hidden-collections/col-1";
        tv.fake.script(path, problem(404, "not_found", "private"), { status: 204 }, { status: 204 });
        await select(tv);
        await tv.page.locator('[role="alert"]').waitFor();
        assert.equal(await toggle.getAttribute("aria-checked"), "true");
        await select(tv);
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "false", "hidden");
        await select(tv);
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "true", "restored");
        const writes = tv.fake.requests.filter(r => r.path === path);
        assert.deepEqual(writes.map(r => r.method), ["PUT", "PUT", "DELETE"]);
        assert.ok(writes.every(r => r.headers["x-profile-id"] === "p-owner"));
        await tv.remote(10009);
        await on(tv, "scope");
        await tv.eventually(async () => guide(tv).length === 3, "refresh after write");
        assert.doesNotMatch(guide(tv).at(-1)!.path, /collection_id/);
        await select(tv);
        await key(tv, "favorites").click();
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /favorites_only=true/);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("time menu contains focus, opens three hours later and returns to now", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(38);
        await on(tv, "time");
        await select(tv);
        await on(tv, "now");
        await tv.remote(38);
        assert.equal(await tv.focused(), "now");
        await key(tv, "later").click();
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /start=2026-01-02T21/);
        assert.equal(await tv.page.locator(".guide-now").isVisible(), false);
        await key(tv, "time").click();
        await select(tv);
        await on(tv, "channel:0");
        assert.match(guide(tv).at(-1)!.path, /start=2026-01-02T18/);
        assert.equal(await tv.page.locator(".guide-now").isVisible(), true);
    } finally { await tv.page.context().close(); }
});

for (const [by, station] of [["channel", 3], ["program", 71]] as const) {
    test(`Back after tuning a ${by} search result returns to that station without a channel switch`, async () => {
        const { tv } = await open(120);
        try {
            await select(tv);
            await on(tv, "channel:0");
            await tv.remote(39);
            await on(tv, "program:0:" + start);
            await key(tv, "search-live").click();
            const { channel, cells } = display(start, station);
            const result = { channel: { ...channel, matched: { by } }, now: { program: cells[0]!.program } };
            tv.fake.script("/tv/on-now?limit=100&q=show", { status: 200, body: { ...fixture("tv_on_now"), items: [result] } });
            await tv.page.locator(".live-search-input").fill("show");
            await tv.jump(260);
            const tune = "/tv/channels/" + station + "/tune";
            tv.fake.script(tune, { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: "live" } });
            await key(tv, "channel:" + station).click();
            await tv.eventually(async () => tv.fake.requests.some(r => r.path === tune), "search station handed to player");
            const read = await trackReplyBodies(tv, "/tv/guide", 200);
            await tv.remote(10009);
            await tv.eventually(async () => await read() === 1, "guide resumed");
            assert.equal(await tv.focused(), "channel:" + station);
            assert.equal(new URLSearchParams(guide(tv).at(-1)!.path.split("?")[1]).get("around"), String(station));
            assert.deepEqual(tv.fake.requests.filter(r => r.path.endsWith("/tune")).map(r => r.path), [tune]);
        } finally { await tv.page.context().close(); }
    });
}

test("a later search result lands on the requested broadcast and cancels a pending hero", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        await on(tv, "live-query");
        await tv.page.keyboard.type("night");
        await tv.jump(259);
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/tv/on-now?")).length, 0);
        await tv.jump(1);
        await tv.eventually(async () => await key(tv, "later:3").count() === 1, "upcoming match");
        await tv.remote(40);
        await tv.remote(40);
        await on(tv, "later:3");
        await select(tv);
        await on(tv, "program:3:" + (start + 3600000));
        assert.match(await tv.page.locator(":focus").innerText(), /Show 3-2/);
        assert.equal(details(tv).length, 0);
        assert.match(guide(tv).at(-1)!.path, /around=3/);
        assert.equal(await tv.page.locator(".guide-now").isVisible(), true);
        assert.match(guide(tv).at(-1)!.path, /start=2026-01-02T18/);
    } finally { await tv.page.context().close(); }
});

test("details follow airtime, the channel player returns to the program and Open in library uses the verified item", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await tv.remote(10252);
        await on(tv, "watch");
        tv.fake.script("/tv/channels/0/tune", { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: "live" } });
        await select(tv);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/tv/channels/0/tune"), "station handed to player");
        await tv.remote(10009);
        await on(tv, "program:0:" + start);
        await tv.remote(10252);
        await on(tv, "watch");
        await tv.eventually(async () => await key(tv, "library").count() === 1, "catalog verified before advancing clock");
        await tv.jump(20 * 60000);
        assert.equal(await key(tv, "watch").count(), 0);
        await on(tv, "favorite");
        await key(tv, "library").click();
        await tv.page.locator('[data-focus="resume"]').waitFor();
        assert.match(await tv.page.locator(".browse").innerText(), /MOVIE 0001/);
        assert.equal(tv.fake.requests.filter(r => r.path.endsWith("/tune")).length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a late search cannot replace its successor or reopen a covered panel", async () => {
    const { tv } = await open(5);
    const hold = tv.fake.hold("/tv/on-now?limit=100&q=old", true);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        const input = tv.page.locator(".live-search-input");
        await input.fill("old");
        await tv.jump(260);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "first search held");
        await input.fill("night");
        await tv.jump(260);
        await tv.eventually(async () => await key(tv, "later:3").count() === 1, "new results");
        hold.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "stale search released");
        assert.equal(await key(tv, "later:3").count(), 1);
        assert.equal(await input.inputValue(), "night");
        await tv.remote(65385);
        await on(tv, "search-live");
        assert.equal(await input.count(), 0);
        assert.equal(guide(tv).length, 1);
    } finally { hold.release(); await tv.page.context().close(); }
});
