import assert from "node:assert/strict";
import { after, test } from "node:test";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { signIn } from "./support/accounts.ts";
import { FakeEventsServer } from "./support/events.ts";
import { jumpUntil, openTv, pauseTvClock, suiteBrowser, trackReplyBodies, type Tv } from "./support/tv.ts";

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

async function open(count = 320, timezone = "Future/City", source = "profile", events?: FakeEventsServer, at = start, modes = ["live", "scheduled"]) {
    const tv = await openTv(browser, { packaged: true, time: at + 10 * 60000, async prepare(page) {
        if (timezone === "UTC") await (await page.context().newCDPSession(page)).send("Emulation.setTimezoneOverride", { timezoneId: "Australia/Melbourne" });
    } });
    tv.fake.catalog = new FakeCatalog();
    tv.fake.script(zoneSettings, { status: 200, body: {
        revision: 30, items: [{ key: "tv.timezone", value: timezone, source, definition_revision: 26 }],
    } });
    const state = { revision: "a", removed: -1, fail: false, count, position: "total" };
    tv.fake.extraRoutes.push((method, path) => {
        if (path === "/tv/capabilities") return { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: modes } };
        if (path.startsWith("/tv/guide?")) {
            if (state.fail) return problem(404, "not_found", "private");
            const query = new URLSearchParams(path.split("?")[1]);
            const from = Date.parse(query.get("start")!);
            const ids = Array.from({ length: state.count }, (_, i) => i).filter(id => id !== state.removed);
            if (query.has("around") && !ids.includes(Number(query.get("around")))) return problem(404, "not_found", "missing");
            const offset = query.has("around") ? Math.max(0, ids.indexOf(Number(query.get("around"))) - 20) : Number(query.get("offset"));
            const limit = Number(query.get("limit"));
            const items = query.get("q") === "missing" ? [] : ids.slice(offset, offset + limit).map(id => display(from, id));
            return { status: 200, body: { ...base, items, start: iso(from), end: iso(from + 21600000), server_time: iso(at + 600000),
                lineup_revision: state.revision, timezone, utc_offsets: [{ from: iso(from), utc_offset_seconds: timezone === "UTC" ? 0 : 19800 }],
                page: { has_more: items.length > 0 && offset + items.length < ids.length, next_cursor: "more" }, position: state.position === "none" ? undefined : { offset, total: state.position === "total" ? ids.length : undefined } } };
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

async function holdSelect(tv: Tv) {
    await tv.down(13);
    await tv.jump(500);
    await tv.up(13);
}

async function openDetails(tv: Tv) {
    await holdSelect(tv);
    assert.equal(await tv.focused(), "details");
    assert.deepEqual(await tv.page.locator(".action-popover [data-focus]").evaluateAll(nodes => nodes.map(n => n.dataset.focus)), ["details", "favorite"]);
    await select(tv);
}

async function moves(tv: Tv, count: number, code = 40) {
    return tv.page.evaluate(({ count, code }) => {
        for (let i = 0; i < count; i++) {
            document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, keyCode: code, repeat: true }));
        }
        return (document.activeElement as HTMLElement).dataset.focus;
    }, { count, code });
}

for (const target of ["station", "current", "past", "future", "card"]) test(`Play/Pause tunes the ${target} channel once`, async () => {
    const { tv } = await open(10);
    try {
        await select(tv);
        await on(tv, "channel:0");
        if (target === "card") {
            await key(tv, "onNow").click();
            await on(tv, "channel:ch-000");
        } else {
            await moves(tv, 3);
            if (target === "past") {
                await key(tv, "time").click();
                await key(tv, "earlier").click();
                await on(tv, "channel:3");
            }
            if (target !== "station") await tv.remote(39);
            if (target === "future") await tv.remote(39);
        }
        const tune = "/tv/channels/" + (target === "card" ? "ch-000" : "3") + "/tune";
        tv.fake.script(tune, { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: target === "card" ? "scheduled" : "live" } });
        await tv.down(10252);
        await tv.down(10252, true);
        await tv.up(10252);
        assert.equal(await tv.page.locator(".guide-detail").count(), 0);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === tune), "tuned the focused channel");
        assert.deepEqual(tv.fake.requests.filter(r => r.path.endsWith("/tune")).map(r => r.path), [tune]);
    } finally { await tv.page.context().close(); }
});

test("holding Select offers details then favorite and never tunes a station or card", async () => {
    const { tv } = await open(10);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await openDetails(tv);
        await on(tv, "watch");
        await tv.remote(10009);
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        await openDetails(tv);
        await on(tv, "watch");
        await tv.remote(10009);
        await on(tv, "channel:ch-000");
        await tv.remote(39);
        await holdSelect(tv);
        assert.equal(await tv.focused(), "favorite");
        assert.equal(await key(tv, "watch").count(), 0);
        assert.equal(await key(tv, "details").count(), 0);
        await select(tv);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/tv/favorites/ch-001"), "favorite saved");
        assert.equal(tv.fake.requests.filter(r => r.path.endsWith("/tune")).length, 0);
    } finally { await tv.page.context().close(); }
});

test("held Guide arrows skip unread pages, land at the same instant and reset the scoped shifted Guide", async () => {
    const { tv } = await open(500);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "group:News").click();
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        await tv.page.locator(".live-search-input").fill("show");
        await key(tv, "apply-search").click();
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").click();
        await on(tv, "channel:0");
        for (const code of [39, 39, 39]) await tv.remote(code);
        const held = tv.fake.hold("/tv/guide");
        try {
            await moves(tv, 499);
            assert.equal(await tv.page.locator(".guide-row :focus").count(), 1);
            assert.equal(await tv.page.locator(":focus").getAttribute("data-channel"), null);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "one pending page");
            assert.equal(guide(tv).length, 5);
        } finally { held.release(); }
        await on(tv, "program:499:" + (start + 4 * 3600000));
        assert.equal(guide(tv).length, 6);
        assert.match(guide(tv).at(-1)!.path, /offset=4[6-9]\d/);
        await tv.remote(10009);
        const read = await trackReplyBodies(tv, "/tv/guide", 200);
        await select(tv);
        await tv.eventually(async () => await read() === 1, "read the first page again");
        await tv.page.clock.runFor(260);
        assert.equal(await tv.focused(), "guide");
        const halfway = Number(await tv.page.locator(".browse .guide-station").first().getAttribute("data-channel"));
        assert.ok(halfway > 0 && halfway < 12, String(halfway));
        assert.equal(await tv.page.locator(".browse .guide-row").count(), 6);
        await tv.page.clock.runFor(350);
        assert.equal(await tv.focused(), "channel:0");
        assert.equal(await tv.page.locator(".guide-now").isVisible(), true);
        assert.equal(guide(tv).length, 7);
        const last = guide(tv).at(-1)!.path;
        assert.match(last, /start=2026-01-02T18.*group=News&q=show/);
        assert.doesNotMatch(last, /around=|offset=/);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Guide retries visible unread rows after two seconds without moving focus", async () => {
    const { tv, state } = await open(500);
    try {
        await select(tv);
        await on(tv, "channel:0");
        state.fail = true;
        const failed = await trackReplyBodies(tv, "/tv/guide", 404);
        const waiting = await moves(tv, 43);
        await tv.eventually(async () => await failed() === 1, "page failed");
        assert.equal(await tv.page.locator(":focus").getAttribute("data-channel"), null);
        state.fail = false;
        await tv.jump(1999);
        assert.equal(guide(tv).length, 2);
        assert.equal(await tv.focused(), waiting);
        await tv.jump(1);
        await on(tv, "channel:43");
        assert.equal(guide(tv).length, 3);
        assert.equal(guide(tv)[1]!.path, guide(tv)[2]!.path);
    } finally { await tv.page.context().close(); }
});

for (const position of ["none", "offset"] as const) test(`Guide with ${position} position only traverses loaded channels`, async () => {
    const { tv, state } = await open(80);
    try {
        state.position = position;
        await select(tv);
        await on(tv, "channel:0");
        const held = tv.fake.hold("/tv/guide");
        try {
            assert.equal(await moves(tv, 70), "channel:39");
            assert.equal(await tv.page.locator(".guide-row").count(), 6);
        } finally { held.release(); }
        await tv.eventually(async () => await key(tv, "channel:40").count() === 1, "second page joined");
        assert.equal(await moves(tv, 60), "channel:79");
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(600);
        assert.equal(await tv.focused(), "channel:0");
        assert.equal(guide(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("a failed or empty Guide reset keeps the shifted listing and control focus through Retry", async () => {
    const { tv, state } = await open(20);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").click();
        await on(tv, "channel:0");
        await tv.remote(40);
        await tv.remote(10009);
        state.fail = true;
        const failed = await trackReplyBodies(tv, "/tv/guide", 404);
        await select(tv);
        await tv.eventually(async () => await failed() === 1, "reset failed");
        assert.equal(await tv.focused(), "guide");
        assert.equal(await key(tv, "channel:1").count(), 1);
        assert.equal(await tv.page.locator(".guide-now").isVisible(), false);
        await key(tv, "retry").focus();
        await select(tv);
        await tv.eventually(async () => await failed() === 2, "retry failed");
        assert.equal(await tv.focused(), "retry");
        state.fail = false;
        state.count = 0;
        const read = await trackReplyBodies(tv, "/tv/guide", 200);
        await select(tv);
        await tv.eventually(async () => await read() === 1, "empty reset");
        assert.equal(await tv.focused(), "retry");
        assert.equal(await key(tv, "channel:1").count(), 1);
        state.count = 20;
        await select(tv);
        await on(tv, "channel:0");
        assert.equal(await tv.page.locator(".guide-now").isVisible(), true);
    } finally { await tv.page.context().close(); }
});

test("a late reset cannot move focus from the filter or overwrite a new listing", async () => {
    const { tv, state } = await open(10);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").click();
        await on(tv, "channel:0");
        const held = tv.fake.hold("/tv/guide", true);
        const read = await trackReplyBodies(tv, "/tv/guide", 200);
        try {
            await key(tv, "guide").click();
            await tv.eventually(async () => tv.fake.heldReplies === 1, "reset held");
            await tv.remote(39);
            await tv.remote(39);
            assert.equal(await tv.focused(), "scope");
        } finally { held.release(); }
        await tv.eventually(async () => await read() === 1, "late answer");
        assert.equal(await tv.focused(), "scope");
        assert.equal(await tv.page.locator(".guide-now").isVisible(), false);
        const stale = tv.fake.hold("/tv/guide", true);
        try {
            await key(tv, "guide").click();
            await tv.eventually(async () => tv.fake.heldReplies === 1, "second reset held");
            await key(tv, "scope").click();
            state.fail = true;
            await key(tv, "favorites").click();
            await key(tv, "retry").waitFor();
            assert.equal(await tv.focused(), "scope");
            assert.equal(await tv.page.locator(".browse .guide-row").count(), 0);
        } finally { stale.release(); }
        await tv.jump(300);
        assert.equal(await tv.focused(), "scope");
        assert.equal(await tv.page.locator(".guide-row").count(), 0);
        assert.match(guide(tv).at(-1)!.path, /favorites_only=true/);
    } finally { await tv.page.context().close(); }
});

async function guideBurst(tv: Tv, events: FakeEventsServer) {
    const frame = { type: "event", channel: "tv", data: { lineup_revision: "b" } };
    await events.send(tv, { ...frame, event: "tv.guide_changed" });
    await tv.jump(200);
    await events.send(tv, { ...frame, event: "tv.collections_changed" });
    await events.send(tv, { ...frame, event: "tv.guide_changed" });
    await tv.jump(100);
}

test("a Guide burst keeps a shifted, filtered programme and its scroll position, then follows the nearest station", async () => {
    const events = new FakeEventsServer();
    const { tv, state } = await open(38, "UTC", "profile", events);
    try {
        await events.acceptTV(tv);
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "group:News").click();
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").click();
        await on(tv, "channel:0");
        await moves(tv, 8);
        await moves(tv, 7, 39);
        const focused = await tv.focused();
        assert.match(focused!, /^program:8:/);
        const box = await tv.page.locator(".guide-cell:focus").boundingBox();
        const before = guide(tv).length;
        state.revision = "b";
        await guideBurst(tv, events);
        await tv.eventually(async () => guide(tv).length === before + 1 && !tv.pendingReplies, "one replacement guide");
        const query = new URLSearchParams(guide(tv).at(-1)!.path.split("?")[1]);
        assert.equal(query.get("group"), "News");
        assert.equal(query.get("start"), iso(start + 3 * 3600000));
        assert.equal(query.get("around"), "8");
        assert.equal(await tv.focused(), focused);
        assert.deepEqual(await tv.page.locator(".guide-cell:focus").boundingBox(), box);
        state.removed = 8;
        await guideBurst(tv, events);
        await on(tv, focused!.replace("program:8:", "program:9:"));
        assert.equal(guide(tv).length, before + 3);
    } finally { await tv.page.context().close(); }
});

for (const beforeRead of [true, false]) test(`a retired access check cannot refresh the Guide ${beforeRead ? "during a new burst" : "after its replacement"}`, async () => {
    const events = new FakeEventsServer();
    const { tv } = await open(8, "UTC", "profile", events);
    try {
        await events.acceptTV(tv);
        await select(tv);
        await on(tv, "channel:0");
        const probes = await trackReplyBodies(tv, "/tv/capabilities", 200);
        const slow = tv.fake.hold("/tv/capabilities", true);
        await guideBurst(tv, events);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "first probe waiting");
        if (beforeRead) {
            await events.send(tv, { type: "event", channel: "tv", event: "tv.guide_changed", data: null });
            slow.release();
            await tv.eventually(async () => await probes() === 1 && !tv.pendingReplies, "retired probe answered");
            await tv.page.clock.runFor(100);
            assert.equal(guide(tv).length, 1);
            await tv.jump(200);
            await tv.eventually(async () => guide(tv).length === 2, "replacement Guide arrived");
        } else {
            await guideBurst(tv, events);
            await tv.eventually(async () => guide(tv).length === 2 && tv.pendingReplies === 1, "new Guide arrived");
            slow.release();
        }
        await tv.eventually(async () => await probes() === 2 && !tv.pendingReplies, "older probe finished");
        await tv.page.clock.runFor(100);
        assert.equal(guide(tv).length, 2);
        assert.equal(await tv.focused(), "channel:0");
    } finally { await tv.page.context().close(); }
});

test("a Guide event refreshes behind Search without detaching the keyboard or dropping typed text", async () => {
    const events = new FakeEventsServer();
    const { tv } = await open(10, "UTC", "profile", events);
    try {
        await events.acceptTV(tv);
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        const input = tv.page.locator(".live-search-input");
        await input.fill("night");
        const typing = await input.elementHandle();
        await guideBurst(tv, events);
        await tv.eventually(async () => guide(tv).length === 2 && !tv.pendingReplies, "one background guide");
        assert.equal(await typing.evaluate(el => el === document.activeElement), true);
        assert.equal(await input.inputValue(), "night");
        await tv.page.keyboard.type("ly");
        assert.equal(await input.inputValue(), "nightly");
        await tv.remote(10009);
        await on(tv, "search-live");
        assert.equal(guide(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("On Now keeps a searched grid at the same card and scroll offset during a collection change", async () => {
    const events = new FakeEventsServer();
    const { tv } = await open(40, "UTC", "profile", events);
    try {
        await events.acceptTV(tv);
        await select(tv);
        await on(tv, "channel:0");
        const path = "/tv/on-now?limit=100&q=news";
        const items = Array.from({ length: 40 }, (_, i) => ({ channel: display(start, i).channel, reason: "no_program" }));
        const body = { ...fixture("tv_on_now"), items };
        tv.fake.script(path, { status: 200, body }, { status: 200, body: { ...body, lineup_revision: "b" } });
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        await key(tv, "search-live").click();
        await tv.page.locator(".live-search-input").fill("news");
        await key(tv, "apply-search").click();
        await on(tv, "channel:0");
        await moves(tv, 7);
        await tv.page.clock.runFor(400);
        const top = () => tv.page.locator(".live-tv-grid").evaluate(node => node.scrollTop);
        const before = await top();
        assert.ok(before > 0);
        const focused = await tv.focused();
        await guideBurst(tv, events);
        const reads = () => tv.fake.requests.filter(r => r.path === path).length;
        await tv.eventually(async () => reads() === 2 && !tv.pendingReplies, "one searched lineup refresh");
        await tv.page.clock.runFor(400);
        assert.equal(reads(), 2);
        assert.equal(await tv.focused(), focused);
        assert.equal(await top(), before);
    } finally { await tv.page.context().close(); }
});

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
        await tv.jump(300);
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

test("Guide keeps its picture and station logos behind each menu without programme reads", async () => {
    const { tv } = await open(2);
    try {
        const body = { ...guideWithPictures("Voyage", "Landfall"), lineup_revision: "a" };
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body } : undefined);
        await select(tv);
        await on(tv, "channel:0");
        const pictures = () => tv.page.locator(".guide-station img, .guide-hero img").evaluateAll(images =>
            images.map(img => (img as HTMLImageElement).naturalWidth ? (img as HTMLImageElement).src : ""));
        await key(tv, "scope").click();
        await key(tv, "group:News").waitFor();
        await tv.jump(500);
        assert.equal(details(tv).length, 0, "a menu opened first keeps the programme unread");
        await tv.remote(10009);
        await key(tv, "channel:0").focus();
        await tv.jump(180);
        await tv.eventually(async () => (await pictures()).filter(Boolean).length === 4 && !tv.pendingReplies, "preview loaded");
        const shown = await pictures();
        assert.equal(details(tv).length, 1);
        for (const panel of ["filters", "time", "menu"]) {
            if (panel === "menu") {
                await key(tv, "channel:0").focus();
                await holdSelect(tv);
                await tv.page.locator(".live-menu-scrim .action-popover.card-menu").waitFor();
                assert.equal(await tv.page.locator(".live-menu-scrim").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)", "hold menu has no dim scrim");
                assert.equal(await tv.page.locator(".browse-nav").evaluate(node => getComputedStyle(node).visibility), "visible", "top bar stays visible behind hold menu");
                assert.equal(await tv.page.locator('.live-behind [data-focus="channel:0"]').evaluate(node => node.classList.contains("card-menu-open")), true);
            } else {
                await key(tv, panel === "filters" ? "scope" : "time").click();
                await tv.page.locator(".live-cover." + panel).waitFor();
            }
            if (panel === "filters") await key(tv, "group:News").waitFor();
            await tv.jump(500);
            assert.equal(await tv.page.locator(".live-behind img").count(), 4, panel);
            await tv.eventually(async () => (await pictures()).every(Boolean), "drawn menu background");
            assert.deepEqual(await pictures(), shown);
            assert.equal(details(tv).length, 1);
            await tv.remote(10009);
        }
    } finally { await tv.page.context().close(); }
});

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
        assert.equal(await tv.page.locator(".guide-hero .program-kind").innerText(), "Series");
        assert.equal(await tv.page.locator(".guide-hero .guide-facts").innerText(), facts);
        await openDetails(tv);
        await on(tv, "watch");
        await key(tv, "library").waitFor();
        assert.equal(await tv.page.locator(".guide-detail .guide-facts").innerText(), facts);
        assert.equal(await tv.page.locator(".guide-detail .program-kind").innerText(), "Series");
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

for (const view of ["guide", "onNow"]) test(view + " announces a refused favorite for five seconds after Back without moving focus", async () => {
    const { tv } = await open(5);
    const id = view === "guide" ? "0" : "ch-000";
    const path = "/tv/favorites/" + id;
    const held = tv.fake.hold(path);
    try {
        tv.fake.script(path, problem(404, "not_found", "private"));
        await select(tv);
        await on(tv, "channel:0");
        if (view === "onNow") await key(tv, view).click();
        await on(tv, "channel:" + id);
        await holdSelect(tv);
        await key(tv, "favorite").click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "held favorite");
        // TVActionMenu.swift:72: choosing Favorite closes the hold menu immediately and returns focus to the anchor.
        assert.equal(await tv.page.locator(".action-popover.card-menu").count(), 0);
        await on(tv, "channel:" + id);
        const reads = () => tv.fake.requests.filter(r => r.path.startsWith(view === "guide" ? "/tv/guide?" : "/tv/on-now?")).length;
        const before = reads();
        held.release();
        await tv.eventually(async () => reads() === before + 1 && !tv.pendingReplies, "listing refreshed after refusal");
        const notice = tv.page.getByRole("alert").filter({ hasText: "Couldn’t update favorites." });
        await tv.eventually(async () => {
            const bounds = await notice.boundingBox();
            return !!bounds && bounds.x > 960 && bounds.y > 540;
        }, "favorite warning visible at bottom right after Back");
        assert.equal(await tv.focused(), "channel:" + id);
        await tv.jump(4999);
        assert.equal(await notice.isVisible(), true);
        await tv.jump(1);
        assert.equal(await notice.count(), 0);
        assert.equal(await tv.focused(), "channel:" + id);
        assert.equal(reads(), before + 1);
        assert.equal(tv.fake.requests.filter(r => r.path === path).length, 1);
    } finally { held.release(); await tv.page.context().close(); }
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
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/tv/favorites/0").length === 3 && !tv.pendingReplies, "favorite writes completed");
        assert.deepEqual(tv.fake.requests.filter(r => r.path.includes("favorites/0")).map(r => r.method), ["PUT", "PUT", "DELETE"]);
        await tv.remote(10009);
        await tv.eventually(async () => (await tv.page.locator(":focus").innerText()).includes("Show 0-1"), "focused broadcast");
        await tv.remote(37);
        await openDetails(tv);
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
        await tv.page.getByRole("alert").filter({ hasText: "Couldn’t update the collection." }).waitFor();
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

test("returning to Live after opening a Later match restores the chosen On Now view", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        await key(tv, "search-live").click();
        await key(tv, "live-query").fill("night");
        await tv.jump(260);
        await key(tv, "later:3").click();
        await on(tv, "program:3:" + (start + 3600000));
        assert.equal(await tv.page.evaluate(() => localStorage.getItem("auger.liveView")), "onNow");
        await key(tv, "home").click();
        await key(tv, "live").click();
        assert.equal(await key(tv, "onNow").getAttribute("aria-pressed"), "true");
        await on(tv, "channel:ch-000");
    } finally { await tv.page.context().close(); }
});

test("details follow airtime, the channel player returns to the program and Open in library uses the verified item", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await openDetails(tv);
        await on(tv, "watch");
        tv.fake.script("/tv/channels/0/tune", { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: "live" } });
        await select(tv);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/tv/channels/0/tune"), "station handed to player");
        await tv.remote(10009);
        await on(tv, "program:0:" + start);
        await openDetails(tv);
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

for (const mode of ["normal", "reduce", "performance"]) test(`Guide and On Now return to the top with ${mode} motion`, async () => {
    const { tv } = await open(40);
    try {
        if (mode === "performance") await tv.page.evaluate(() => document.documentElement.setAttribute("data-performance-mode", ""));
        if (mode === "reduce") await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await select(tv);
        await on(tv, "channel:0");
        await tv.down(40);
        await moves(tv, 6);
        await tv.jump(1700);
        await moves(tv, 10);
        const index = Number((await tv.focused())!.split(":")[1]);
        if (mode === "normal") assert.ok(index > 17 && index <= 22, String(index));
        else assert.equal(index, 17);
        await tv.up(40);
        await tv.remote(38);
        assert.equal(await tv.focused(), "channel:" + (index - 1));
        await tv.remote(10009);
        await select(tv);
        if (mode === "normal") {
            await tv.page.clock.runFor(260);
            assert.equal(await tv.focused(), "guide");
            assert.equal(await tv.page.locator(".guide-row").count(), 6);
            await tv.page.clock.runFor(350);
        }
        assert.equal(await tv.focused(), "channel:0");
        const items = Array.from({ length: 40 }, (_, i) => ({ channel: display(start, i).channel, reason: "no_program" }));
        tv.fake.script("/tv/on-now?limit=100", { status: 200, body: { ...fixture("tv_on_now"), items } });
        await key(tv, "onNow").click();
        await tv.page.locator(".live-tv-card:focus").waitFor();
        await moves(tv, 7);
        await tv.page.clock.runFor(400);
        const top = () => tv.page.locator(".live-tv-grid").evaluate(node => node.scrollTop);
        const previous = await top();
        assert.ok(previous > 0);
        await tv.remote(10009);
        await select(tv);
        if (mode === "normal") {
            await tv.page.clock.runFor(250);
            assert.equal(await tv.focused(), "onNow");
            const halfway = await top();
            assert.ok(halfway < previous && halfway > 0, String(halfway));
            await tv.page.clock.runFor(350);
        }
        assert.equal(await top(), 0);
        assert.equal(await tv.focused(), "channel:0");
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/tv/on-now?")).length, 1);
        assert.equal(guide(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("On Now keeps its own cards across failed and empty switch reads", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        await tv.remote(39);
        await key(tv, "guide").click();
        await on(tv, "channel:0");
        const path = "/tv/on-now?limit=100";
        const refused = problem(404, "not_found", "private");
        tv.fake.script(path, refused, refused, { status: 200, body: { ...fixture("tv_on_now"), items: [] } });
        await key(tv, "onNow").click();
        await key(tv, "retry").waitFor();
        assert.equal(await tv.focused(), "onNow");
        assert.equal(await tv.page.locator(".browse .live-tv-card").count(), 3);
        await key(tv, "retry").focus();
        const failed = await trackReplyBodies(tv, "/tv/on-now", 404);
        // Small steps: a whole 20 seconds more, before the page has read this answer, would start the read after it.
        await jumpUntil(tv, 1_000, async () => await failed() === 1, "the next read by itself fails");
        assert.equal(await tv.focused(), "retry");
        const read = await trackReplyBodies(tv, "/tv/on-now", 200);
        await key(tv, "retry").click();
        await tv.eventually(async () => await read() === 1, "empty On Now");
        assert.equal(await tv.focused(), "retry");
        assert.equal(await tv.page.locator(".browse .live-tv-card").count(), 3);
        await select(tv);
        await on(tv, "channel:ch-000");
        assert.equal(tv.fake.requests.filter(r => r.path === path).length, 5);
    } finally { await tv.page.context().close(); }
});

test("held Up crosses unread positions, and a reversal leaves the visible station focused", async () => {
    const { tv } = await open(500);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await tv.remote(39);
        await moves(tv, 499);
        await on(tv, "program:499:" + (start + 1800000));
        assert.equal(guide(tv).length, 3);
        const held = tv.fake.hold("/tv/guide", true);
        try {
            await moves(tv, 250, 38);
            assert.equal(await tv.page.locator(".guide-row :focus").count(), 1);
            assert.equal(await tv.page.locator(":focus").getAttribute("data-channel"), null);
            await moves(tv, 5);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "one earlier page");
        } finally { held.release(); }
        await on(tv, "program:254:" + (start + 1800000));
        assert.equal(guide(tv).length, 5);
        assert.equal(await tv.page.locator(".guide-row").count(), 6);
        assert.equal(details(tv).length, 0);
    } finally { await tv.page.context().close(); }
});

test("Guide drops a pending reset claim when the viewer moves away and back", async () => {
    const { tv } = await open(40);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "time").click();
        await key(tv, "later").click();
        await on(tv, "channel:0");
        const read = await trackReplyBodies(tv, "/tv/guide", 200);
        const held = tv.fake.hold("/tv/guide", true);
        try {
            await key(tv, "guide").click();
            await tv.eventually(async () => tv.fake.heldReplies === 1, "reset held");
            await tv.remote(39);
            await tv.remote(37);
            assert.equal(await tv.focused(), "guide");
        } finally { held.release(); }
        await tv.eventually(async () => await read() === 1, "old reset returned");
        assert.equal(await tv.focused(), "guide");
        assert.equal(await tv.page.locator(".guide-now").isVisible(), false);
    } finally { await tv.page.context().close(); }
});

test("an empty first On Now reset leaves focus on the switch and on Retry", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        const path = "/tv/on-now?limit=100";
        const empty = { status: 200, body: { ...fixture("tv_on_now"), items: [] } };
        tv.fake.script(path, empty, empty);
        await key(tv, "onNow").click();
        await key(tv, "retry").waitFor();
        assert.equal(await tv.focused(), "onNow");
        assert.match(await tv.page.locator(".browse .live-tv-state").innerText(), /No channels yet/);
        const read = await trackReplyBodies(tv, "/tv/on-now", 200);
        await key(tv, "retry").click();
        await tv.eventually(async () => await read() === 1, "still empty");
        assert.equal(await tv.focused(), "retry");
        await select(tv);
        await on(tv, "channel:ch-000");
        assert.equal(tv.fake.requests.filter(r => r.path === path).length, 3);
    } finally { await tv.page.context().close(); }
});

test("moving down during a Guide reset lines up the rows and half hours", async () => {
    const { tv } = await open(40);
    try {
        await select(tv);
        await on(tv, "channel:0");
        for (let i = 0; i < 8; i++) await tv.remote(39);
        await moves(tv, 22);
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(260);
        await tv.remote(40);
        const station = await tv.focused();
        await tv.page.clock.runFor(100);
        assert.equal(await tv.focused(), station);
        const layout = await tv.page.evaluate(() => ({
            rows: [...document.querySelectorAll<HTMLElement>(".guide-row")].map(row => parseFloat(row.style.top) % 84),
            ticks: [...document.querySelectorAll<HTMLElement>(".guide-tick")].map(tick => parseFloat(tick.style.left || tick.style.right) % 270),
        }));
        assert.deepEqual(layout.rows, [0, 0, 0, 0, 0, 0]);
        assert.equal(new Set(layout.ticks).size, 1);
        assert.equal(layout.ticks[0]! % 1, 0);
        assert.match(await key(tv, "time").innerText(), /:[03]0/);
    } finally { await tv.page.context().close(); }
});

test("choosing a programme at the edge during a Guide reset keeps it focused and the window full", async () => {
    const { tv } = await open(40);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.jump(10 * 60_000);
        for (let i = 0; i < 6; i++) await tv.remote(39);
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(418);
        await tv.remote(40);
        await tv.remote(39);
        const chosen = await tv.focused();
        assert.match(chosen!, /^program:/);
        await tv.page.clock.runFor(100);
        assert.equal(await tv.focused(), chosen);

        for (let i = 0; i < 12; i++) await tv.remote(39);
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(34);
        await tv.remote(40);
        await tv.page.clock.runFor(100);
        const edge = await tv.page.locator(".guide-row").first().evaluate(row => Math.max(...[...row.querySelectorAll<HTMLElement>(".guide-cell")]
            .map(cell => cell.offsetLeft + cell.offsetWidth)));
        assert.ok(edge >= 343 + 1420 - 6, String(edge));
    } finally { await tv.page.context().close(); }
});

test("moving down during an On Now reset lands on a visible first card", async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        const items = Array.from({ length: 40 }, (_, i) => ({ channel: display(start, i).channel, reason: "no_program" }));
        tv.fake.script("/tv/on-now?limit=100", { status: 200, body: { ...fixture("tv_on_now"), items } });
        await key(tv, "onNow").click();
        await tv.page.locator(".live-tv-card:focus").waitFor();
        await moves(tv, 7);
        await tv.page.clock.runFor(400);
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(250);
        await tv.remote(40);
        await tv.page.clock.runFor(400);
        assert.equal(await tv.focused(), "channel:0");
        assert.equal(await tv.page.locator(".live-tv-grid").evaluate(node => node.scrollTop), 0);
    } finally { await tv.page.context().close(); }
});

test("a programme change after an empty Guide reset leaves focus on Retry", async () => {
    const { tv, state } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await tv.remote(39);
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        state.count = 0;
        await key(tv, "guide").click();
        await key(tv, "retry").waitFor({ timeout: 5000 });
        await key(tv, "retry").focus();
        const before = await tv.page.locator(".guide-grid").elementHandle();
        await tv.jump(20 * 60_000);
        await tv.page.clock.runFor(31_000);
        assert.equal(await before!.evaluate(node => node.isConnected), false, "the programme change redrew the Guide");
        assert.equal(await tv.focused(), "retry");
        assert.equal(guide(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("moving down during a Guide reset keeps the chosen row mounted and focused", async () => {
    const { tv } = await open(40);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await moves(tv, 22);
        await tv.remote(10009);
        await select(tv);
        await tv.page.clock.runFor(260);
        await tv.remote(40);
        const station = await tv.focused();
        assert.match(station!, /^channel:[1-9]/);
        const focused = await tv.page.locator(":focus").elementHandle();
        await tv.page.clock.runFor(400);
        assert.equal(await focused!.evaluate(node => node.isConnected && node === document.activeElement), true);
        assert.equal(await tv.focused(), station);
        assert.equal(await tv.page.locator(".guide-row").count(), 6);
        assert.equal(guide(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

function filteredListings(tv: Tv) {
    const state = { refuse: false, partial: false, boundary: false };
    tv.fake.extraRoutes.unshift((_, path) => {
        const query = new URLSearchParams(path.split("?")[1]);
        const kind = query.get("program_kind");
        if (!kind) return;
        if (state.refuse) return problem(422, "validation_failed", "program_kind");
        const ids = state.partial || kind === "shopping" ? [] : [7, 8, 9];
        const from = Date.parse(query.get("start") ?? iso(start));
        const common = { server_time: iso(start + 600000), lineup_revision: "a", search_revision: "matches", search_partial: state.partial,
            page: { has_more: false }, position: { offset: 0, total: ids.length } };
        const items = ids.map(id => {
            const { channel, cells } = display(from, id);
            if (path.startsWith("/tv/guide?")) return { channel, cells: cells.map(cell => ({ ...cell, program: { ...cell.program, kind } })) };
            const program = { ...cells[0]!.program, kind };
            if (state.boundary && id === 7) {
                const at = iso(start + 601000);
                return { channel, now: { program: { ...program, end_at: at } }, next: { program: { ...program, id: "another", kind: "news", start_at: at } } };
            }
            return { channel, now: { program } };
        });
        return { status: 200, body: { ...base, ...common, start: iso(from), end: iso(from + 21600000), items } };
    });
    return state;
}

async function pickType(tv: Tv, kind: string) {
    await key(tv, "scope").click();
    await key(tv, "program-kind").click();
    await key(tv, "kind:" + kind).click();
}

test("Channels shown puts a forward chevron after each setting value", async () => {
    const { tv } = await open(10);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "group:News").waitFor();
        for (const setting of ["program-kind", "guide-color"]) {
            const row = key(tv, setting);
            assert.equal(await row.locator("span + svg.icon-forward").count(), 1);
            const value = await row.locator("span").boundingBox();
            const arrow = await row.locator("svg").boundingBox();
            assert.ok(value && arrow && arrow.x > value.x + value.width && arrow.width > 0);
        }
    } finally { await tv.page.context().close(); }
});

for (const view of ["guide", "onNow"]) test(view + " keeps focus and loaded rows through a held kind change, refusal, Retry and Clear", async () => {
    const { tv } = await open(10);
    const state = filteredListings(tv);
    const path = view === "guide" ? "/tv/guide" : "/tv/on-now";
    const reads = () => tv.fake.requests.filter(r => r.path.startsWith(path + "?")).map(r => new URLSearchParams(r.path.split("?")[1]).get("program_kind"));
    try {
        await select(tv);
        await on(tv, "channel:0");
        if (view === "onNow") await key(tv, "onNow").click();
        const original = view === "guide" ? "channel:0" : "channel:ch-000";
        const second = view === "guide" ? "channel:1" : "channel:ch-001";
        const next = view === "guide" ? 40 : 39;
        await on(tv, original);
        await tv.remote(next);
        await key(tv, "scope").click();
        await tv.remote(10009);
        await on(tv, second);
        const held = tv.fake.hold(path);
        try {
            await pickType(tv, "movie");
            await tv.eventually(async () => tv.fake.heldReplies === 1, "kind read held");
            assert.equal(await key(tv, "scope").innerText(), "All");
            await tv.remote(40);
            await on(tv, second);
            await tv.remote(next);
            await on(tv, view === "guide" ? "channel:2" : "channel:ch-002");
        } finally { held.release(); }
        await on(tv, "channel:7");
        assert.equal(await key(tv, "scope").innerText(), "Movie");
        state.refuse = true;
        await pickType(tv, "sports");
        await key(tv, "retry").waitFor();
        assert.equal(await tv.focused(), "scope");
        assert.equal(await key(tv, "scope").innerText(), "Movie");
        assert.equal(await key(tv, "channel:7").count(), 1);
        state.refuse = false;
        await key(tv, "retry").click();
        await on(tv, "channel:7");
        assert.equal(await key(tv, "scope").innerText(), "Sports");
        state.refuse = true;
        await pickType(tv, "news");
        await key(tv, "retry").waitFor();
        state.refuse = false;
        state.partial = true;
        const replacement = tv.fake.hold(path);
        try {
            await pickType(tv, "shopping");
            await tv.eventually(async () => tv.fake.heldReplies === 1, "replacement type held");
            assert.equal(await key(tv, "retry").count(), 0);
            assert.equal(await key(tv, "scope").innerText(), "Sports");
        } finally { replacement.release(); }
        await tv.page.locator('.browse [role="status"]').filter({ hasText: "Checking program titles" }).waitFor();
        assert.equal(await key(tv, "channel:7").count(), 1);
        state.partial = false;
        await tv.jump(1500);
        const empty = tv.page.locator(".browse .live-tv-state").filter({ hasText: "Nothing of this type is on now" });
        await empty.waitFor();
        const layout = await empty.evaluate(node => {
            const icon = node.querySelector("svg");
            const heading = node.querySelector("h1, h2")!;
            const body = node.querySelector("p")!;
            return {
                above: !!icon && icon.getBoundingClientRect().bottom < heading.getBoundingClientRect().top,
                icon: icon && getComputedStyle(icon).color,
                size: parseFloat(getComputedStyle(heading).fontSize),
                body: getComputedStyle(body).color,
                gap: body.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
                top: getComputedStyle(node.firstElementChild!).paddingTop,
            };
        });
        assert.deepEqual(layout, { above: true, icon: "rgba(237, 237, 237, 0.35)", size: 36.803, body: "rgba(237, 237, 237, 0.6)", gap: 4, top: view === "guide" ? "134px" : "30px" });
        assert.equal(await key(tv, "scope").innerText(), "Shopping");
        await on(tv, "clear");
        await tv.remote(39);
        await on(tv, "scope");
        await tv.remote(37);
        assert.equal(await tv.focused(), "clear");
        await select(tv);
        await on(tv, original);
        assert.deepEqual(reads(), [...(view === "guide" ? [null] : [null, null]), "movie", "sports", "sports", "news", "shopping", "shopping", null]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the kind follows the view, search can go everywhere, and a changed programme leaves focus on its neighbour", async () => {
    const { tv } = await open(10);
    const state = filteredListings(tv);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "program-kind").click();
        assert.deepEqual(await tv.page.locator(".browse .live-option bdi").allTextContents(),
            ["All types", "Movie", "Series", "Sports", "News", "Kids", "Music", "Documentary", "Shopping"]);
        await key(tv, "kind:movie").click();
        await on(tv, "channel:7");
        await key(tv, "search-live").click();
        await tv.page.locator(".live-search-input").fill("film");
        await tv.jump(260);
        const searches = () => tv.fake.requests.filter(r => r.path.includes("q=film")).map(r => new URLSearchParams(r.path.split("?")[1]).get("program_kind"));
        await tv.eventually(async () => searches().length === 1, "scoped search");
        await key(tv, "everywhere").click();
        await tv.jump(260);
        await tv.eventually(async () => searches().length === 2, "unscoped search");
        assert.deepEqual(searches(), ["movie", null]);
        await key(tv, "cancel").click();
        state.boundary = true;
        await key(tv, "onNow").click();
        await on(tv, "channel:7");
        assert.equal(await key(tv, "scope").innerText(), "Movie");
        await tv.jump(1000);
        assert.equal(await key(tv, "channel:7").count(), 0);
        assert.equal(await tv.focused(), "channel:8");
        await pickType(tv, "all");
        await on(tv, "channel:ch-000");
        assert.equal(await key(tv, "scope").innerText(), "All");
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/tv/on-now?")).at(-1)!.path, "/tv/on-now?limit=100");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Guide colours by type, channel or neither without a listing read or a change of place", async () => {
    const { tv } = await open(4);
    try {
        const { channel, cells } = display(start, 0);
        const row = { channel: { ...channel, color: "green" }, cells };
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body: { ...base,
            start: iso(start), end: iso(start + 21600000), server_time: iso(start + 600000), lineup_revision: "a",
            page: { has_more: false }, items: [row], position: { offset: 0, total: 1 } } } : undefined);
        await select(tv);
        await on(tv, "channel:0");
        const tint = () => tv.page.locator(".browse .guide-cell.airing").evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(await tint(), "rgba(96, 165, 250, 0.4)");
        for (const [choice, color] of [["channel", "rgba(74, 222, 128, 0.4)"], ["none", "rgba(255, 255, 255, 0.2)"]] as const) {
            await key(tv, "scope").click();
            await key(tv, "guide-color").click();
            await key(tv, "color:" + choice).click();
            assert.equal(await tv.focused(), "guide-color");
            await tv.remote(10009);
            await on(tv, "channel:0");
            assert.equal(await tint(), color);
            assert.match(await tv.page.locator(".browse .guide-cell.airing").getAttribute("aria-label") ?? "", /Series/);
        }
        assert.equal(guide(tv).length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an accepted type updates the rows without taking focus back from Search", async () => {
    const { tv } = await open(10);
    filteredListings(tv);
    try {
        await select(tv);
        await on(tv, "channel:0");
        const held = tv.fake.hold("/tv/guide");
        try {
            await pickType(tv, "movie");
            await tv.eventually(async () => tv.fake.heldReplies === 1, "movie read held");
            await tv.remote(39);
            assert.equal(await tv.focused(), "search-live");
        } finally { held.release(); }
        await key(tv, "channel:7").waitFor();
        assert.equal(await tv.focused(), "search-live");
        await tv.remote(40);
        assert.equal(await tv.focused(), "channel:7");
        assert.equal(guide(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

for (const membership of ["outside", "favorite", "later page", "filtered 404"]) test("Guide from a waiting channel targets the station at now with " + membership, async () => {
    const { tv } = await open(5);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, membership === "favorite" ? "favorites" : "group:News").click();
        await on(tv, "channel:0");
        if (membership !== "outside" && membership !== "favorite") {
            const feed = fixture("tv_on_now");
            tv.fake.extraRoutes.unshift((_, path) => {
                if (path.startsWith("/tv/on-now?") && path.includes("group=News")) return { status: 200, body: { ...feed,
                    items: [...feed.items as object[], { channel: display(start, 2).channel, reason: "no_program" }],
                    page: { has_more: true, next_cursor: "later" } } };
                if (membership === "filtered 404" && path.startsWith("/tv/guide?") && path.includes("around=3") && path.includes("group=News")) {
                    return problem(404, "not_found", "outside");
                }
            });
        }
        await key(tv, "onNow").click();
        await on(tv, "channel:ch-000");
        const channels = fixture("tv_on_now").items as { channel: object }[];
        tv.fake.script("/tv/channels", { status: 200, body: { ...fixture("tv_channels_list"), items: [channels[0]!.channel, { ...display(start, 3).channel, favorite: membership === "favorite" }] } });
        tv.fake.script("/tv/channels/ch-000/tune", { status: 200, body: fixture("tv_tune_unavailable") });
        tv.fake.script("/tv/channels/3/tune", { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: "live" } });
        await select(tv);
        await tv.eventually(async () => await tv.page.locator(".channel-action:visible").count() === 4, "waiting");
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => await tv.page.locator(".channel-action:visible").count() === 5, "live waiting");
        const before = guide(tv).length;
        await tv.page.locator('.channel-card [data-focus="guide"]').click();
        await on(tv, "program:3:" + start);
        assert.equal(await tv.page.evaluate(() => localStorage.getItem("auger.liveView")), "guide");
        const reads = guide(tv).slice(before).map(r => new URLSearchParams(r.path.split("?")[1]));
        assert.equal(reads.length, membership === "filtered 404" ? 2 : 1);
        assert.ok(reads.every(q => q.get("around") === "3"));
        assert.equal(reads[0]!.get("group"), membership === "outside" || membership === "favorite" ? null : "News");
        assert.equal(reads[0]!.get("favorites_only"), membership === "favorite" ? "true" : null);
        assert.equal(reads.at(-1)!.get("group"), membership === "later page" ? "News" : null);
        assert.equal(await key(tv, "scope").innerText(), membership === "later page" ? "News" : membership === "favorite" ? "Favorites" : "All");
        assert.equal(await tv.page.locator(".channel-player").count(), 0);
        assert.equal(await tv.page.locator(".guide-now").isVisible(), true);
    } finally { await tv.page.context().close(); }
});

test("Back releases the live grant exactly once, including a connection retry with a session", async () => {
    const { tv } = await open(5);
    try {
        new FakePlayback(tv.fake);
        const ready = { ...fixture("tv_live_session_ready"), channel_id: "0" };
        const path = "/tv/sessions/session-7";
        const tune = "/tv/channels/0/tune";
        tv.fake.script(tune, { status: 200, body: {
            status: "session_required", mode: "live", server_time: iso(start + 600000), lineup_revision: "a",
        } });
        tv.fake.script("/tv/channels/0/session", { status: 201, body: ready });
        const playlist = { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" };
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), playlist, playlist);
        tv.fake.script(path, { status: 200, body: ready }, { status: 204 });
        await select(tv);
        await on(tv, "channel:0");
        await select(tv);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "one live load");
        await tv.page.evaluate(() => {
            const player = window.webapis.avplay;
            player.finishPrepare();
            player.tick(0);
            player.tick(500);
            player.listener!.onstreamcompleted();
        });
        await tv.jump(1000);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "the same session loads again");
        assert.equal(await tv.page.locator(".channel-action").count(), 0);
        await tv.remote(10009);
        await on(tv, "channel:0");
        await tv.jump(5000);
        assert.deepEqual(tv.fake.requests.filter(r => r.path === path).map(r => r.method), ["GET", "DELETE"]);
        assert.equal(tv.fake.requests.filter(r => r.path === tune).length, 1);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "NONE");
        assert.equal(guide(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("Live paging keeps the first page and focus through a failed read, retry and revision change", async () => {
    const { tv } = await open(20);
    const feed = "/tv/on-now?limit=100";
    const next = feed + "&cursor=two";
    const held = tv.fake.hold(next);
    try {
        const part = (from: number, count: number, revision: string, cursor?: string) => ({
            status: 200, body: { ...fixture("tv_on_now"), lineup_revision: revision,
                items: Array.from({ length: count }, (_, i) => ({ channel: display(start, from + i).channel, reason: "no_program" })),
                page: { has_more: !!cursor, next_cursor: cursor } },
        });
        const reads = () => tv.fake.requests.filter(r => r.path.startsWith(feed)).map(r => r.path);
        tv.fake.script(feed, part(0, 20, "a", "two"), part(100, 20, "b", "two"));
        tv.fake.script(next, problem(404, "not_found", "private"), part(20, 8, "b"), part(120, 8, "b"));
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "onNow").click();
        await tv.eventually(async () => await tv.focused() === "channel:0" || !!tv.fake.heldReplies, "page one");
        assert.deepEqual(reads(), [feed]);
        assert.equal(await tv.focused(), "channel:0");
        const cards = tv.page.locator(".live-tv-card");
        assert.equal(await cards.count(), 20);
        for (let i = 0; i < 4; i++) await tv.remote(40);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "page two");
        assert.equal(await tv.focused(), "channel:16");
        assert.equal(await cards.count(), 20);
        held.release();
        await key(tv, "retry").waitFor();
        assert.equal(await tv.focused(), "channel:16");
        assert.equal(await cards.count(), 20);
        assert.deepEqual(reads(), [feed, next]);
        await tv.remote(10009);
        await tv.remote(39);
        await tv.remote(39);
        await tv.remote(39);
        await on(tv, "retry");
        await select(tv);
        await on(tv, "channel:116");
        assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.dataset.channel)), Array.from({ length: 28 }, (_, i) => String(100 + i)));
        assert.deepEqual(reads(), [feed, next, next, feed, next]);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Later cards reserve two title lines and include the channel number", async () => {
    const { tv } = await open(4, "UTC");
    try {
        const titles = ["News", "Mysteries of the Abandoned Buildings of the Old World and Their Hidden Treasures"];
        const items = titles.map((title, i) => ({ channel: { ...display(start, i).channel, number: String(101 + i), name: "History",
            matched: { by: "upcoming", program_start_at: iso(start + 3600000), program_title: title } }, reason: "no_program" }));
        tv.fake.script("/tv/on-now?limit=100&q=history", { status: 200, body: { ...fixture("tv_on_now"), items } });
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        await key(tv, "live-query").fill("history");
        await tv.jump(260);
        await key(tv, "later:1").waitFor();
        const layout = await tv.page.locator(".live-later").evaluateAll(cards => cards.map(card => {
            const title = card.querySelector(".live-tv-heading")!;
            return [card.clientWidth, card.clientHeight, title.clientHeight, title.scrollHeight > title.clientHeight,
                getComputedStyle(title).webkitLineClamp, card.querySelector(".live-tv-name bdi")!.textContent];
        }));
        assert.deepEqual(layout, [[340, 182, 64, false, "2", "101 History"], [340, 182, 64, true, "2", "102 History"]]);
    } finally { await tv.page.context().close(); }
});

test("Live search retains matches while typing and after a failed recheck, and labels tomorrow in the schedule zone", async () => {
    const { tv } = await open(6);
    const read = "/tv/on-now?limit=100&q=abc";
    const held = tv.fake.hold(read + "c");
    try {
        const page = { ...fixture("tv_on_now"), search_partial: true, items: [
            { channel: { ...display(start, 0).channel, name: "ABC TV", matched: { by: "channel" } }, reason: "no_program" },
            { channel: { ...display(start, 1).channel, matched: { by: "program", program_title: "ABC News" } }, reason: "no_program" },
            { channel: { ...display(start, 3).channel, matched: { by: "upcoming", program_start_at: iso(start + 3600000), program_title: "Abbott Elementary" } }, reason: "no_program" },
        ] };
        tv.fake.script(read, { status: 200, body: page }, problem(404, "not_found", "private"));
        tv.fake.script(read + "c", problem(404, "not_found", "private"));
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        const input = key(tv, "live-query");
        await input.fill("abc");
        await tv.jump(260);
        await key(tv, "later:3").waitFor();
        const laterCard = key(tv, "later:3");
        const later = await laterCard.innerText();
        assert.ok(await laterCard.evaluate(node => node.scrollWidth <= node.clientWidth), "the day and zone fit inside the card");
        await tv.jump(1500);
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === read).length === 2 && !tv.pendingReplies, "recheck");
        assert.equal(await key(tv, "channel:0").count(), 1);
        assert.match(later, /Sat.*(3 Jan|Jan 3).*12:30 AM/);
        await input.fill("abcc");
        await tv.jump(260);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "new search");
        assert.match(await key(tv, "channel:0").innerText(), /ABC TV/);
        await tv.remote(40);
        assert.equal(await tv.focused(), "live-query");
        held.release();
        await key(tv, "retry-search").waitFor();
        assert.equal(await key(tv, "channel:0").count(), 0);
        assert.equal(await tv.focused(), "live-query");
        assert.equal(await input.inputValue(), "abcc");
        assert.equal(await tv.page.getByText("private").count(), 0);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Channels shown reveals the focused group when collections arrive above it", async () => {
    const { tv } = await open(4);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "group:News").click();
        await on(tv, "channel:0");
        const path = "/tv/collections?include_hidden=true";
        const items = Array.from({ length: 18 }, (_, i) => ({ id: "col-" + i, name: "List " + i, channel_count: 1, hidden: false }));
        tv.fake.script(path, { status: 200, body: { lineup_revision: "a", items } });
        const held = tv.fake.hold(path);
        try {
            await key(tv, "scope").click();
            await on(tv, "group:News");
            await tv.eventually(async () => tv.fake.heldReplies === 1, "collections still loading");
        } finally { held.release(); }
        await key(tv, "group:Sports").waitFor();
        await key(tv, "collection:col-17").waitFor();
        await tv.page.clock.runFor(500);
        assert.equal(await tv.focused(), "group:News");
        const list = (await tv.page.locator(".live-choices").boundingBox())!;
        const row = (await key(tv, "group:News").boundingBox())!;
        assert.ok(row.y >= list.y && row.y + row.height <= list.y + list.height, JSON.stringify({ list, row }));
    } finally { await tv.page.context().close(); }
});

test("Live filters mark the chosen group and its count immediately, once across overlapping pages", async () => {
    const { tv } = await open(4);
    try {
        const groups = (names: string[], more: boolean) => ({ status: 200, body: { lineup_revision: "a",
            items: names.map(name => ({ name, channel_count: 4 })), page: { has_more: more, next_cursor: more ? "two" : undefined } } });
        const first = groups(["News"], true), second = groups(["News", "Melbourne"], false);
        tv.fake.script("/tv/groups", first, first);
        tv.fake.script("/tv/groups?cursor=two", second, second);
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "more").click();
        await key(tv, "group:Melbourne").click();
        await on(tv, "channel:0");
        await key(tv, "scope").click();
        await key(tv, "more").waitFor();
        const chosen = key(tv, "group:Melbourne");
        assert.equal(await chosen.count(), 1);
        assert.equal(await chosen.getAttribute("aria-current"), "true");
        assert.match(await chosen.innerText(), /Melbourne\s*4/);
        assert.equal(await tv.focused(), "group:Melbourne");
        await key(tv, "more").click();
        await key(tv, "more").waitFor({ state: "detached" });
        assert.equal(await key(tv, "group:News").count(), 1);
        assert.equal(await chosen.count(), 1);
        assert.equal(await tv.page.locator(".live-option[aria-current]").count(), 1);
    } finally { await tv.page.context().close(); }
});

test("Guide midnight, programme marks and spoken times use the schedule clock", async () => {
    const { tv } = await open(2);
    try {
        const body = guideWithPictures("The Long Voyage", "Landfall");
        const items = body.items.map(row => ({ ...row, cells: row.cells.map(cell => "program" in cell && cell.program?.id === "1-0"
            ? { ...cell, program: { ...cell.program, is_new: true } } : cell) }));
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body: {
            ...body, items, timezone: "Future/City", utc_offsets: [{ from: iso(start), utc_offset_seconds: 19800 }],
        } } : undefined);
        await select(tv);
        await on(tv, "channel:0");
        const ticks = await tv.page.locator(".guide-tick").allInnerTexts();
        assert.equal(ticks[0], "11:30 PM");
        assert.match(ticks[1]!, /Sat.*(3 Jan|Jan 3).*12:00 AM/);
        assert.equal(ticks[2], "12:30 AM");
        const speech = async (id: number, minute: number) =>
            (await key(tv, "program:" + id + ":" + (start + minute * 60000)).getAttribute("aria-label"))!.replace(/[\u2066-\u2069]/g, "");
        assert.match(await speech(0, 0), /Station 0.*The Long Voyage.*Series.*Live.*Landfall.*on now.*11:30 PM.*12:30 AM GMT\+05:30/i);
        assert.match(await speech(0, 60), /Premiere.*12:30 AM.*1:00 AM/);
        assert.match(await speech(0, 90), /8 short programs.*1:00 AM.*1:30 AM/i);
        assert.match(await speech(0, 120), /nothing scheduled.*1:30 AM.*2:00 AM/i);
        assert.match(await speech(1, 0), /New.*11:30 PM.*5:30 AM/);
    } finally { await tv.page.context().close(); }
});

for (const zone of ["Australia/Melbourne", "Future/City"]) for (const fall of [true, false]) {
    test(`Guide daylight saving ${fall ? "ends" : "starts"} in ${zone}`, async () => {
        const at = Date.parse(fall ? "2026-04-04T15:00:00Z" : "2026-10-03T15:00:00Z");
        const { tv } = await open(2, zone, "profile", undefined, at);
        try {
            tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body: {
                ...base, items: [display(at, 0), display(at, 1)], start: iso(at), end: iso(at + 21600000), server_time: iso(at),
                timezone: zone, page: { has_more: false }, utc_offsets: [
                    { from: iso(at), utc_offset_seconds: fall ? 39600 : 36000 },
                    { from: iso(at + 3600000), utc_offset_seconds: fall ? 36000 : 39600 },
                ],
            } } : undefined);
            await select(tv);
            await on(tv, "channel:0");
            const ticks = await tv.page.locator(".guide-tick").allInnerTexts();
            assert.match(ticks[0]!, fall ? /^2:00 AM (GMT\+11|AEDT)/ : /^1:00 AM (GMT\+10|AEST)/);
            assert.match(ticks[2]!, fall ? /^2:00 AM (GMT\+10|AEST)/ : /^3:00 AM (GMT\+11|AEDT)/);
            assert.notEqual(ticks[0], ticks[2]);
            const spoken = await key(tv, "program:1:" + at).getAttribute("aria-label");
            assert.match(spoken!, fall ? /(GMT\+11|AEDT).*(GMT\+10|AEST)/ : /(GMT\+10|AEST).*(GMT\+11|AEDT)/);
        } finally { await tv.page.context().close(); }
    });
}

test("Guide station initials survive a held or failed logo and disappear under a drawn logo", async () => {
    const { tv } = await open(2);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    try {
        const body = guideWithPictures("The Long Voyage", "Landfall");
        body.items[0]!.channel.name = "Seven";
        body.items[1]!.channel.name = "ABC-TV";
        tv.fake.extraRoutes.unshift((_, path) => path.startsWith("/tv/guide?") ? { status: 200, body } : undefined);
        await tv.page.route("**/art/station-*", async route => {
            await held;
            if (route.request().url().endsWith("-1")) await route.abort();
            else await route.fallback();
        });
        await select(tv);
        await on(tv, "channel:0");
        const logos = tv.page.locator(".guide-station .live-tv-logo");
        assert.deepEqual(await logos.allInnerTexts(), ["SE", "AT"]);
        await tv.jump(180);
        await tv.eventually(async () => await logos.locator("img").count() === 2, "both logos requested");
        assert.deepEqual(await logos.allInnerTexts(), ["SE", "AT"]);
        release();
        await logos.first().locator("img.is-loaded").waitFor();
        await logos.last().locator("img").waitFor({ state: "detached" });
        assert.deepEqual(await logos.allInnerTexts(), ["", "AT"]);
    } finally { release(); await tv.page.context().close(); }
});

test("Live search shows only the large No results title and magnifying glass on black", async () => {
    const { tv } = await open(3);
    try {
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "search-live").click();
        tv.fake.script("/tv/on-now?limit=100&q=missing", { status: 200, body: { ...fixture("tv_on_now"), items: [] } });
        await key(tv, "live-query").fill("missing");
        await tv.jump(260);
        await tv.page.getByText("No results").waitFor();
        const empty = tv.page.locator(".live-search .library-empty");
        const layout = await empty.evaluate(node => ({
            text: node.textContent,
            size: parseFloat(getComputedStyle(node.querySelector("h2")!).fontSize),
            width: node.querySelector("svg")!.getBoundingClientRect().width,
            gap: node.querySelector("svg")!.getBoundingClientRect().top - document.querySelector(".live-search-header")!.getBoundingClientRect().bottom,
            background: getComputedStyle(node.closest(".skyline-content")!).backgroundColor,
        }));
        assert.deepEqual(layout, { text: "No results", size: 36.803, width: 92, gap: 68, background: "rgb(0, 0, 0)" });
    } finally { await tv.page.context().close(); }
});

test("Live empty favorites, collections and searches explain the active filter", async () => {
    const { tv } = await open(0);
    try {
        await select(tv);
        const state = tv.page.locator(".live-tv-state");
        await state.filter({ hasText: "No channels yet" }).waitFor();
        for (const [choice, title, hint] of [
            ["favorites", "No favorite channels", "Add a channel to your favorites from a program’s details and it shows here."],
            ["collection:col-1", "No channels in this collection", "Pick another collection, or All."],
        ] as const) {
            await key(tv, "scope").click();
            await key(tv, choice).click();
            await state.filter({ hasText: title }).waitFor();
            assert.equal(await tv.focused(), "clear");
            assert.equal(await key(tv, "retry").count(), 0);
            assert.equal(await state.locator("svg").count(), 1);
            assert.ok((await state.locator("svg").boundingBox())!.width >= 90);
            if (choice === "favorites") {
                assert.notEqual(await key(tv, "scope").locator("svg path").evaluate(path => getComputedStyle(path).fill), "none");
                assert.equal(await key(tv, "scope").locator("svg path").getAttribute("d"), await state.locator("svg path").getAttribute("d"));
            }
            assert.ok((await state.innerText()).includes(hint));
            await key(tv, "clear").click();
            await state.filter({ hasText: "No channels yet" }).waitFor();
        }
        await key(tv, "search-live").click();
        tv.fake.script("/tv/on-now?limit=100&q=missing", { status: 200, body: { ...fixture("tv_on_now"), items: [] } });
        await key(tv, "live-query").fill("missing");
        await tv.jump(260);
        await tv.page.getByText("No results").waitFor();
        assert.equal(await tv.page.locator(".live-search .library-empty").innerText(), "No results");
        await key(tv, "apply-search").click();
        await on(tv, "clear");
        assert.match(await state.innerText(), /No results\s+All · .*missing/);
        assert.ok((await state.locator("svg").boundingBox())!.width >= 90);
    } finally { await tv.page.context().close(); }
});

test("Live scheduled-only controls stay reachable by remote without live groups or search", async () => {
    const { tv } = await open(5, "UTC", "profile", undefined, start, ["scheduled"]);
    try {
        await select(tv);
        await on(tv, "channel:0");
        assert.equal(await key(tv, "search-live").count(), 0);
        await tv.remote(10009);
        await on(tv, "guide");
        for (const name of ["onNow", "all", "favorites", "scope"]) {
            await tv.remote(39);
            assert.equal(await tv.focused(), name);
        }
        await select(tv);
        await key(tv, "collection:col-1").waitFor();
        assert.equal(await tv.page.locator('[data-focus^="group:"]').count(), 0);
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/tv/groups")).length, 0);
        const options = await tv.page.locator(".live-option").evaluateAll(nodes => nodes.map(node => node.dataset.focus));
        assert.ok(options.includes("program-kind") && options.includes("guide-color") && options.includes("collections"));
        for (let i = 0; i < options.length; i++) await tv.remote(38);
        for (const name of options) {
            assert.equal(await tv.focused(), name);
            await tv.remote(40);
        }
        await tv.remote(10009);
        await on(tv, "channel:0");
    } finally { await tv.page.context().close(); }
});

test("Live Select shows a star before saving and sends a second press after the first", async () => {
    const { tv } = await open(5);
    const held = tv.fake.hold("/tv/favorites/0");
    try {
        await select(tv);
        await on(tv, "channel:0");
        await holdSelect(tv);
        await key(tv, "favorite").focus();
        assert.equal(await key(tv, "favorite").locator('svg[data-symbol="star"]').count(), 1);
        await select(tv);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "first favorite held");
        assert.equal(await tv.page.locator(".action-popover.card-menu").count(), 0, "choosing Favorite closes the hold menu");
        assert.equal(await tv.focused(), "channel:0");
        assert.equal(await key(tv, "channel:0").locator(".live-tv-star").count(), 1);
        await holdSelect(tv);
        await key(tv, "favorite").focus();
        assert.match(await key(tv, "favorite").innerText(), /Remove/);
        assert.equal(await key(tv, "favorite").locator('svg[data-symbol="star.slash"]').count(), 1);
        await select(tv);
        assert.equal(await tv.page.locator(".action-popover.card-menu").count(), 0);
        assert.equal(await key(tv, "channel:0").locator(".live-tv-star").count(), 0);
        const writes = () => tv.fake.requests.filter(r => r.path === "/tv/favorites/0").map(r => r.method);
        assert.deepEqual(writes(), ["PUT"]);
        held.release();
        await tv.eventually(async () => writes().length === 2 && !tv.pendingReplies, "second favorite saved");
        assert.deepEqual(writes(), ["PUT", "DELETE"]);
        await holdSelect(tv);
        await key(tv, "favorite").focus();
        assert.match(await key(tv, "favorite").innerText(), /Add/);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Guide Back after two other stations restores the launch programme and its time", async () => {
    const { tv } = await open(6);
    try {
        const ids = [0, 1, 2];
        tv.fake.script("/tv/channels", { status: 200, body: { ...fixture("tv_channels_list"), items: ids.map(id => display(start, id).channel) } });
        const answer = { status: 200, body: { ...fixture("tv_tune_unavailable"), mode: "live" } };
        for (const id of ids) tv.fake.script("/tv/channels/" + id + "/tune", answer, answer);
        await select(tv);
        await on(tv, "channel:0");
        await moves(tv, 5, 39);
        const launch = "program:0:" + (start + 7200000);
        await on(tv, launch);
        const left = await key(tv, launch).evaluate(node => node.getBoundingClientRect().left);
        const tunes = () => tv.fake.requests.filter(r => r.path.endsWith("/tune")).map(r => r.path);
        await tv.remote(10252);
        await tv.eventually(async () => tunes().length === 1 && !tv.pendingReplies, "launch tune");
        for (let step = 1; step <= 3; step++) {
            await tv.remote(427);
            await tv.jump(300);
            await tv.eventually(async () => tunes().length === step + 1 && !tv.pendingReplies, "changed station");
        }
        assert.deepEqual(tunes(), [0, 1, 2, 0].map(id => "/tv/channels/" + id + "/tune"));
        await tv.remote(10009);
        await tv.eventually(async () => guide(tv).length === 2 && !tv.pendingReplies, "Guide resumed");
        assert.equal(await tv.focused(), launch);
        assert.equal(await key(tv, launch).evaluate(node => node.getBoundingClientRect().left), left);
    } finally { await tv.page.context().close(); }
});

test("Live paging refreshes all reached cards atomically and ignores an append after leaving", async () => {
    const events = new FakeEventsServer();
    const { tv } = await open(40, "UTC", "profile", events);
    const feed = "/tv/on-now?limit=100";
    const second = feed + "&cursor=two", third = feed + "&cursor=three";
    const reply = (from: number, cursor: string, revision: string) => ({
        status: 200, body: { ...fixture("tv_on_now"), lineup_revision: "a", search_revision: revision,
            items: Array.from({ length: 20 }, (_, i) => ({ channel: { ...display(start, from + i).channel, name: revision + (from + i) }, reason: "no_program" })),
            page: { has_more: true, next_cursor: cursor } },
    });
    const cards = tv.page.locator(".live-tv-card");
    const reads = () => tv.fake.requests.filter(r => r.path.startsWith(feed)).map(r => r.path);
    try {
        await events.acceptTV(tv);
        tv.fake.script(feed, reply(0, "two", "old"), reply(0, "two", "new"));
        tv.fake.script(second, reply(20, "three", "old"), reply(20, "three", "new"));
        tv.fake.script(third, reply(40, "four", "new"));
        await select(tv);
        await on(tv, "channel:0");
        await key(tv, "onNow").click();
        await on(tv, "channel:0");
        assert.equal(await cards.count(), 20);
        await moves(tv, 4);
        await tv.eventually(async () => await cards.count() === 40, "second page painted");
        await moves(tv, 2);
        await tv.page.clock.runFor(400);
        await on(tv, "channel:24");
        const top = () => tv.page.locator(".live-tv-grid").evaluate(node => node.scrollTop);
        const before = await top();
        const refresh = tv.fake.hold(second);
        try {
            await guideBurst(tv, events);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "refresh of reached page");
            assert.match(await cards.first().innerText(), /old0/);
            assert.equal(await cards.count(), 40);
            assert.equal(await tv.focused(), "channel:24");
        } finally { refresh.release(); }
        await tv.eventually(async () => (await cards.last().innerText()).includes("new39"), "refreshed list");
        assert.equal(await cards.count(), 40);
        assert.equal(await tv.focused(), "channel:24");
        assert.equal(await top(), before);
        assert.deepEqual(reads(), [feed, second, feed, second]);
        const stale = tv.fake.hold(third, true);
        try {
            await moves(tv, 3);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "third page");
            await key(tv, "guide").click();
            await on(tv, "channel:0");
        } finally { stale.release(); }
        await tv.eventually(async () => !tv.pendingReplies, "obsolete page delivered");
        assert.equal(await cards.count(), 0);
        assert.equal(await tv.focused(), "channel:0");
        assert.deepEqual(reads(), [feed, second, feed, second, third]);
    } finally { await tv.page.context().close(); }
});
