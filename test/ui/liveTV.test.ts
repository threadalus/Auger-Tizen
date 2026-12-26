import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { signIn } from "./support/accounts.ts";
import { launchBrowser, openTv, pauseTvClock, type Tv } from "./support/tv.ts";

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

const probe = "/tv/capabilities";
const tab = '[data-focus="live"]';
const available = fixture("tv_capabilities_available");
const paths = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/tv/")).map(request => request.path);

async function open() {
    const tv = await openTv(browser, { packaged: true });
    tv.fake.catalog = new FakeCatalog();
    const playback = new FakePlayback(tv.fake);
    return { tv, playback };
}

async function visibility(tv: Tv, hidden: boolean) {
    await tv.page.evaluate(value => {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
}

test("Live waits for Profile permission, survives a failed probe, and disappears on revocation", async () => {
    const { tv } = await open();
    try {
        const wait = tv.fake.hold(probe);
        tv.fake.script(probe, { status: 200, body: available }, problem(404, "not_found", "private"), { status: 200, body: { ...available, allowed: false } });
        await signIn(tv);
        assert.equal(await tv.page.locator(tab).count(), 0);
        assert.deepEqual(paths(tv), [probe]);
        assert.equal(tv.fake.requests.find(r => r.path === probe)?.headers["x-profile-id"], "p-owner");
        wait.release();
        await tv.page.locator(tab).waitFor();
        await tv.page.locator('[data-focus="calendar"]').focus();
        await tv.remote(39);
        assert.equal(await tv.focused(), "live");
        assert.deepEqual(paths(tv), [probe]);
        await visibility(tv, false);
        await tv.eventually(async () => paths(tv).length === 2 && !tv.pendingReplies, "recheck");
        assert.equal(await tv.page.locator(tab).count(), 1);
        await visibility(tv, false);
        await tv.eventually(async () => await tv.page.locator(tab).count() === 0, "permission revoked");
        assert.deepEqual(paths(tv), [probe, probe, probe]);
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

const feed = "/tv/on-now?limit=100";
const page = fixture("tv_on_now");
const rows = page.items as Record<string, unknown>[];
const first = rows[0]!;
const now = first.now as Record<string, unknown>;
const channel = (id: string, mode = "scheduled") => ({ ...first.channel as object, id, mode, name: "Channel " + id, logo_url: undefined });
const card = (id: string, mode = "scheduled") => ({ channel: channel(id, mode), reason: "no_program" });

async function enter(tv: Tv, modes = ["scheduled"]) {
    tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: modes } });
    await signIn(tv);
    await pauseTvClock(tv);
    await tv.page.locator(tab).focus();
    await tv.page.keyboard.press("Enter");
}

test("Live On Now shows 204 channels, moves locally and restores the same channel at a server boundary", async () => {
    const { tv } = await open();
    try {
        const cards = [...rows, ...Array.from({ length: 201 }, (_, i) => card(String(i + 3)))];
        const early = new Date(Date.parse(String(page.server_time)) + 30000).toISOString();
        cards[0] = { ...first, now: { ...now, program: { ...now.program as object, end_at: early } } };
        for (let i = 0; i < 3; i++) {
            const path = feed + (i ? "&cursor=" + i : "");
            const part = (items: unknown[]) => ({ status: 200, body: { ...page, items: items.slice(i * 100, i * 100 + 100), page: { has_more: i < 2, next_cursor: String(i + 1) } } });
            tv.fake.script(path, part(cards), part([cards[1], cards[0], ...cards.slice(2)]));
        }
        await enter(tv);
        const tiles = tv.page.locator(".live-tv-card");
        await tv.eventually(async () => await tiles.count() === 204, "all pages");
        assert.equal(await tv.focused(), "channel:ch-000");
        assert.match(await tiles.first().innerText(), /The Glass Horizon/);
        assert.match(await tiles.first().innerText(), /Up next.*The Long Voyage/);
        assert.equal(await tiles.first().locator(".live-tv-logo").count(), 1);
        assert.match(await tiles.nth(1).innerText(), /Off air/);
        const reads = [probe, feed, feed + "&cursor=1", feed + "&cursor=2"];
        for (const code of [39, 40, 40, 38, 38]) await tv.remote(code);
        assert.equal(await tv.focused(), "channel:ch-001");
        assert.deepEqual(paths(tv), reads);
        await tv.jump(29999);
        assert.deepEqual(paths(tv), reads);
        await tv.jump(1);
        await tv.eventually(async () => await tiles.first().getAttribute("data-focus") === "channel:ch-001", "boundary");
        assert.equal(await tv.focused(), "channel:ch-001");
        assert.deepEqual(paths(tv), [...reads, ...reads.slice(1)]);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "live");
        await tv.page.locator('[data-focus="home"]').click();
        await tv.jump(60000);
        assert.equal(paths(tv).length, 7);
    } finally { await tv.page.context().close(); }
});

test("Live On Now has local failure, retry and empty states", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, problem(404, "not_found", "private"), { status: 200, body: { ...page, items: [] } });
        await enter(tv, []);
        await tv.eventually(async () => await tv.focused() === "retry", "retry");
        assert.doesNotMatch(await tv.page.locator(".browse .live-tv-state").innerText(), /private/);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await tv.page.locator(".browse .live-tv-state").innerText()).includes("No channels yet"), "empty");
        assert.equal(await tv.focused(), "live");
        assert.deepEqual(paths(tv), [probe, feed, feed]);
    } finally { await tv.page.context().close(); }
});

test("a revoked channel read closes Live and rechecks access without exposing a stale lineup", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, problem(403, "permission_denied", "private"));
        tv.fake.script(probe, { status: 200, body: available }, { status: 200, body: { ...available, allowed: false } });
        await signIn(tv);
        await tv.page.locator(tab).focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => paths(tv).length === 3 && !tv.pendingReplies, "recheck denied access");
        assert.deepEqual(paths(tv), [probe, feed, probe]);
        assert.equal(await tv.page.locator(tab).count(), 0);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home");
    } finally { await tv.page.context().close(); }
});

test("an On Now read that arrives after leaving the Live tab cannot move focus", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        const held = tv.fake.hold(feed, true);
        await enter(tv);
        await tv.eventually(async () => paths(tv).includes(feed), "pending lineup");
        await tv.remote(37);
        assert.equal(await tv.focused(), "calendar");
        held.release();
        await tv.eventually(async () => await tv.page.locator(".browse .live-tv-card").count() === 3, "lineup");
        assert.equal(await tv.focused(), "calendar");
        assert.deepEqual(paths(tv), [probe, feed]);
    } finally { await tv.page.context().close(); }
});

const tuned = fixture("tv_tune_on_air");
const tunePath = "/tv/channels/ch-000/tune";
const airing = (id: string, file: string) => ({ status: 200, body: {
    ...tuned, program: { ...tuned.program as object, id }, file_id: file, media_item_id: "movie-1", start_position_seconds: 12.5,
    slot_end_at: new Date(Date.parse(String(tuned.server_time)) + 6000).toISOString(),
} });
const starts = (tv: Tv) => tv.fake.requests.filter(request => request.path === "/playback/start");

test("a scheduled selection starts at the tuned position, changes programme automatically and returns to its card", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(tunePath, airing("a", "42"), airing("b", "43"));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "On Now");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "scheduled file");
        assert.equal(starts(tv)[0]?.body?.start_position, 12.5);
        assert.equal(starts(tv)[0]?.body?.origin, "tv");
        await tv.page.evaluate(() => window.webapis.avplay.finishPrepare());
        await tv.jump(6399);
        assert.equal(starts(tv).length, 1);
        await tv.jump(1);
        await tv.eventually(async () => starts(tv).length === 2, "next file");
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "43"]);
        assert.deepEqual(paths(tv).filter(p => p.endsWith("/tune")), [tunePath, tunePath]);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000" && !tv.pendingReplies, "restored channel");
        await tv.jump(30000);
        assert.equal(starts(tv).length, 2);
        assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 2);
    } finally { await tv.page.context().close(); }
});

const liveTune = { status: 200, body: { status: "session_required", mode: "live", server_time: tuned.server_time, lineup_revision: "one" } };
const sessionPath = "/tv/sessions/session-7";
const liveStart = "/tv/channels/ch-104/session";
const ready = { ...fixture("tv_live_session_ready"), heartbeat_interval_seconds: 3 };
const livePage = { status: 200, body: { ...page, items: [card("ch-104", "live")] } };

test("the selected live channel waits for tune, preflights, plays, pauses and releases on Back", async () => {
    const { tv } = await open();
    try {
        const selected = "/tv/channels/ch-104/tune";
        const wait = tv.fake.hold(selected);
        tv.fake.script(feed, livePage, livePage);
        tv.fake.script(selected, liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        const delivery = String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length);
        tv.fake.script(delivery, { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: ready });
        tv.fake.script(sessionPath, { status: 204 });
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live-only card");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => paths(tv).includes(selected), "selected tune");
        assert.equal(paths(tv).includes(liveStart), false);
        wait.release();
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        assert.equal(paths(tv).filter(p => p === delivery).length, 1);
        assert.equal(paths(tv).filter(p => p === probe).length, 1);
        assert.equal(paths(tv).filter(p => p.endsWith("/session")).length, 1);
        assert.equal(paths(tv).includes("/tv/channels?mode=live"), false);
        assert.equal(starts(tv).length, 0);
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        await tv.jump(3100);
        await tv.remote(10252);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PAUSED");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104" && !tv.pendingReplies, "live exit");
        assert.equal(tv.fake.requests.filter(r => r.path === sessionPath && r.method === "DELETE").length, 1);
    } finally { await tv.page.context().close(); }
});

const list = "/tv/channels";
const gap = { status: 200, body: fixture("tv_tune_unavailable") };
const station = (id: string) => "/tv/channels/" + id + "/tune";
const lineup = (items: unknown[]) => ({ status: 200, body: { ...fixture("tv_channels_list"), items } });
const tunes = (tv: Tv) => paths(tv).filter(p => p.endsWith("/tune"));
const message = (tv: Tv, text: string) => tv.eventually(async () => (await tv.page.locator(".channel-card").innerText()).includes(text), text);

test("surfing follows server order, wraps, coalesces presses, cancels stale tuning and restores the final card", async () => {
    const { tv } = await open();
    try {
        const cards = [card("a"), card("b"), card("c"), card("d", "live")];
        const pageBody = { status: 200, body: { ...page, items: cards } };
        tv.fake.script(feed, pageBody, pageBody);
        tv.fake.script(list, lineup([channel("a"), channel("c"), channel("d", "live"), channel("b")]));
        tv.fake.script(station("a"), gap, gap);
        tv.fake.script(station("b"), problem(404, "not_found", "private"));
        tv.fake.script(station("c"), { ...airing("stale", "42"), body: { ...airing("stale", "42").body, program: { ...tuned.program as object, channel_id: "c" } } });
        const held = tv.fake.hold(station("c"), true);
        const refusal = problem(409, "tv_stream_limit_reached", "private");
        tv.fake.script(station("d"), liveTune);
        tv.fake.script("/tv/channels/d/session", { ...refusal, body: { ...refusal.body as object, errors: [{ location: "path.channel_id", code: "source" }] } });
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:a", "first card");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        await tv.eventually(async () => paths(tv).includes(list) && !tv.pendingReplies, "stable lineup");
        assert.equal(await tv.focused(), "on-now");
        await tv.remote(427);
        await tv.jump(100);
        await tv.remote(427);
        await tv.jump(299);
        assert.deepEqual(tunes(tv), [station("a")]);
        await tv.jump(1);
        await message(tv, "source is already playing");
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /private/);
        assert.deepEqual(tunes(tv), [station("a"), station("d")]);
        await tv.remote(428);
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 3, "pending scheduled tune");
        await tv.remote(38);
        held.release();
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.equal(starts(tv).length, 0);
        await tv.remote(37);
        await tv.remote(37);
        assert.equal(await tv.focused(), "previous-channel");
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await message(tv, "This channel isn’t available");
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /private/);
        assert.deepEqual(tunes(tv), ["a", "d", "c", "a", "b"].map(station));
        assert.equal(paths(tv).filter(p => p === list).length, 1);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:b", "final card");
    } finally { await tv.page.context().close(); }
});

test("a repeating clip ends with a local message, channel changes still work and Back cancels a pending switch", async () => {
    const { tv } = await open();
    try {
        const channels = [channel("ch-104", "live"), channel("ch-000")];
        const body = { ...page, items: channels.map(channel => ({ channel })) };
        tv.fake.script(feed, { status: 200, body }, { status: 200, body });
        tv.fake.script(list, lineup(channels));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        const delivery = String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length);
        tv.fake.script(delivery, { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "repeating_clip", message: "private" } });
        tv.fake.script(tunePath, airing("a", "42"));
        await enter(tv, ["live", "scheduled"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "playlist accepted");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        await tv.jump(3000);
        await message(tv, "repeating clip");
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /private|master\.m3u8/);
        await tv.remote(40);
        await tv.jump(300);
        await tv.eventually(async () => starts(tv).length === 1, "schedule after live");
        await tv.remote(427);
        await tv.remote(10009);
        await tv.jump(1000);
        assert.deepEqual(tunes(tv), [station("ch-104"), tunePath]);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
        assert.equal(await tv.page.locator(".channel-player").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("a scheduled stream limit leaves the viewer on the channel with a local explanation", async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(r => r.channel)));
        tv.fake.script(tunePath, airing("a", "42"));
        playback.next.push({ terminal: "stream_limit_reached" });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Your account has reached its stream limit");
        assert.equal(await tv.focused(), "on-now");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "channel:ch-000");
    } finally { await tv.page.context().close(); }
});

test("a minute change updates visible progress in place without rebuilding a large scheduled grid", async () => {
    const { tv } = await open();
    try {
        const end = new Date(Date.parse(String(page.server_time)) + 121000).toISOString();
        const items = Array.from({ length: 204 }, (_, i) => ({
            channel: channel(String(i)),
            now: { program: { ...now.program as object, id: "p" + i, channel_id: String(i), end_at: end } },
        }));
        for (let i = 0; i < 3; i++) tv.fake.script(feed + (i ? "&cursor=" + i : ""), {
            status: 200, body: { ...page, items: items.slice(i * 100, (i + 1) * 100), page: { has_more: i < 2, next_cursor: String(i + 1) } },
        });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:0", "scheduled grid");
        const first = tv.page.locator(".browse .live-tv-card").first();
        const element = await first.elementHandle();
        const before = await first.locator(".live-tv-badge").innerText();
        await tv.jump(1000);
        assert.notEqual(await first.locator(".live-tv-badge").innerText(), before);
        assert.equal(await element!.evaluate(node => document.activeElement === node), true);
        assert.equal(paths(tv).length, 4);
    } finally { await tv.page.context().close(); }
});

test("revoking Live while a scheduled channel is open retires the player and returns home", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(tunePath, airing("a", "42"));
        tv.fake.script(list, lineup(rows.map(r => r.channel)));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled grid");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => starts(tv).length === 1 && !tv.pendingReplies, "started");
        tv.fake.script(probe, { status: 200, body: { ...available, allowed: false } });
        await visibility(tv, false);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0 && !tv.pendingReplies, "revoked");
        assert.equal(await tv.page.locator(tab).count(), 0);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home");
        assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 1);
        await tv.jump(30000);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a refused change to live returns to the previous picture and the next press skips the refused station", async () => {
    const { tv } = await open();
    try {
        const channels = [channel("ch-000"), channel("ch-104", "live"), channel("ch-002")];
        const body = { ...page, items: channels.map(channel => ({ channel })) };
        tv.fake.script(feed, { status: 200, body }, { status: 200, body });
        tv.fake.script(list, lineup(channels));
        tv.fake.script(tunePath, airing("a", "42"), airing("a", "42"));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, problem(409, "tv_stream_limit_reached", "private"));
        tv.fake.script(station("ch-002"), gap);
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "first card");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "scheduled start");
        await tv.page.evaluate(() => {
            const { avplay } = window.webapis;
            avplay.finishPrepare();
            if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
        });
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.state === "PLAYING"), "first picture");
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => starts(tv).length === 2, "previous programme resumed");
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "42"]);
        const notice = await tv.page.locator(".channel-notice").innerText();
        assert.match(notice, /Couldn’t switch to .*ch-104/);
        assert.match(notice, /No stream is free/);
        assert.doesNotMatch(notice, /private/);
        await tv.remote(427);
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-104"), tunePath, station("ch-002")]);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channel:ch-002");
    } finally { await tv.page.context().close(); }
});
