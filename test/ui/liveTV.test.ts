import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { approveCode, signIn } from "./support/accounts.ts";
import { FakeEventsServer } from "./support/events.ts";
import { launchBrowser, openTv, pauseTvClock, trackReplyBodies, type Tv } from "./support/tv.ts";

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

const probe = "/tv/capabilities";
const tab = '[data-focus="live"]';
const available = fixture("tv_capabilities_available");
const paths = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/tv/")).map(request => request.path);
const guideChange = { type: "event", channel: "tv", event: "tv.guide_changed", data: null };

async function open(timezone?: string) {
    // Keep the TV clock beside the programme on the same day and minute as the schedule.
    const tv = await openTv(browser, { packaged: true, time: Date.parse(String(page.server_time)), async prepare(page) {
        if (timezone) await (await page.context().newCDPSession(page)).send("Emulation.setTimezoneOverride", { timezoneId: timezone });
    } });
    await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
    tv.fake.catalog = new FakeCatalog();
    const playback = new FakePlayback(tv.fake);
    return { tv, playback };
}

/** The page sends a stop before the fake Server records it, so wait for it to arrive. An extra one fails the count. */
async function stopped(tv: Tv, path: string, count: number): Promise<void> {
    const stops = (): number => tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith(path)).length;
    await tv.eventually(async () => stops() >= count, "playback stopped");
    assert.equal(stops(), count);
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

async function enter(tv: Tv, modes = ["scheduled"], remember = false, liveStallReports = false) {
    tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: modes, live_stall_reports: liveStallReports } });
    await signIn(tv, remember);
    await pauseTvClock(tv);
    await tv.page.locator(tab).focus();
    await tv.page.keyboard.press("Enter");
}

for (const [source, timezone, offset, start, end] of [
    ["default", "UTC", 0, "4:30 AM", "6:22 AM"],
    ["profile", "UTC", 0, "5:30 PM", "7:22 PM UTC"],
    ["profile", "Australia/Melbourne", 39600, "4:30 AM", "6:22 AM"],
    ["profile", "Future/City", 19800, "11:00 PM", "12:52 AM GMT+05:30"],
    ["profile", "Future/City", undefined, "4:30 AM", "6:22 AM"],
    ["failed", "UTC", 0, "4:30 AM", "6:22 AM"],
] as const) test(`schedule zone ${source} ${timezone} ${offset} on a Melbourne TV`, async () => {
    const { tv } = await open("Australia/Melbourne");
    try {
        const settings = "/settings/values/effective?keys=tv.timezone";
        tv.fake.script(settings, source === "failed" ? problem(404, "not_found", "private") : { status: 200, body: {
            revision: 30, items: [{ key: "tv.timezone", value: timezone, source, definition_revision: 26 }],
        } });
        const body = { ...page, timezone, utc_offsets: offset === undefined ? [] : [{ from: page.server_time, utc_offset_seconds: offset }] };
        tv.fake.script(feed, { status: 200, body });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body });
        tv.fake.script(tunePath, { status: 200, body: { ...tuned, file_id: "42", media_item_id: "movie-1", start_position_seconds: 90, program: now.program } });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        const cardText = await tv.page.locator(".live-tv-card").first().innerText();
        assert.ok(cardText.includes(end + " ·"), cardText);
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.eventually(async () => !tv.pendingReplies, "station schedule");
        assert.equal(await tv.page.locator(".channel-details .channel-kind").innerText(), "Movie");
        await tv.remote(38);
        assert.equal(await tv.page.locator(".player-ends").innerText(), "Ends " + end.split(" ").slice(0, 2).join(" "));
        const range = (await tv.page.locator(".shelf-program-time").textContent() ?? "").replace(/[\u2066-\u2069]/g, "");
        assert.equal(range, start + " – " + end);
        const reads = tv.fake.requests.filter(r => r.path === settings);
        assert.equal(reads.length, 1);
        assert.equal(reads[0]?.headers["x-profile-id"], "p-owner");
    } finally { await tv.page.context().close(); }
});

async function fortyStations(count = 40, modes?: string[]) {
    const { tv } = await open();
    const items = Array.from({ length: count }, (_, i) => {
        const id = String(i + 1);
        const long = i === 0 || i === 16 || i === 32;
        const title = long ? "The Glass Horizon and the Hidden Observatory" : "The Glass Horizon";
        return { ...first, channel: { ...channel(id), color: i === 2 ? undefined : "indigo", number: id },
            now: { ...now, summary: { ...now.summary as object, title },
                program: { ...now.program as object, title, channel_id: id, is_new: i === 1, is_premiere: i === 2 } } };
    });
    const feedPage = { status: 200, body: { ...page, items } };
    tv.fake.script(feed, feedPage, feedPage);
    tv.fake.script("/tv/on-now?channel_id=16&upcoming=5", { status: 200, body: { ...page, items: [items[15]] } });
    tv.fake.script(list, lineup(items.map(item => item.channel)));
    await enter(tv, modes);
    await tv.eventually(async () => await tv.focused() === "channel:1" && !tv.pendingReplies, "forty channels");
    return tv;
}

async function frame(tv: Tv, selector: string): Promise<number[]> {
    await tv.jump(350);
    return tv.page.locator(selector).evaluate(node => {
        for (const animation of document.getAnimations()) if (animation.effect?.getTiming().iterations === 1) animation.finish();
        const r = node.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height].map(Math.round);
    });
}

function near(actual: number[], target: number[]): void {
    assert.equal(actual.length, target.length);
    assert.ok(actual.every((value, i) => Math.abs(value - target[i]!) <= 2), JSON.stringify({ actual, target }));
}

test("On Now scales and tints cards while the title holds above the scrolling grid", async () => {
    const tv = await fortyStations();
    try {
        const heading = await frame(tv, ".live-tv-title");
        const box = () => frame(tv, ".live-tv-card:focus");
        const firstCard = await box();
        const cards = tv.page.locator(".live-tv-card");
        const facts = await cards.nth(1).evaluate(node => {
            const style = (selector: string) => getComputedStyle(node.querySelector(selector)!);
            const icon = node.querySelector<SVGPathElement>(".live-tv-play path")!;
            return [node.getBoundingClientRect().width, style(".live-tv-picture").height,
                getComputedStyle(node).color, style(".live-tv-progress").backgroundColor, style(".live-tv-play").backgroundColor,
                icon.isPointInFill(new DOMPoint(20, 12)), icon.isPointInFill(new DOMPoint(12, 4))];
        });
        const badge = await cards.nth(4).locator(".live-tv-badge").elementHandle();
        const originalText = await badge!.evaluateHandle(node => node.firstChild);
        await cards.first().locator(".live-tv-picture .browse-art-fallback").waitFor();
        const reads = tv.fake.requests.length;
        const positions = [firstCard];
        for (let i = 1; i <= 9; i++) {
            await tv.remote(40);
            if (i === 2) await box();
            if (i === 4 || i === 8) positions.push(await box());
        }
        for (let i = 0; i < 3; i++) await tv.remote(39);
        positions.push(await box());
        console.log("On Now focus and idle card", positions, facts);
        assert.equal(await originalText.evaluate(node => node?.isConnected), true, "scrolling within a minute leaves the existing clock text in place");
        assert.equal(await tv.focused(), "channel:40");
        assert.equal(tv.fake.requests.length, reads);
        assert.deepEqual(await frame(tv, ".live-tv-title"), heading);
        near(firstCard, [85, 213, 432, 428]);
        near(positions[1]!, [85, 479, 432, 428]);
        near(positions[2]!, [85, 479, 432, 428]);
        near(positions[3]!, [1404, 551, 432, 394]);
        assert.deepEqual(facts, [417.5, "226px", "rgb(237, 237, 237)", "rgb(129, 140, 248)", "rgba(0, 0, 0, 0.64)", true, false]);
        assert.match(await cards.nth(1).innerText(), /new/i);
        assert.match(await cards.nth(2).innerText(), /premiere/i);
        assert.equal(await cards.nth(2).locator(".live-tv-progress").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(247, 82, 89)");
    } finally { await tv.page.context().close(); }
});

test("a tuning channel shows its identity over the message with no buttons and returns to the centred station", async () => {
    const tv = await fortyStations();
    try {
        for (const code of [40, 40, 40, 40, 39, 39]) await tv.remote(code);
        assert.equal(await tv.focused(), "channel:19");
        tv.fake.script(station("19"), gap);
        const held = tv.fake.hold(station("19"));
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tunes(tv).length === 1, "tuning");
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        assert.match(await tv.page.locator(".channel-card .player-footer").innerText(), /Channel 19[\s\S]*The Glass Horizon/);
        assert.equal(await tv.page.locator(".channel-card .channel-message").innerText(), "Tuning…");
        assert.equal(await tv.page.locator(".channel-card [role=progressbar]").isVisible(), true);
        near(await frame(tv, ".channel-card .player-footer .live-tv-logo"), [80, 60, 52, 52]);
        const [, top, , height] = await frame(tv, ".channel-card .channel-message");
        near([top! + height! / 2, height!], [540, 126]);
        assert.equal(await tv.page.locator(".channel-live-badge:visible, .channel-action").count(), 0);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/tuning-scheduled.png", animations: "disabled" });
        held.release();
        await message(tv, "Nothing playing right now");
        assert.equal(await tv.focused(), "channels");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:19" && !tv.pendingReplies, "return to card 19");
        const restored = await frame(tv, ".live-tv-card:focus");
        console.log("Returned card", restored);
        near(restored, [964, 401, 432, 394]);
    } finally { await tv.page.context().close(); }
});

test("the compact Channels list opens on the playing station and scrolls beneath its heading", async () => {
    const tv = await fortyStations();
    try {
        for (const code of [40, 40, 40, 39, 39, 39]) await tv.remote(code);
        assert.equal(await tv.focused(), "channel:16");
        tv.fake.script(station("16"), airing("a", "42", 60000, "16"));
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.jump(6000);
        await holdForChannels(tv);
        const heading = await frame(tv, ".channel-drawer > h1");
        const box = () => frame(tv, ".channel-station-row:focus");
        const positions = [await box()];
        const current = tv.page.locator('.channel-station-row[aria-current="true"]');
        const color = () => current.locator(".live-tv-progress").evaluate(node => getComputedStyle(node).backgroundColor);
        const focused = await color();
        await tv.eventually(async () => !tv.pendingReplies, "drawer ready");
        const reads = tv.fake.requests.length;
        for (let i = 1; i <= 8; i++) {
            await tv.remote(40);
            if (i === 1 || i === 8) positions.push(await box());
        }
        console.log("Channels list", positions);
        assert.equal(tv.fake.requests.length, reads);
        assert.equal(await tv.focused(), "station:24");
        assert.deepEqual(await frame(tv, ".channel-drawer > h1"), heading);
        assert.deepEqual(heading, [112, 0, 668, 108]);
        assert.deepEqual(positions, [[132, 536, 628, 116], [132, 656, 628, 116], [132, 874, 628, 116]]);
        assert.equal(focused, "rgb(255, 66, 69)");
        assert.equal(await color(), focused);
        assert.doesNotMatch(await current.innerText(), /Next:/);
        assert.equal(await current.locator(".channel-remaining").innerText(), "Watching");
        assert.equal(await current.locator(".channel-station-line bdi").first().innerText(), "16");
        assert.equal((await current.locator(".live-tv-logo").boundingBox())!.width, 62);
        assert.equal((await current.locator(".live-tv-progress").boundingBox())!.height, 5);
    } finally { await tv.page.context().close(); }
});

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
        assert.equal(await tv.focused(), "onNow");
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
        assert.equal(await tv.focused(), "home");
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
const airing = (id: string, file: string, slotMs = 6000, channelId = "ch-000") => ({ status: 200, body: {
    ...tuned, program: { ...tuned.program as object, id, channel_id: channelId }, file_id: file, media_item_id: "movie-1", start_position_seconds: 12.5,
    slot_end_at: new Date(Date.parse(String(tuned.server_time)) + slotMs).toISOString(),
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
        await stopped(tv, "/playback/", 2);
    } finally { await tv.page.context().close(); }
});

const liveTune = { status: 200, body: { status: "session_required", mode: "live", server_time: tuned.server_time, lineup_revision: "one" } };
const sessionPath = "/tv/sessions/session-7";
const liveStart = "/tv/channels/ch-104/session";
const ready = { ...fixture("tv_live_session_ready"), heartbeat_interval_seconds: 3 };
const livePage = { status: 200, body: { ...page, items: [card("ch-104", "live")] } };

const lastChannel = "/settings/values/tv.last_channel?scope=profile_device";
const channelWrites = (tv: Tv) => tv.fake.requests.filter(r => r.path === lastChannel);

for (const action of ["stay", "change", "leave"]) test(`last channel waits for five seconds of scheduled picture before a save: ${action}`, async () => {
    const { tv } = await open();
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 39;
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(station("ch-001"), problem(404, "not_found", "gone"));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "waiting on AVPlay");
        await tv.jump(5000);
        assert.equal(channelWrites(tv).length, 0);
        await finishProgrammeStart(tv);
        await tv.jump(4999);
        assert.equal(channelWrites(tv).length, 0);
        if (action === "change") await tv.remote(427);
        if (action === "leave") await tv.remote(413);
        await tv.jump(1);
        if (action === "stay") {
            await tv.eventually(async () => channelWrites(tv).length === 1, "saved after five seconds");
            const [save] = channelWrites(tv);
            assert.equal(save?.method, "PUT");
            assert.deepEqual(save?.body, { value: "ch-000" });
            assert.equal(save?.headers["x-profile-id"], "p-owner");
            assert.ok(save?.headers["x-silo-device-id"]);
        }
        await tv.jump(300);
        if (action === "change") await tv.eventually(async () => paths(tv).includes(station("ch-001")) && !tv.pendingReplies, "refused");
        await tv.jump(6000);
        assert.equal(channelWrites(tv).length, action === "stay" ? 1 : 0);
    } finally { await tv.page.context().close(); }
});

for (const firstMs of [4000, 5000]) test(`a scheduled switch after ${firstMs} ms needs five seconds on the new station`, async () => {
    const { tv } = await open();
    try {
        new FakeSettings(tv.fake).revision = 39;
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(station("ch-001"), airing("b", "43", 60000, "ch-001"));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.jump(firstMs);
        const saved = () => channelWrites(tv).map(r => r.body?.value);
        const before = firstMs === 5000 ? ["ch-000"] : [];
        if (before.length) await tv.eventually(async () => saved().length === 1 && !tv.pendingReplies, "first station saved");
        await tv.remote(427);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        await tv.jump(1000);
        assert.deepEqual(saved(), before);
        await tv.jump(3999);
        assert.deepEqual(saved(), before);
        await tv.jump(1);
        await tv.eventually(async () => saved().length === before.length + 1, "second station saved");
        assert.deepEqual(saved(), [...before, "ch-001"]);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
    } finally { await tv.page.context().close(); }
});

test("last channel counts time on the same station across a scheduled programme change", async () => {
    const { tv } = await open();
    try {
        new FakeSettings(tv.fake).revision = 39;
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 2600), airing("b", "43", 60000));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.jump(3000);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "next programme");
        await tv.jump(2000);
        assert.equal(channelWrites(tv).length, 0);
        await finishProgrammeStart(tv);
        await tv.jump(1999);
        assert.equal(channelWrites(tv).length, 0);
        await tv.jump(1);
        await tv.eventually(async () => channelWrites(tv).length === 1, "five seconds on this station");
        assert.deepEqual(channelWrites(tv)[0]?.body, { value: "ch-000" });
    } finally { await tv.page.context().close(); }
});

for (const [ending, slotMs, waitMs, remainingMs] of [
    ["natural gap", 10000, 7400, 2000],
    ["early stop", 60000, 5000, 5000],
    ["pause on a held frame", 6000, 3400, 2000],
] as const) test(`last channel after ${ending} needs ${remainingMs} ms more picture`, async () => {
    const { tv } = await open();
    try {
        const early = ending === "early stop";
        new FakeSettings(tv.fake).revision = 39;
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", slotMs), airing("b", "43", 60000));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.jump(3000);
        if (ending === "pause on a held frame") await tv.remote(40);
        await tv.page.evaluate(position => {
            window.webapis.avplay.tick(position);
            window.webapis.avplay.listener!.onstreamcompleted();
        }, early ? 25000 : 7200000);
        await stopped(tv, "/playback/", 1);
        if (ending === "pause on a held frame") {
            await pauseButton(tv).focus();
            await tv.page.keyboard.press("Enter");
            assert.equal(await pauseButton(tv).getAttribute("aria-label"), "Play");
        }
        await tv.jump(waitMs);
        await finishProgrammeStart(tv);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", early ? "42" : "43"]);
        await tv.jump(remainingMs - 1);
        assert.equal(channelWrites(tv).length, 0);
        await tv.jump(1);
        await tv.eventually(async () => channelWrites(tv).length === 1, "five seconds of scheduled picture");
        assert.deepEqual(channelWrites(tv)[0]?.body, { value: "ch-000" });
    } finally { await tv.page.context().close(); }
});

for (const join of [0, 36000]) test(`last channel saves the first moving live picture after ${join} ms and a failed save leaves it playing`, async () => {
    const { tv } = await open();
    try {
        new FakeSettings(tv.fake).revision = 39;
        tv.fake.script(feed, livePage);
        tv.fake.script(list, lineup([channel("ch-104", "live")]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", ...Array(4).fill({ status: 200, body: ready }));
        tv.fake.script(lastChannel, problem(500, "internal", "private"));
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(position => {
            const av = window.webapis.avplay;
            av.finishPrepare();
            av.tick(position);
            av.tick(position);
        }, join);
        await tv.remote(19);
        await tv.eventually(async () => await transportState(tv) === "PAUSED" && !tv.pendingReplies, "paused at join");
        assert.equal(channelWrites(tv).length, 0);
        await tv.remote(10252);
        await tv.page.evaluate(position => window.webapis.avplay.tick(position), join + 500);
        await tv.eventually(async () => channelWrites(tv).length === 1 && !tv.pendingReplies, "moving picture");
        assert.deepEqual(channelWrites(tv)[0]?.body, { value: "ch-104" });
        await tv.page.evaluate(position => window.webapis.avplay.tick(position), join + 1000);
        await tv.jump(3000);
        assert.equal(await transportState(tv), "PLAYING");
        assert.equal(channelWrites(tv).length, 1);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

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
        await tv.page.evaluate(() => window.webapis.avplay.finishPrepare());
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.page.evaluate(() => window.webapis.avplay.tick(0));
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.page.evaluate(() => window.webapis.avplay.tick(500));
        await tv.eventually(async () => await tv.page.locator(livePicture).count() === 1, "live picture");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        await tv.jump(3100);
        await tv.remote(10252);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PAUSED");
        await tv.remote(10009);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104" && !tv.pendingReplies, "live exit");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("Pause holds a started live stream while Tuning is still visible, where Play/Pause waits for a picture, and then Play/Pause returns to Tuning", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, livePage, livePage);
        tv.fake.script(list, lineup([channel("ch-104", "live")]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: ready });
        tv.fake.script(sessionPath, { status: 204 });
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(19);
        await tv.eventually(async () => await transportState(tv) === "PAUSED", "paused live stream");
        assert.equal(await tv.page.locator(livePicture).count(), 1);
        await tv.remote(10252);
        await tv.eventually(async () => await transportState(tv) === "PLAYING", "resumed live stream");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.page.evaluate(() => window.webapis.avplay.tick(500));
        await tv.eventually(async () => await tv.page.locator(livePicture).count() === 1, "first live picture");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        assert.equal(await tv.focused(), "pause", "the controls the pause opened stay for the picture");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed live player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("Back during a new live load releases the session while Tuning is visible", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, livePage, livePage);
        tv.fake.script(list, lineup([channel("ch-104", "live")]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready });
        tv.fake.script(sessionPath, { status: 204 });
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed live player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("resuming a live stream keeps its controls while the next picture time is pending", async () => {
    const { tv } = await watchStream();
    try {
        await tv.remote(19);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(415);
        assert.equal(await transportState(tv), "PLAYING");
        assert.equal(await tv.page.locator(".channel-card").count(), 1);
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        assert.equal(await tv.page.locator(livePicture).count(), 1);
        await tv.page.evaluate(() => window.webapis.avplay.tick(0));
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        assert.equal(await tv.page.locator(livePicture).count(), 1);
        await tv.remote(413);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed live player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("a live reconnect keeps the card until the replacement stream reports positive time", async () => {
    const { tv } = await watchStream();
    try {
        const heartbeat = sessionPath + "/heartbeat";
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "upstream_lost" } }]);
        await tv.jump(3100);
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "replacement live prepare");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.page.locator(livePicture).count(), 0);
        await tv.page.evaluate(() => window.webapis.avplay.tick(500));
        await tv.eventually(async () => await tv.page.locator(livePicture).count() === 1, "replacement picture");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed live player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

/** The controls of a live channel stand from the first tune. They wait until it has a picture. */
const livePicture = ".channel-stream:not(.channel-waiting)";
const list = "/tv/channels";
const gap = { status: 200, body: fixture("tv_tune_unavailable") };
const station = (id: string) => "/tv/channels/" + id + "/tune";
const lineup = (items: unknown[]) => ({ status: 200, body: { ...fixture("tv_channels_list"), items } });
const tunes = (tv: Tv) => paths(tv).filter(p => p.endsWith("/tune"));
const message = (tv: Tv, text: string) => tv.eventually(async () => (await tv.page.locator(".channel-card").innerText()).includes(text), text);

const nextWatch = "/watch/episode-2";
const watchedStation = "/tv/on-now?channel_id=ch-000&upcoming=5";
const scheduleAt = (ms: number) => new Date(Date.parse(String(tuned.server_time)) + ms).toISOString();
async function startScheduledPair(tv: Tv, playback: FakePlayback, cachedThird = false) {
    const a = airing("a", "42", 10000);
    const b = airing("b", "43", 70000);
    const end = a.body.slot_end_at;
    const current = { ...a.body.program, title: "First Light", end_at: end, is_new: true };
    const program = { ...b.body.program, title: "The Long Voyage", start_at: end, end_at: b.body.slot_end_at, media_item_id: "episode-2" };
    const third = { ...b.body.program, id: "c", title: "Night Watch", start_at: b.body.slot_end_at, end_at: scheduleAt(130000) };
    playback.items.set("episode-2", ["43"]);
    tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
    tv.fake.script(list, lineup(rows.map(row => row.channel)));
    tv.fake.script(tunePath, a, { status: 200, body: { ...b.body, server_time: end, program, media_item_id: "episode-2" } });
    tv.fake.script(watchedStation, { status: 200, body: {
        ...page, server_time: tuned.server_time, items: [{ ...first, now: { program: current }, next: { program },
            upcoming: cachedThird ? [{ program }, { program: third }] : undefined }],
    } });
    tv.fake.script(nextWatch, { status: 200, body: {
        content_id: "episode-2", type: "episode", title: "Landfall", series_title: "Voyage", season_number: 2, episode_number: 5,
        versions: [{ file_id: "43", audio_tracks: playback.file("43").audio }], effective_subtitle_mode: "off",
    } });
    await enter(tv);
    await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
    const listed = await trackReplyBodies(tv, "/tv/on-now", 200);
    await tv.page.keyboard.press("Enter");
    await finishProgrammeStart(tv);
    await tv.eventually(async () => await listed() === 1, "watched station schedule");
    return { program, third };
}

test("positioned subtitles shrink with the scheduled picture while Channels is open", async () => {
    const { tv, playback } = await open();
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 39;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        playback.next.push({ subtitle: 1, subtitleArtifact: { url: `${tv.fake.origin}/api/v2/sign.ass?token=synthetic`, format: "ass", timing_origin_seconds: 0 } });
        tv.fake.script("/sign.ass?token=synthetic", { status: 200, text: [
            "[Script Info]", "PlayResX: 640", "PlayResY: 360", "[Events]", "Format: Start, End, Text",
            "Dialogue: 0:00:00.00,2:00:00.00,{\\an7\\pos(160,36)}Station sign",
        ].join("\n") });
        await startScheduledPair(tv, playback);
        const sign = tv.page.locator(".player-caption-viewport").getByText("Station sign", { exact: true });
        assert.equal(await sign.count(), 1);
        const full = (await sign.boundingBox())!;
        assert.deepEqual([full.x, full.y], [480, 108]);
        await holdForChannels(tv);
        assert.equal(await tv.focused(), "station:ch-000");
        const small = (await sign.boundingBox())!;
        assert.deepEqual([Math.round(small.x), Math.round(small.y)], [1065, 160]);
        assert.ok(Math.abs(small.height / full.height - 0.59375) < 0.001);
        await tv.remote(10009);
        assert.deepEqual(await sign.boundingBox(), full);
        await playbackSetting(tv, "aspect");
        assert.equal(await tv.page.locator(".channel-frame .player").getAttribute("dir"), "rtl");
        assert.deepEqual(await sign.boundingBox(), full, "a left-hand menu keeps the same picture origin");
    } finally { await tv.page.context().close(); }
});

test("a prepared programme keeps Channels focus and waits for tune before replacing the picture", async () => {
    const { tv, playback } = await open();
    try {
        await startScheduledPair(tv, playback);
        const consumed = await trackReplyBodies(tv, nextWatch, 200);
        const reads = () => tv.fake.requests.filter(r => r.path.startsWith(nextWatch)).map(r => r.path);
        await tv.jump(1999);
        assert.deepEqual(reads(), []);
        await tv.jump(1);
        await tv.eventually(async () => await consumed() === 1, "prepared Watch detail");
        const tune = tv.fake.hold(tunePath);
        await holdForChannels(tv);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.jump(7900);
        await tv.eventually(async () => tunes(tv).length === 2, "fresh tune");
        assert.equal(starts(tv).length, 1);
        assert.equal(await tv.focused(), "station:ch-001");
        tune.release();
        await finishCoveredProgramme(tv);
        assert.equal(await tv.focused(), "station:ch-001");
        assert.deepEqual(reads(), [nextWatch]);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "43"]);
        assert.deepEqual([...playback.sessions.values()].map(s => !!s.receipt), [true, false]);
        assert.equal(await tv.page.locator("object.player-video").count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        await tv.remote(38);
        assert.equal(await tv.page.locator(".player-footer .player-title").innerText(), "Landfall");
    } finally { await tv.page.context().close(); }
});

for (const cached of [true, false]) test(`Channels advances the focused row ${cached ? "from cache" : "during one held refill"}`, async () => {
    const { tv, playback } = await open();
    let held: ReturnType<typeof tv.fake.hold> | undefined;
    try {
        const { program, third } = await startScheduledPair(tv, playback, cached);
        if (!cached) {
            tv.fake.script(watchedStation, { status: 200, body: {
                ...page, server_time: scheduleAt(10000), items: [{ ...first,
                    now: { program: { ...program, title: "Revised Voyage", is_premiere: true } }, next: { program: third } }],
            } });
            held = tv.fake.hold(watchedStation);
        }
        const reads = () => paths(tv).filter(path => path.startsWith("/tv/on-now"));
        const consumed = await trackReplyBodies(tv, nextWatch, 200);
        await tv.jump(2000);
        await tv.eventually(async () => await consumed() === 1, "Watch preload");
        await holdForChannels(tv);
        const row = tv.page.locator('[data-focus="station:ch-000"]');
        const button = await row.elementHandle();
        const title = row.locator(".channel-station-title");
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.jump(7499);
        assert.equal(await title.innerText(), "First Light");
        assert.match(await row.locator(".live-tv-mark").innerText(), /^new$/i);
        assert.deepEqual(reads(), [feed, watchedStation]);
        await tv.jump(1);
        if (held) await tv.eventually(async () => tv.fake.heldReplies === 1, "one schedule refill");
        assert.equal(await title.innerText(), "The Long Voyage");
        assert.doesNotMatch(await row.innerText(), /First Light/);
        assert.equal(await row.locator(".live-tv-mark").count(), 0);
        assert.equal(await row.locator(".live-tv-progress").evaluate(node => (node as HTMLElement).style.width), "0%");
        assert.equal(await button!.evaluate(node => document.activeElement === node), true);
        if (held) {
            held.release();
            await tv.eventually(async () => await title.innerText() === "Revised Voyage", "corrected schedule");
            assert.match(await row.locator(".live-tv-mark").innerText(), /^premiere$/i);
        }
        assert.equal(await button!.evaluate(node => document.activeElement === node), true);
        assert.equal(await row.getAttribute("aria-current"), "true");
        assert.deepEqual(reads(), cached ? [feed, watchedStation] : [feed, watchedStation, watchedStation]);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 1);
    } finally { held?.release(); await tv.page.context().close(); }
});

test("Channels keeps another station focused through a gap, a missing listing and a lineup refill", async () => {
    const { tv } = await open();
    try {
        const clip = (title: string, start: number, end: number) => ({
            program: { ...now.program as object, title, channel_id: "ch-001", start_at: scheduleAt(start), end_at: scheduleAt(end) },
        });
        const other = { channel: rows[1]!.channel, now: clip("Morning", -60000, 3000),
            next: { program: { ...clip("Withheld title", 7000, 10000).program, listing: "none", is_new: true } } };
        const fresh = { channel: other.channel, now: clip("Evening", 10000, 130000) };
        tv.fake.script(feed, { status: 200, body: { ...page, items: [first, other] } },
            { status: 200, body: { ...page, server_time: scheduleAt(10000), items: [rows[2], fresh, first] } });
        tv.fake.script(list, lineup([first.channel, other.channel, { ...channel("ch-002"), listed: false }]));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await holdForChannels(tv);
        await tv.remote(40);
        const row = tv.page.locator('[data-focus="station:ch-001"]');
        const button = await row.elementHandle();
        const title = row.locator(".channel-station-title");
        const remaining = row.locator(".channel-remaining");
        assert.equal(await title.innerText(), "Morning");
        assert.match(await remaining.innerText(), /left/);
        await tv.jump(2500);
        assert.equal(await title.innerText(), "Nothing scheduled");
        assert.equal(await remaining.innerText(), "");
        assert.equal(await row.locator(".channel-progress").isVisible(), false);
        await tv.jump(4000);
        assert.equal(await title.innerText(), "No listings");
        assert.doesNotMatch(await row.innerText(), /Withheld title/);
        assert.equal(await row.locator(".live-tv-mark").count(), 0);
        assert.equal(await row.locator(".channel-progress").isVisible(), false);
        assert.deepEqual(paths(tv).filter(p => p.startsWith("/tv/on-now")), [feed, watchedStation]);
        await tv.jump(3000);
        await tv.eventually(async () => await title.innerText() === "Evening", "fresh station listing");
        assert.match(await remaining.innerText(), /2.*left/);
        assert.equal(await row.locator(".channel-progress").isVisible(), true);
        assert.equal(await button!.evaluate(node => document.activeElement === node), true);
        assert.deepEqual(await tv.page.locator(".channel-station-row").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))),
            ["station:ch-000", "station:ch-001"]);
        assert.equal(await tv.page.locator('.channel-station-row[aria-current="true"]').getAttribute("data-focus"), "station:ch-000");
        assert.deepEqual(paths(tv).filter(p => p.startsWith("/tv/on-now")), [feed, watchedStation, feed]);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

for (const action of ["switch", "exit", "suspend"] as const) test(`a scheduled ${action} cancels the pending Watch preload`, async () => {
    const { tv, playback } = await open();
    const held = tv.fake.hold(nextWatch);
    try {
        await startScheduledPair(tv, playback);
        await tv.jump(2000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "pending Watch detail");
        const cancelled = tv.page.waitForEvent("requestfailed", r => new URL(r.url()).pathname === "/api/v2" + nextWatch);
        if (action === "suspend") await visibility(tv, true);
        else await tv.remote(action === "exit" ? 413 : 427);
        await cancelled;
        held.release();
        await stopped(tv, "/playback/", 1);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 1);
    } finally { held.release(); await tv.page.context().close(); }
});

test("channel keys pressed before a long lineup finishes loading move once to the right station", async () => {
    const { tv } = await open();
    const more = list + "?cursor=more";
    const rest = tv.fake.hold(more);
    try {
        tv.fake.script(feed, { status: 200, body: { ...page, items: [card("b")] } });
        tv.fake.script(list, { status: 200, body: { ...fixture("tv_channels_list"), items: [channel("a"), channel("b")], page: { has_more: true, next_cursor: "more" } } });
        tv.fake.script(more, lineup([channel("c"), channel("d"), channel("e")]));
        for (const id of ["b", "d"]) tv.fake.script(station(id), gap);
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:b", "first card");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        await tv.remote(427);
        await tv.remote(427);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "rest of the lineup");
        await tv.jump(1000);
        assert.deepEqual(tunes(tv), [station("b")]);
        rest.release();
        await tv.eventually(async () => !tv.pendingReplies, "complete lineup");
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 2, "one tune");
        await tv.jump(1000);
        assert.deepEqual(tunes(tv), ["b", "d"].map(station));
        assert.deepEqual(paths(tv).filter(p => p.startsWith(list + "?")), [more]);
    } finally { rest.release(); await tv.page.context().close(); }
});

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
        assert.equal(await tv.focused(), "channels");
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
        await tv.remote(428);
        held.release();
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.equal(starts(tv).length, 0);
        await tv.remote(37);
        assert.equal(await tv.focused(), "guide");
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
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); window.webapis.avplay.tick(500); });
        await tv.jump(3000);
        await message(tv, "repeating clip");
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /private|master\.m3u8/);
        await tv.remote(427);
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

for (const timeout of [false, true]) test(`rapid channel changes wait for ${timeout ? "one shared 15s deadline" : "the abandoned START and DELETE"} before starting only the final station`, async () => {
    const { tv, playback } = await open();
    const post = tv.fake.hold("/playback/start");
    let stop: ReturnType<typeof tv.fake.hold> | undefined;
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(station("ch-002"), airing("b", "43", 60000, "ch-002"));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "allocated first session");
        const id = [...playback.sessions.keys()][0]!;
        stop = tv.fake.hold(`/playback/${id}`);
        await tv.remote(427);
        await tv.jump(100);
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 2 && tv.pendingReplies === 1, "final station tune");
        assert.equal(starts(tv).length, 1);
        if (timeout) await tv.jump(9600);
        post.release();
        await stopped(tv, "/playback/", 1);
        assert.equal(starts(tv).length, 1);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares), 0);
        if (timeout) {
            await tv.jump(4999);
            assert.equal(starts(tv).length, 1);
            await tv.jump(1);
            await tv.eventually(async () => starts(tv).length === 2, "one release deadline from the first switch");
        }
        stop.release();
        await finishProgrammeStart(tv);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-002")]);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "43"]);
        assert.deepEqual([...playback.sessions.values()].map(s => !!s.receipt), [true, false]);
        assert.equal(await tv.page.locator("object.player-video").count(), 1);
    } finally { post.release(); stop?.release(); await tv.page.context().close(); }
});

test("a scheduled stream limit leaves the viewer on the channel with a local explanation", async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(r => r.channel)));
        tv.fake.script(tunePath, airing("a", "42", 360000));
        playback.next.push({ terminal: "stream_limit_reached" });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Your account has reached its stream limit");
        assert.equal(await tv.focused(), "guide");
        await tv.remote(39);
        assert.equal(await tv.focused(), "channels");
        await tv.remote(37);
        assert.equal(await tv.focused(), "guide");
        await tv.remote(37);
        assert.equal(await tv.focused(), "next-channel");
        await tv.remote(37);
        assert.equal(await tv.focused(), "previous-channel");
        await tv.remote(39);
        await tv.remote(39);
        assert.equal(await tv.focused(), "guide");
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channels");
        await tv.jump(300001);
        tv.fake.script(station("ch-001"), gap);
        await tv.remote(427);
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(paths(tv).filter(p => p === feed), [feed], "closing Channels stops lineup refills");
        tv.fake.script(tunePath, airing("a", "42"));
        tv.fake.script("/playback/start", problem(409, "tv_stream_limit_reached", "private"));
        await tv.remote(428);
        await tv.jump(300);
        await message(tv, "Your account has reached its stream limit");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001"), tunePath]);
        assert.equal(starts(tv).length, 2);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channel:ch-000");
    } finally { await tv.page.context().close(); }
});

test("a missing file and a refused scheduled version leave Channels and channel stepping usable", async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(station("ch-001"), airing("b", "43", 60000, "ch-001"));
        tv.fake.script(station("ch-002"), gap);
        tv.fake.script("/playback/start", problem(404, "not_found", "private"));
        playback.next.push({ terminal: "no_alternate_version" });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        for (const file of ["42", "43"]) {
            await message(tv, "This program can’t be played right now");
            assert.equal(starts(tv).at(-1)?.body?.file_id, file);
            assert.doesNotMatch(await tv.page.locator(".channel-card").innerText(), /private|Cannot play|no_alternate_version/);
            assert.equal(await tv.focused(), "guide");
            await tv.remote(39);
            assert.equal(await tv.focused(), "channels");
            await tv.page.keyboard.press("Enter");
            assert.equal(await tv.page.locator(".channel-station-row:focus").count(), 1);
            await tv.remote(10009);
            assert.equal(await tv.focused(), "channels");
            await tv.remote(427);
            await tv.jump(300);
        }
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001"), station("ch-002")]);
        assert.equal(starts(tv).length, 2);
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
        await stopped(tv, "/playback/", 1);
        await tv.jump(30000);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

for (const [key, reason] of [[427, "limit"], [428, "limit"], [427, "unanswered"]] as const)
test(`a refused change to live returns to the previous picture and ${key === 427 ? "the next press skips the refused station" : "pressing back passes the picture on the second press"} (${reason})`, async () => {
    const { tv, playback } = await open();
    try {
        const channels = [channel("ch-000"), channel("ch-104", "live"), channel("ch-002")];
        const body = { ...page, items: channels.map(channel => ({ channel })) };
        tv.fake.script(feed, { status: 200, body }, { status: 200, body });
        tv.fake.script(list, lineup(channels));
        tv.fake.script(tunePath, airing("a", "42"), airing("a", "42", 60000));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, reason === "limit" ? problem(409, "tv_stream_limit_reached", "private")
            : problem(503, "dependency_unavailable", "private"));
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
        const preflight = await trackReplyBodies(tv, "/playback/capabilities", 200);
        const release = tv.fake.hold(`/playback/${[...playback.sessions.keys()][0]}`);
        try {
            await tv.remote(427);
            await tv.jump(300);
            await tv.eventually(async () => await preflight() === 1 && tv.fake.heldReplies === 1, "live preflight while scheduled STOP is pending");
            assert.equal(paths(tv).includes(liveStart), false);
        } finally { release.release(); }
        await tv.eventually(async () => starts(tv).length === 2, "previous programme resumed");
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "42"]);
        // The way back tunes first. The reason waits for its picture.
        assert.equal(await tv.page.locator(".channel-notice").isVisible(), false);
        const notice = await tv.page.locator(".channel-notice").textContent();
        assert.ok(notice);
        assert.match(notice, /Couldn’t switch to .*ch-104/);
        assert.match(notice, reason === "limit" ? /Try again when someone stops watching\./ : /The channel is not answering/);
        assert.doesNotMatch(notice, /private/);
        await tv.jump(7000);
        await finishProgrammeStart(tv);
        assert.equal(await tv.page.locator(".channel-notice").isVisible(), true);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1);
        await tv.jump(7999);
        assert.equal(await tv.page.locator(".channel-notice").textContent(), notice);
        await tv.jump(1);
        assert.equal(await tv.page.locator(".channel-notice").textContent(), "");
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
        // Back from the refused station is the one on screen, so the press after it moves on.
        if (key === 428) await tv.remote(key);
        await tv.remote(key);
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-104"), tunePath, station("ch-002")]);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channel:ch-002");
    } finally { await tv.page.context().close(); }
});

async function holdForChannels(tv: Tv): Promise<void> {
    await tv.down(38);
    await tv.jump(500);
    await tv.up(38);
}

async function watchScheduled(firstSlotMs?: number, remember = false, events?: FakeEventsServer) {
    const { tv } = await open();
    if (events) {
        events.advertiseTV(tv);
        await events.attach(tv);
    }
    tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
    tv.fake.script(list, lineup(rows.map(row => row.channel)));
    tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
    if (firstSlotMs) tv.fake.script(tunePath, airing("a", "42", firstSlotMs), airing("b", "43"));
    else tv.fake.script(tunePath, { status: 200, body: {
        ...tuned, file_id: "42", media_item_id: "movie-1", start_position_seconds: 90,
        program: { ...now.program as object, is_new: true },
    } });
    await enter(tv, ["scheduled"], remember);
    await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
    await tv.page.keyboard.press("Enter");
    await finishProgrammeStart(tv);
    assert.equal(await transportState(tv), "PLAYING");
    await tv.remote(38);
    return tv;
}

const buttons = (tv: Tv) => tv.page.locator(".player-transport button:visible").evaluateAll(items => items.map(b => b.getAttribute("data-focus")));

const transportState = (tv: Tv) => tv.page.evaluate(() => window.webapis.avplay.state);
const seekCalls = (tv: Tv) => tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("seekTo")));
const pauseButton = (tv: Tv) => tv.page.locator('.player-transport [data-focus="pause"]');

async function finishProgrammePrepare(tv: Tv): Promise<void> {
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "programme prepare");
    await tv.page.evaluate(() => {
        const { avplay } = window.webapis;
        avplay.finishPrepare();
        if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
    });
}

async function finishCoveredProgramme(tv: Tv): Promise<void> {
    await finishProgrammePrepare(tv);
    await tv.eventually(async () => !tv.pendingReplies && await transportState(tv) === "PLAYING", "new picture");
}

async function finishProgrammeStart(tv: Tv): Promise<void> {
    await finishProgrammePrepare(tv);
    await tv.eventually(async () => !tv.pendingReplies && await pauseButton(tv).isVisible(), "programme controls");
}

async function playbackSetting(tv: Tv, setting: string): Promise<void> {
    if (await tv.page.locator(".player-overlay-hidden").count()) await tv.remote(38);
    await tv.page.locator('[data-focus="playback"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="video-' + setting + '"]').focus();
}

async function fiveMinutes(tv: Tv): Promise<void> {
    await playbackSetting(tv, "sleep");
    await tv.page.keyboard.press("Enter");
    await tv.remote(40);
    assert.equal(await tv.focused(), "subtitle-picker:5");
    await tv.page.keyboard.press("Enter");
}

test("scheduled picture skips add up to the live edge and a held skip cannot pass it", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(10009);
        const initial = await seekCalls(tv);
        await tv.remote(39);
        assert.equal(await tv.page.locator(".player-time-note").innerText(), "Live");
        assert.deepEqual(await seekCalls(tv), initial);
        await tv.remote(37);
        assert.deepEqual(await seekCalls(tv), [...initial, "seekTo 80000"]);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.remote(37);
        await tv.remote(37);
        await tv.jump(350);
        assert.deepEqual(await seekCalls(tv), [...initial, "seekTo 80000", "seekTo 60000"]);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.jump(6000);
        const before = await seekCalls(tv);
        await tv.remote(39);
        assert.deepEqual(await seekCalls(tv), [...before, "seekTo 70000"]);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        for (let i = 0; i < 4; i++) await tv.remote(39);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator(".player-transport:visible, .player-footer:visible, .channel-drawer").count(), 0);
        assert.equal(await tv.page.locator(".channel-edge").isVisible(), true);
        await tv.jump(349);
        assert.deepEqual(await seekCalls(tv), [...before, "seekTo 70000"]);
        await tv.jump(1);
        assert.deepEqual(await seekCalls(tv), [...before, "seekTo 70000", "seekTo 96350"]);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.down(39);
        await tv.jump(300);
        await tv.up(39);
        assert.equal(await tv.page.locator(".player-bar").getAttribute("aria-valuenow"), "97");
        await tv.remote(13);
        assert.deepEqual(await seekCalls(tv), [...before, "seekTo 70000", "seekTo 96350", "seekTo 97000"]);
        assert.equal(await tv.focused(), "position");
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

for (const origin of ["Play/Pause", "the picture"]) test(`Channels opens from ${origin} after a pending picture skip`, async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(10009);
        const initial = await seekCalls(tv);
        await tv.remote(37);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.remote(37);
        if (origin === "Play/Pause") await tv.remote(13);
        assert.equal(await tv.focused(), origin === "Play/Pause" ? "pause" : "player");
        await holdForChannels(tv);
        assert.equal(await tv.focused(), "station:ch-000");
        assert.deepEqual(await seekCalls(tv), [...initial, "seekTo 80000"]);
    } finally { await tv.page.context().close(); }
});

test("scheduled skips distinguish five seconds behind live from Go to live and stop in the first second", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(10009);
        const initial = await seekCalls(tv);
        await tv.jump(5000);
        await tv.remote(39);
        assert.equal(await tv.page.locator(".player-time-note").innerText(), "Live");
        assert.deepEqual(await seekCalls(tv), initial);
        await tv.jump(1);
        await tv.remote(39);
        assert.deepEqual(await seekCalls(tv), [...initial, "seekTo 95001"]);
        assert.equal(await tv.page.locator(".player-time-note").isVisible(), false);
        await tv.page.evaluate(() => {
            const { avplay } = window.webapis;
            avplay.finishSeek();
            avplay.tick(95001);
            avplay.tick(500);
        });
        assert.equal(await tv.page.locator(".player-bar").getAttribute("aria-valuenow"), "0.5");
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        const goLive = tv.page.locator('[data-focus="go-live"]');
        assert.equal(await goLive.isVisible(), true);
        await tv.page.locator(".channel-frame .player").evaluate(node => node.setAttribute("dir", "rtl"));
        assert.equal((await goLive.boundingBox())!.x, 80, "Go to live follows the trailing edge in Arabic");
        await tv.remote(38);
        await tv.remote(37);
        assert.equal(await tv.focused(), "position");
        assert.equal(await tv.page.locator(".player-time-note").innerText(), "Rewind isn’t available");
        await tv.jump(3000);
        assert.equal(await tv.page.locator(".player-time-note").isVisible(), false);
        assert.deepEqual(await seekCalls(tv), [...initial, "seekTo 95001"]);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("live picture skips show the timeline and the rewind note without moving focus or seeking", async () => {
    const { tv, tune } = await watchStream({ listed: true });
    try {
        const timeline = tv.page.locator(".player-overlay");
        for (const [key, width] of [[37, "30.4315%"], [39, "30.4762%"]] as const) {
            await tv.remote(key);
            assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
            assert.equal(await tv.page.locator(".channel-drawer, .player-transport:visible, .player-title:visible").count(), 0);
            assert.equal(await timeline.locator(".player-bar-passive .player-bar-track").isVisible(), true);
            assert.equal(await timeline.locator(".player-time-elapsed").innerText(), "4:30 AM");
            assert.equal(await timeline.locator(".player-bar-fill").evaluate(node => (node as HTMLElement).style.width), width);
            assert.equal(await timeline.locator(".player-time-remaining").innerText(), "1h 18m left");
            assert.equal(await tv.page.getByText("Rewind isn’t available").isVisible(), true);
            const start = await timeline.locator(".player-time-elapsed").boundingBox();
            const note = await timeline.locator(".player-time-note").boundingBox();
            const remaining = await timeline.locator(".player-time-remaining").boundingBox();
            assert.ok(start && note && remaining);
            assert.ok(note.x - (start.x + start.width) >= 22);
            assert.ok(remaining.x - (note.x + note.width) >= 22);
            assert.equal(await timeline.locator(".player-time-remaining").evaluate(node => getComputedStyle(node).opacity), "1");
            await tv.jump(2999);
            assert.equal(await tv.page.getByText("Rewind isn’t available").isVisible(), true);
        }
        await tv.jump(1);
        assert.equal(await tv.page.locator(livePicture).isVisible(), false);
        await tv.down(37);
        await tv.jump(299);
        assert.equal(await tv.page.locator(livePicture).isVisible(), false);
        await tv.jump(1);
        assert.equal(await tv.page.getByText("Rewind isn’t available").isVisible(), true);
        await tv.up(37);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        assert.equal(await tv.page.getByText("Rewind isn’t available").isVisible(), false);
        assert.deepEqual(await seekCalls(tv), []);
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(tunes(tv), [tune]);
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

test("a scheduled change hides controls until Up or Select reveals Play/Pause", async () => {
    const tv = await watchScheduled();
    try {
        assert.equal(await tv.focused(), "pause");
        tv.fake.script(station("ch-001"), airing("c", "43", 60000, "ch-001"));
        await tv.remote(427);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        const hidden = tv.page.locator(".player-overlay-hidden");
        assert.equal(await hidden.count(), 1);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        await tv.jump(5000);
        assert.equal(await hidden.count(), 1);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "pause");
        assert.equal(await hidden.count(), 0);
        await tv.page.keyboard.press("Enter");
        assert.equal(await transportState(tv), "PAUSED");
    } finally { await tv.page.context().close(); }
});

test("a paused channel shows the advancing live edge separately from the viewer position", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(19);
        const bar = tv.page.locator(".player-bar");
        const edge = bar.locator(".channel-edge");
        assert.equal(await edge.count(), 1);
        const check = async (seconds: number) => {
            const bounds = (await edge.boundingBox())!;
            const track = (await bar.locator(".player-bar-track").boundingBox())!;
            const duration = Number(await bar.getAttribute("aria-valuemax"));
            assert.deepEqual([bounds.width, bounds.height], [5, 54]);
            assert.ok(Math.abs(bounds.x + 2.5 - track.x - track.width * seconds / duration) < 1);
            assert.equal(await bar.getAttribute("aria-valuenow"), "90");
        };
        await check(90);
        await tv.jump(21000);
        await check(111);
    } finally { await tv.page.context().close(); }
});

test("a scheduled fallback keeps the playing file and live edge across pause and suspend", async () => {
    const { tv, playback } = await open();
    try {
        const again = airing("a", "42", 60000);
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)), lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 81000), { ...again, body: { ...again.body, start_position_seconds: 33.5 } });
        const upcoming = { status: 200, body: fixture("tv_on_now_channel") };
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", upcoming, upcoming);
        playback.next.push({ effectiveFileId: "43", durationSeconds: 100, timeline: { source_start_seconds: 10, player_start_seconds: 10 } }, { durationSeconds: 100 });
        await enter(tv, ["scheduled"], true);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.remote(38);
        await tv.remote(19);
        const edge = () => tv.page.locator(".channel-edge").evaluate(node => (node as HTMLElement).style.left);
        assert.equal(await edge(), "10%");
        await tv.jump(21000);
        assert.equal(await edge(), "31%");
        assert.ok((await buttons(tv)).includes("go-live"));
        tv.fake.script(probe, { status: 200, body: available });
        await visibility(tv, true);
        await stopped(tv, "/playback/", 1);
        await visibility(tv, false);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await edge(), "31%");
        assert.deepEqual(starts(tv).map(r => [r.body?.file_id, r.body?.start_position, r.body?.audio_track_id]),
            [["42", 12.5, undefined], ["43", 10, "file:43:audio:0"]]);
        await tv.page.locator('[data-focus="go-live"]').focus();
        await tv.page.keyboard.press("Enter");
        assert.equal((await seekCalls(tv)).at(-1), "seekTo 31000");
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(tunes(tv), [tunePath, tunePath]);
        assert.deepEqual(tv.fake.requests.filter(r => r.path.startsWith("/watch/movie-1")).map(r => r.path),
            ["/watch/movie-1?file_id=42", "/watch/movie-1?file_id=43"]);
    } finally { await tv.page.context().close(); }
});

test("channel visit holds pause across programmes and Play joins the untouched programme live", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.remote(19);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await pauseButton(tv).getAttribute("aria-label"), "Play");
        await tv.jump(3000);
        await pauseButton(tv).focus();
        await tv.page.keyboard.press("Enter");
        assert.equal((await seekCalls(tv)).at(-1), "seekTo 15500");
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(19);
        await tv.jump(1000);
        const before = await seekCalls(tv);
        await tv.remote(415);
        assert.deepEqual(await seekCalls(tv), before);
        assert.equal(await transportState(tv), "PLAYING");
        assert.equal(starts(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("channel visit honours a seek in a programme that came up paused and clears pause on a switch", async () => {
    const tv = await watchScheduled(6000);
    try {
        tv.fake.script(station("ch-001"), airing("c", "42", 6000, "ch-001"));
        await tv.remote(10252);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        await tv.remote(412);
        assert.equal((await seekCalls(tv)).at(-1), "seekTo 2500");
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        assert.equal(await transportState(tv), "PAUSED");
        await tv.jump(1500);
        const before = await seekCalls(tv);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(await seekCalls(tv), before);
        await tv.remote(19);
        await tv.remote(427);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PLAYING");
    } finally { await tv.page.context().close(); }
});

test("channel visit still offers Pause at natural end and holds the next programme", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.jump(4000);
        await tv.remote(40);
        await tv.page.evaluate(() => {
            window.webapis.avplay.tick(7200000);
            window.webapis.avplay.listener!.onstreamcompleted();
        });
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        await stopped(tv, "/playback/", 1);
        assert.equal(await pauseButton(tv).isVisible(), true);
        assert.equal(await pauseButton(tv).getAttribute("aria-label"), "Pause");
        assert.equal(await tv.focused(), "shelf-info");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        await tv.page.keyboard.press("Enter");
        assert.equal(await pauseButton(tv).getAttribute("aria-label"), "Play");
        await tv.jump(2400);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
    } finally { await tv.page.context().close(); }
});

test("channel visit restores the chosen picture aspect on the next file", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.page.evaluate(() => {
            const { avplay } = window.webapis;
            Object.assign(avplay, { setDisplayMethod: (mode: string) => avplay.calls.push("display " + mode) });
        });
        await tv.remote(19);
        await playbackSetting(tv, "aspect");
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        const display = () => tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("display ")));
        assert.deepEqual(await display(), ["display PLAYER_DISPLAY_MODE_FULL_SCREEN"]);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        assert.deepEqual(await display(), ["display PLAYER_DISPLAY_MODE_FULL_SCREEN", "display PLAYER_DISPLAY_MODE_FULL_SCREEN"]);
    } finally { await tv.page.context().close(); }
});

test("channel visit keeps one sleep deadline through programme and channel changes and cancels it on exit", async () => {
    const tv = await watchScheduled(6000);
    try {
        tv.fake.script(station("ch-001"), airing("c", "42", 600000, "ch-001"));
        await fiveMinutes(tv);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        await playbackSetting(tv, "sleep");
        const countdown = tv.page.locator('[data-focus="video-sleep"]');
        assert.equal(await countdown.innerText(), "Sleep Timer\n4:54");
        await tv.remote(427);
        await tv.jump(600);
        await finishProgrammeStart(tv);
        await playbackSetting(tv, "sleep");
        assert.equal(await countdown.innerText(), "Sleep Timer\n4:53");
        await tv.jump(292000);
        assert.equal(await countdown.innerText(), "Sleep Timer\n0:01");
        assert.equal(await transportState(tv), "PLAYING");
        await tv.jump(1000);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await countdown.innerText(), "Sleep Timer\nOff");
        await tv.remote(10009);
        await fiveMinutes(tv);
        await tv.remote(413);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "left channel player");
        tv.fake.script(station("ch-001"), airing("return", "42", 6000, "ch-001"));
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await playbackSetting(tv, "sleep");
        assert.equal(await countdown.innerText(), "Sleep Timer\nOff");
    } finally { await tv.page.context().close(); }
});

test("channel visit carries an expired timer pause forward across two programmes", async () => {
    const tv = await watchScheduled(301000);
    try {
        tv.fake.script(tunePath, airing("c", "42"));
        await fiveMinutes(tv);
        await tv.jump(300000);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.jump(1400);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
    } finally { await tv.page.context().close(); }
});

for (const at of ["gap", "tune", "prepare"] as const) test(`channel visit honours sleep expiry during ${at}`, async () => {
    const tv = await watchScheduled();
    try {
        if (at === "gap") tv.fake.script(station("ch-001"), { ...gap, body: { ...gap.body, retry_after_seconds: 1 } });
        tv.fake.script(station("ch-001"), airing("c", "43", 600000, "ch-001"));
        const held = at === "tune" ? tv.fake.hold(station("ch-001")) : undefined;
        await fiveMinutes(tv);
        await tv.jump(299000);
        await tv.remote(427);
        await tv.jump(300);
        if (at === "gap") await message(tv, "Nothing playing right now");
        if (at === "tune") await tv.eventually(async () => tunes(tv).length === 2, "waiting for tune");
        if (at === "prepare") await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "preparing");
        await tv.jump(700);
        held?.release();
        if (at === "gap") await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(starts(tv).length, 2);
    } finally { await tv.page.context().close(); }
});

test("a sleep timer that runs out while the app is hidden holds the channel paused on return", async () => {
    const tv = await watchScheduled(undefined, true);
    try {
        tv.fake.scripted.set(tunePath, [airing("a", "42", 600000)]);
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
        await fiveMinutes(tv);
        await visibility(tv, true);
        await stopped(tv, "/playback/", 1);
        // A suspended TV stops the page's timers while the time goes on.
        await tv.page.clock.setSystemTime(await tv.page.evaluate(() => Date.now()) + 301000);
        await visibility(tv, false);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        await playbackSetting(tv, "sleep");
        assert.match(await tv.page.locator('[data-focus="video-sleep"]').innerText(), /Off/);
    } finally { await tv.page.context().close(); }
});

for (const mode of ["auto", "off"] as const) test(`a channel episode gets its own title and ${mode} subtitles on rollover`, async () => {
    const { tv, playback } = await open();
    try {
        const id = "episode:s1e12";
        const preferences = "/watch/episode%3As1e12?file_id=43";
        playback.items.set(id, ["43"]);
        const file = playback.files.get("43")!;
        playback.files.set("43", { ...file, inventory: [
            file.inventory[0]!, { ...file.inventory[1], language: "eng", label: "English" },
        ] });
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        const next = airing("b", "43", 60000);
        tv.fake.script(tunePath, airing("a", "42", 6000), { ...next, body: { ...next.body, media_item_id: id } });
        tv.fake.script(preferences, { status: 200, body: {
            content_id: id, type: "episode", series_title: "Harbor Lights", title: "Harbor Lights chapter 1.2", season_number: 1, episode_number: 2,
            versions: [{ file_id: "43", audio_tracks: playback.files.get("43")!.audio, subtitle_tracks: [
                { index: 1, language: "eng", title: "English", codec: "pgs", default: true },
            ] }], effective_subtitle_mode: mode, effective_subtitle_language: "en",
        } });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "grid");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.remote(19);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === preferences) && !tv.pendingReplies, "new programme preferences");
        const station = await frame(tv, ".player-footer .live-tv-logo");
        const footer = tv.page.locator(".player-footer");
        // LTV-05: TVPlayerChannelHeader shows 3 rows only (channel line, 44px bold title + mark, channel details), never duplicating series/episode.
        const titleInfo = await footer.evaluate(root => ({
            seriesHidden: (root.querySelector<HTMLElement>(".player-series")?.hidden ?? true),
            episodeHidden: (root.querySelector<HTMLElement>(".player-episode")?.hidden ?? true),
            episodeLineClass: root.querySelector(".player-title-row")?.classList.contains("player-episode-line") ?? false,
            title: root.querySelector(".player-title")?.textContent ?? "",
            titleWeight: getComputedStyle(root.querySelector(".player-title")!).fontWeight,
        }));
        await tv.page.locator('[data-focus="subtitles"]').focus();
        await tv.page.keyboard.press("Enter");
        const selected = await tv.page.locator('[data-focus="subtitle-primary"]').innerText();
        assert.match(selected, mode === "auto" ? /English/ : /Off/);
        assert.deepEqual(titleInfo, { seriesHidden: true, episodeHidden: true, episodeLineClass: false, title: "Harbor Lights chapter 1.2", titleWeight: "700" });
        near(station, [80, 60, 52, 52]);
        assert.equal(tv.fake.requests.filter(r => r.path === preferences).length, 1);
    } finally { await tv.page.context().close(); }
});

test("scheduled channel transport shows station, time, status and the library track menus without auto-next or speed", async () => {
    const tv = await watchScheduled();
    try {
        const footer = tv.page.locator(".player-footer");
        assert.equal(await footer.count(), 1);
        assert.match(await footer.innerText(), /1\s+Movies/);
        assert.match(await footer.innerText(), /Live/);
        assert.match(await footer.innerText(), /PG-13\nMovie/);
        assert.match(await footer.innerText(), /The Glass Horizon/);
        assert.match(await footer.innerText(), /New/);
        const info = await tv.page.locator(".shelf-info").textContent() ?? "";
        assert.match(info, /The Long Voyage/);
        assert.match(info, /[0-9]+:30.*[0-9]+:22/);
        assert.equal((await footer.locator(".live-tv-logo").boundingBox())?.width, 52);
        assert.equal(await tv.page.locator(".player-bar").getAttribute("aria-valuenow"), "90");
        await tv.eventually(async () => (await buttons(tv)).includes("audio") && await footer.evaluate(root => {
            const logo = root.querySelector(".live-tv-logo");
            if (logo === null) return false;
            const image = logo.querySelector<HTMLImageElement>("img");
            return image === null ? logo.classList.contains("browse-art-missing") : image.complete && image.naturalWidth > 0;
        }) && !tv.pendingReplies, "audio choices and settled footer logo");
        assert.deepEqual(await buttons(tv), ["pause", "channels", "subtitles", "audio", "playback"]);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/scheduled.png", animations: "disabled", omitBackground: true });
        const reads = tv.fake.requests.length;
        assert.equal(await tv.focused(), "pause");
        assert.equal(paths(tv).filter(path => path === "/tv/on-now?channel_id=ch-000&upcoming=5").length, 1);
        for (let i = 0; i < 3; i++) await tv.remote(39);
        assert.equal(await tv.focused(), "audio");
        assert.equal(tv.fake.requests.length, reads);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "file:42:audio:0");
        const captions = tv.page.locator(".player-caption-viewport");
        assert.equal(await captions.evaluate(node => getComputedStyle(node).marginRight), "730px");
        assert.equal(await captions.evaluate(node => getComputedStyle(node).getPropertyValue("--player-clearance")), "310px");
        await tv.remote(40);
        assert.equal(await tv.focused(), "file:42:audio:1");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "audio");
        await tv.remote(37);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "subtitle-primary");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "subtitles-off");
        await tv.remote(40);
        assert.equal(await tv.focused(), "file:42:subtitle:0");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "subtitle-primary");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "subtitles");
        await tv.remote(39);
        assert.equal(await tv.focused(), "audio");
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator('[data-focus="video-speed"],[data-focus="auto-next"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="video-sleep"]').count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000" && !tv.pendingReplies, "close restores station");
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("scheduled Audio and Subtitles change the selected tracks on the same playback session", async () => {
    const tv = await watchScheduled(undefined, true);
    try {
        const replans = () => tv.fake.requests.filter(r => r.path.endsWith("/replan"));
        async function finishChange(button: string): Promise<void> {
            await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "changed tracks");
            await tv.page.evaluate(() => {
                const { avplay } = window.webapis;
                avplay.finishPrepare();
                if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
            });
            await tv.eventually(async () => await tv.focused() === button && !tv.pendingReplies, "returned to " + button);
        }
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await finishChange("audio");
        assert.deepEqual(replans()[0]?.body?.selected_tracks, { audio: { id: "file:42:audio:1" } });
        await tv.remote(37);
        assert.equal(await tv.focused(), "subtitles");
        await tv.page.keyboard.press("Enter");
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "file:42:subtitle:1");
        await tv.page.keyboard.press("Enter");
        await finishChange("subtitles");
        assert.deepEqual(replans()[1]?.body?.selected_tracks, { audio: { id: "file:42:audio:1", index: 1 }, subtitle: { id: "file:42:subtitle:1" } });
        assert.equal(starts(tv).length, 1);
        assert.deepEqual(tunes(tv), [tunePath]);
        tv.fake.scripted.set(tunePath, [{ status: 200, body: { ...tuned, file_id: "42", media_item_id: "movie-1", start_position_seconds: 90, program: { ...now.program as object, is_new: true } } }]);
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
        await visibility(tv, true);
        await stopped(tv, "/playback/", 1);
        await visibility(tv, false);
        await finishProgrammeStart(tv);
        const { audio_track_id: audio, subtitle_track_id: subtitle } = starts(tv)[1]?.body ?? {};
        assert.deepEqual([audio, subtitle], ["file:42:audio:1", "file:42:subtitle:1"], "returning to the app keeps both tracks");
    } finally { await tv.page.context().close(); }
});

test("paused schedule falls behind after 20 seconds and Go to live seeks and resumes the current file", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(10252);
        await tv.jump(20000);
        assert.ok(!(await buttons(tv)).includes("go-live"));
        await tv.jump(1000);
        assert.ok((await buttons(tv)).includes("go-live"));
        // LTV-07: behind live replaces red Live with grey "<duration> behind live" without a dot.
        const behindBadge = tv.page.locator(".channel-live-badge");
        assert.equal(await behindBadge.isVisible(), true);
        assert.equal(await behindBadge.innerText(), "0:21 behind live");
        assert.deepEqual(await behindBadge.evaluate(node => ({
            behind: node.classList.contains("behind"),
            bg: getComputedStyle(node).backgroundColor,
            dot: getComputedStyle(node, "::before").display,
        })), { behind: true, bg: "rgba(74, 74, 74, 0.92)", dot: "none" });
        // LTV-06: Go to live sits at trailing end of transport row (same baseline as Pause, prominent bordered style unfocused, white fill focused).
        const goLiveLayout = await tv.page.evaluate(() => {
            const go = document.querySelector<HTMLElement>('[data-focus="go-live"]')!;
            const pause = document.querySelector<HTMLElement>('[data-focus="pause"]')!;
            const goBox = go.getBoundingClientRect();
            const pauseBox = pause.getBoundingClientRect();
            const style = getComputedStyle(go);
            return {
                sameRow: Math.abs(goBox.bottom - pauseBox.bottom) <= 1,
                bottom: Math.round(1080 - goBox.bottom),
                right: Math.round(1920 - goBox.right),
                bg: style.backgroundColor,
                borderColor: style.borderTopColor,
                borderWidth: parseFloat(style.borderTopWidth),
            };
        });
        assert.deepEqual(goLiveLayout, { sameRow: true, bottom: 138, right: 80, bg: "rgba(0, 0, 0, 0.8)", borderColor: "rgba(255, 255, 255, 0.6)", borderWidth: 1 });
        // Render the actual path and stroke at 10x. A correctly sized SVG can still contain a tiny glyph.
        const symbols = await tv.page.locator(".player-transport").evaluate(async row => {
            return Promise.all(["channels", "go-live"].map(async id => {
                const button = row.querySelector<HTMLElement>(`[data-focus="${id}"]`)!;
                const svg = button.querySelector("svg")!;
                const width = svg.clientWidth, height = svg.clientHeight;
                const canvas = document.createElement("canvas");
                canvas.width = width * 10;
                canvas.height = height * 10;
                const picture = new Image();
                const copy = svg.cloneNode(true) as SVGSVGElement;
                copy.setAttribute("width", String(canvas.width));
                copy.setAttribute("height", String(canvas.height));
                picture.src = "data:image/svg+xml," + encodeURIComponent(new XMLSerializer().serializeToString(copy));
                await picture.decode();
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(picture, 0, 0);
                const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                let left = canvas.width, top = canvas.height, right = 0, bottom = 0;
                for (let i = 0; i < pixels.length; i += 4) {
                    if (pixels[i + 3]! < 128) continue;
                    const x = (i / 4) % canvas.width, y = Math.floor(i / 4 / canvas.width);
                    left = Math.min(left, x);
                    right = Math.max(right, x);
                    top = Math.min(top, y);
                    bottom = Math.max(bottom, y);
                }
                return [width, height, (right - left + 1) / 10, (bottom - top + 1) / 10];
            }));
        });
        assert.deepEqual(symbols, [[32, 44, 24.4, 17.9], [32, 44, 26.4, 17.6]]);
        assert.deepEqual(await tv.page.locator('.player-transport [data-focus="channels"]').evaluate(button =>
            [getComputedStyle(button).paddingLeft, getComputedStyle(button.firstElementChild!).marginRight]), ["23px", "12px"]);
        await tv.page.locator('[data-focus="playback"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator(".player-menu").waitFor();
        assert.ok(!(await buttons(tv)).includes("go-live"), "a menu takes Go to live's place");
        assert.equal(await tv.page.locator(".player-clock").isVisible(), true, "a short menu leaves the clock up");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
        assert.ok((await buttons(tv)).includes("go-live"));
        await tv.page.locator('[data-focus="position"]').focus();
        await tv.down(39);
        await tv.jump(700);
        assert.equal(await tv.page.locator(".player-bar-preview").count(), 1);
        assert.ok(!(await buttons(tv)).includes("go-live"), "a scrub preview takes Go to live's place");
        await tv.up(39);
        await tv.remote(10009);
        assert.ok((await buttons(tv)).includes("go-live"));
        await tv.page.locator('[data-focus="go-live"]').focus();
        await tv.page.keyboard.press("Enter");
        const seek = await tv.page.evaluate(() => window.webapis.avplay.calls.filter(call => call.startsWith("seekTo")).at(-1));
        assert.match(seek ?? "", /111700/);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.state === "PLAYING"), "live again");
        assert.ok(!(await buttons(tv)).includes("go-live"));
        assert.equal(await tv.focused(), "pause");
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("the Channels list on the left keeps the picture, moves without reads, restores focus and tunes a selected station", async () => {
    const tv = await watchScheduled();
    try {
        tv.fake.script(station("ch-001"), gap);
        await tv.jump(6000);
        await holdForChannels(tv);
        const drawer = tv.page.locator(".channel-drawer");
        assert.equal(await drawer.isVisible(), true);
        assert.ok(Math.abs((await drawer.boundingBox())!.width - 780) <= 1);
        assert.equal(await tv.focused(), "station:ch-000");
        assert.match(await drawer.innerText(), /The Glass Horizon/);
        assert.equal(await drawer.locator(".channel-station-row:focus .channel-remaining").innerText(), "Watching");
        assert.equal(await drawer.locator(".channel-station-row:focus .channel-schedule-link").innerText(), "Schedule");
        assert.equal(await drawer.locator(".live-tv-progress").count() > 0, true);
        assert.ok(Math.abs((await tv.page.locator(".player-caption-viewport").boundingBox())!.width - 1920 * .59375) < 1);
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.displayRects.at(-1)), [780, 96, 1140, 641]);
        await tv.eventually(async () => !tv.pendingReplies && await drawer.evaluate(root => {
            const tiles = Array.from(root.querySelectorAll<HTMLElement>(".live-tv-logo"));
            return tiles.length > 0 && tiles.every(tile => {
                const image = tile.querySelector<HTMLImageElement>("img");
                return image === null ? tile.classList.contains("browse-art-missing") : image.complete && image.naturalWidth > 0;
            });
        }), "loaded drawer logos");
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/channels.png", animations: "disabled" });
        const reads = tv.fake.requests.length;
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        assert.equal(tv.fake.requests.length, reads);
        await tv.remote(10009);
        assert.equal(await drawer.isVisible(), false);
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.displayRects.at(-1)), [0, 0, 1920, 1080]);
        await tv.remote(38);
        await tv.page.locator('[data-focus="channels"]').focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:ch-000");
        assert.equal(await tv.page.locator(".player-caption-viewport").evaluate(node => getComputedStyle(node).getPropertyValue("--player-clearance")), "86px");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "chosen card");
    } finally { await tv.page.context().close(); }
});

test("the scheduled player cancels a held Select on station change", async () => {
    const tv = await watchScheduled();
    try {
        tv.fake.script(station("ch-001"), gap);
        await tv.page.locator('[data-focus="channels"]').focus();
        await tv.page.keyboard.down("Enter");
        await tv.remote(428);
        await tv.page.keyboard.up("Enter");
        await tv.jump(299);
        assert.deepEqual(tunes(tv), [tunePath]);
        await tv.remote(428);
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
    } finally { await tv.page.context().close(); }
});

test("the scheduled player changes station from a visible channel button", async () => {
    const tv = await watchScheduled();
    try {
        tv.fake.script(station("ch-001"), gap);
        assert.equal(await tv.focused(), "pause");
        await tv.remote(39);
        assert.equal(await tv.focused(), "channels");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
    } finally { await tv.page.context().close(); }
});

test("a scheduled change under Channels keeps the picture small, the captions with it and focus on the chosen station", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.jump(5500);
        await holdForChannels(tv);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.jump(400);
        await finishCoveredProgramme(tv);
        assert.equal(await tv.focused(), "station:ch-001");
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "43"]);
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.displayRects.at(-1)), [780, 96, 1140, 641]);
        assert.ok(Math.abs((await tv.page.locator(".player-caption-viewport").boundingBox())!.width - 1920 * .59375) < 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.displayRects.at(-1)), [0, 0, 1920, 1080]);
    } finally { await tv.page.context().close(); }
});

for (const captions of [false, true]) test(`the live controls show programme progress, pause and Channels with embedded captions ${captions}`, async () => {
    const { tv } = await open("UTC");
    try {
        const item = { ...first, channel: channel("ch-104", "live"),
            now: { ...now, program: { ...now.program as object, channel_id: "ch-104" } } };
        const body = { ...page, items: [item] };
        tv.fake.script(feed, { status: 200, body }, { status: 200, body });
        tv.fake.script("/tv/on-now?channel_id=ch-104&upcoming=5", { status: 200, body });
        tv.fake.script(list, lineup([item.channel]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        const delivery = String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length);
        tv.fake.script(delivery, { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready });
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live ready");
        await tv.page.evaluate(showText => {
            const av = window.webapis.avplay;
            av.audioTracks = av.audioTracks.slice(0, 1);
            if (showText) av.tracks = [{ type: "TEXT", index: 7, extra_info: "{}" }];
        }, captions);
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); window.webapis.avplay.tick(500); });
        await tv.eventually(async () => !tv.pendingReplies, "session and lineup read");
        assert.match(await tv.page.locator(".channel-player").innerText(), /The Glass Horizon/);
        assert.equal(await tv.page.locator(".player-footer").isVisible(), true);
        assert.equal(await tv.page.locator(".player-bar").isVisible(), false);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        assert.deepEqual(await buttons(tv), ["pause", "channels", ...(captions ? ["captions"] : []), "playback"]);
        assert.equal(await tv.page.locator(".player-bar").isVisible(), true);
        assert.equal(await tv.page.locator(".player-time-elapsed").innerText(), "5:30 PM");
        assert.equal(await tv.page.locator(".player-now").innerText(), "6:04 PM");
        assert.equal(await tv.page.locator(".player-ends").innerText(), "Ends 7:22 PM");
        assert.equal(await tv.page.locator(".player-time-remaining").innerText(), "1h 18m left");
        assert.equal(await tv.page.locator(".player-bar-fill").evaluate(el => Math.round(parseFloat((el as HTMLElement).style.width) * 100)), 3043);
        if (!captions && process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/live.png", animations: "disabled", omitBackground: true });
        if (captions) {
            await tv.remote(39);
            await tv.remote(39);
            assert.equal(await tv.focused(), "captions");
            await tv.page.keyboard.press("Enter");
            assert.equal(await tv.page.locator('[data-focus="captions"]').getAttribute("aria-pressed"), "true");
            await tv.page.keyboard.press("Enter");
            assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => /^(setSelectTrack|setSilentSubtitle)/.test(c))),
                ["setSelectTrack TEXT 7", "setSilentSubtitle false", "setSilentSubtitle true"]);
            await tv.remote(37);
            await tv.remote(37);
        }
        await tv.page.keyboard.press("Enter");
        // LTV-07: header badge stays Live while paused; transport button flips to Play, and .player-paused appears once controls hide.
        assert.equal(await tv.page.locator(".channel-live-badge").innerText(), "Live");
        assert.equal(await tv.page.locator('.channel-stream [data-focus="pause"]').innerText(), "Play");
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:ch-104");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channels");
        await tv.remote(10009);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        assert.equal(await tv.page.locator(".player-paused").innerText(), "Paused");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104" && !tv.pendingReplies, "closed live player");
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

test("scheduled visibility stops the tuner and watch, then restores the same paused airing at the viewer's position", async () => {
    const tv = await watchScheduled(6000, true);
    try {
        const watch = "/tv/on-now?channel_id=ch-000&upcoming=5";
        tv.fake.scripted.set(tunePath, [airing("a", "42", 60000)]);
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.script(watch, { status: 200, body: fixture("tv_on_now_channel") });
        await tv.remote(19);
        await tv.remote(412);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        assert.equal(await transportState(tv), "PAUSED");
        await visibility(tv, true);
        await stopped(tv, "/playback/", 1);
        await tv.eventually(async () => !tv.pendingReplies && await transportState(tv) === "NONE", "released file");
        await tv.jump(31000);
        await stopped(tv, "/playback/", 1);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(paths(tv).filter(p => p === watch).length, 1);
        assert.equal(starts(tv).length, 1);
        await visibility(tv, false);
        await finishProgrammeStart(tv);
        await tv.eventually(async () => paths(tv).filter(p => p === watch).length === 2, "schedule watched again");
        assert.deepEqual(tunes(tv), [tunePath, tunePath]);
        assert.equal(paths(tv).filter(p => p === list).length, 2);
        assert.deepEqual(starts(tv).map(r => r.body?.start_position), [12.5, 2.5]);
        assert.equal(await transportState(tv), "PAUSED");
        const before = await seekCalls(tv);
        await tv.remote(415);
        assert.deepEqual(await seekCalls(tv), before);
        assert.equal(await transportState(tv), "PLAYING");
    } finally { await tv.page.context().close(); }
});

async function finishStreamStart(tv: Tv) {
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
    await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); window.webapis.avplay.tick(500); });
    await tv.eventually(async () => !tv.pendingReplies && await tv.page.locator(livePicture).isVisible(), "live player");
}

async function watchStream({ events, listed, program, liveStallReports = false, group, channels = [channel("ch-104", "live")] }: { events?: FakeEventsServer; listed?: boolean; program?: object; liveStallReports?: boolean; group?: string; channels?: unknown[] } = {}) {
    const { tv } = await open(listed ? "Australia/Melbourne" : undefined);
    if (events) {
        events.advertiseTV(tv);
        await events.attach(tv);
    }
    const tune = station("ch-104");
    const watch = "/tv/on-now?channel_id=ch-104&upcoming=5";
    const current = { ...channel("ch-104", "live"), group };
    const stream = lineup(group ? [current, first.channel] : channels);
    const playlist = { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" };
    const stationNow = { channel: current, now: { program: { ...now.program as object, channel_id: "ch-104" } } };
    const schedule = listed ? { status: 200, body: { ...page, items: [stationNow] } } : livePage;
    tv.fake.script(feed, schedule, schedule);
    tv.fake.script(list, stream, stream);
    tv.fake.script(watch, problem(500, "unexpected", "private"), problem(500, "unexpected", "private"));
    tv.fake.script(tune, { ...liveTune, body: { ...liveTune.body, program } }, liveTune);
    tv.fake.script(liveStart, { status: 201, body: ready }, { status: 201, body: ready });
    tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), playlist, playlist);
    tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: ready });
    tv.fake.script(sessionPath, { status: 204 }, { status: 204 });
    await enter(tv, ["live"], true, liveStallReports);
    await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
    await tv.page.evaluate(() => {
        const av = window.webapis.avplay;
        av.tracks = [{ type: "TEXT", index: 7, extra_info: "{}" }];
        Object.assign(av, { setDisplayMethod: (value: string) => av.calls.push("display " + value) });
    });
    await finishStreamStart(tv);
    return { tv, tune, watch };
}

for (const enabled of [false, true]) test(`the selected channel uses the existing TV probe for stall reports: ${enabled}`, async () => {
    const events = new FakeEventsServer();
    const { tv } = await watchStream({ events, liveStallReports: enabled });
    try {
        await events.acceptTV(tv);
        await tv.page.evaluate(() => window.webapis.avplay.listener!.onbufferingstart());
        await tv.jump(750);
        await tv.page.evaluate(() => window.webapis.avplay.listener!.onbufferingcomplete());
        await tv.jump(2250);
        const beats = () => tv.fake.requests.filter(r => r.path === sessionPath + "/heartbeat");
        await tv.eventually(async () => beats().length > 0, "first heartbeat");
        assert.deepEqual(beats().map(r => r.body), [enabled ? { is_paused: false, stall_count: 1, stalled_ms: 750 } : { is_paused: false }]);
        assert.equal(paths(tv).filter(p => p === probe).length, 1);
        assert.equal(channelWrites(tv).length, 0);
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["live"], live_stall_reports: !enabled } });
        await events.send(tv, guideChange);
        await tv.jump(300);
        await tv.eventually(async () => paths(tv).filter(p => p === probe).length === 2 && !tv.pendingReplies, "capabilities changed");
        await tv.jump(3000);
        await tv.eventually(async () => beats().length === 2, "second heartbeat");
        assert.deepEqual(beats()[1]?.body, enabled ? { is_paused: false } : { is_paused: false, stall_count: 1, stalled_ms: 750 });
    } finally { await tv.page.context().close(); }
});

test("only a pushed end for this Profile and session stops live TV before the heartbeat", async () => {
    const events = new FakeEventsServer();
    const { tv } = await watchStream({ events });
    try {
        await pauseTvClock(tv);
        await events.acceptTV(tv);
        const end = { ...guideChange, event: "tv.session_ended" };
        const data = { session_id: "session-7", reason: "stopped_by_admin" };
        await events.send(tv, { ...end, profile_id: "other", data });
        await events.send(tv, { ...end, data: { ...data, profile_id: "other" } });
        await events.send(tv, { ...end, data: { ...data, session_id: "other" } });
        await events.send(tv, { ...end, data: { ...data, reason: 4 } });
        assert.equal(await transportState(tv), "PLAYING");
        await events.send(tv, { ...end, data });
        await events.send(tv, { ...end, data });
        await message(tv, "An administrator stopped this stream.");
        assert.equal(await transportState(tv), "NONE");
        await tv.jump(4000);
        assert.equal(paths(tv).filter(p => p.startsWith(sessionPath)).length, 0);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

test("a guide change replaces the live programme in the banner without reopening the stream", async () => {
    const events = new FakeEventsServer();
    const { tv, watch, tune } = await watchStream({ events, program: { ...now.program as object, channel_id: "ch-104" } });
    try {
        await events.acceptTV(tv);
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["live", "scheduled"] } });
        const programme = { ...now.program as object, id: "new", channel_id: "ch-104", title: "Evening News" };
        tv.fake.scripted.set(watch, [{ status: 200, body: { ...page, items: [
            { channel: channel("ch-104", "live"), now: { program: programme } },
        ] } }]);
        await events.send(tv, guideChange);
        await tv.jump(500);
        await tv.eventually(async () => paths(tv).filter(p => p === watch).length === 2 && !tv.pendingReplies, "station refreshed");
        await tv.jump(1000);
        assert.equal(await tv.page.locator(".channel-stream .player-title").innerText(), "Evening News");
        assert.deepEqual(tunes(tv), [tune]);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

test("live-only withdrawal releases the stream once and keeps the Live tab", async () => {
    const events = new FakeEventsServer();
    const { tv, watch } = await watchStream({ events });
    try {
        await events.acceptTV(tv);
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["scheduled"] } });
        await events.send(tv, guideChange);
        await tv.jump(500);
        await stopped(tv, sessionPath, 1);
        await tv.eventually(async () => await transportState(tv) === "NONE" && !tv.pendingReplies, "stream left");
        assert.equal(await tv.page.locator(tab).isVisible(), true);
        assert.equal(paths(tv).filter(p => p === watch).length, 1);
        await tv.jump(31000);
        await stopped(tv, sessionPath, 1);
        assert.equal(paths(tv).filter(p => p.endsWith("/heartbeat")).length, 0);
    } finally { await tv.page.context().close(); }
});

test("one guide burst refreshes the watched channel and position without restarting scheduled playback", async () => {
    const events = new FakeEventsServer();
    const tv = await watchScheduled(60000, false, events);
    try {
        await events.acceptTV(tv);
        const focus = await tv.focused();
        const before = paths(tv).length;
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["scheduled"] } });
        tv.fake.scripted.set(tunePath, [airing("a", "42", 60000)]);
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        for (const event of ["tv.guide_changed", "tv.collections_changed", "tv.guide_changed"]) {
            await events.send(tv, { ...guideChange, event });
        }
        await tv.jump(500);
        await tv.eventually(async () => tunes(tv).length === 2 && !tv.pendingReplies, "same programme confirmed");
        assert.deepEqual(paths(tv).slice(before), [probe, watchedStation, tunePath, collectionPath], "the open controls also ask for their channel rows");
        assert.equal(starts(tv).length, 1);
        assert.equal(await transportState(tv), "PLAYING");
        assert.equal(await tv.focused(), focus);
    } finally { await tv.page.context().close(); }
});

test("TV event removes the last channel during live playback and stops AVPlay and heartbeats once", async () => {
    const events = new FakeEventsServer();
    const { tv, tune, watch } = await watchStream({ events });
    try {
        const socket = await events.acceptTV(tv);
        const beats = () => paths(tv).filter(path => path.endsWith("/heartbeat")).length;
        await tv.jump(3100);
        await tv.eventually(async () => beats() === 1 && !tv.pendingReplies, "first heartbeat");
        tv.fake.script(probe, { status: 200, body: { ...available, allowed: false } });
        await events.send(tv, guideChange);
        await tv.jump(300);
        await tv.eventually(async () => await transportState(tv) === "NONE" && !tv.pendingReplies, "stream released");
        assert.equal(await tv.page.locator(".channel-player").count(), 0);
        assert.equal(await tv.page.locator(tab).count(), 0);
        assert.equal(await tv.focused(), "home");
        await tv.jump(31000);
        await stopped(tv, sessionPath, 1);
        assert.equal(beats(), 1);
        assert.deepEqual(tunes(tv), [tune]);
        assert.equal(paths(tv).filter(p => p === watch).length, 1);
        assert.equal(events.sockets.length, 1);
        assert.equal(socket.closed, false);
    } finally { await tv.page.context().close(); }
});

test("a revoked scheduled station exits to Home even when another channel keeps Live available", async () => {
    const events = new FakeEventsServer();
    const tv = await watchScheduled(60000, false, events);
    try {
        await events.acceptTV(tv);
        const watch = "/tv/on-now?channel_id=ch-000&upcoming=5";
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.script(watch, problem(404, "not_found", "TV channel not found."));
        await events.send(tv, { type: "snapshot", channel: "tv", data: { lineup_revision: "new" } });
        await tv.jump(300);
        await tv.eventually(async () => await transportState(tv) === "NONE" && !tv.pendingReplies, "scheduled file released");
        assert.equal(await tv.focused(), "home");
        assert.equal(await tv.page.locator(tab).isVisible(), true);
        await tv.jump(61000);
        await stopped(tv, "/playback/", 1);
        assert.equal(starts(tv).length, 1);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(paths(tv).filter(p => p === watch).length, 2);
    } finally { await tv.page.context().close(); }
});

for (const how of ["dropped", "expired"] as const) test(`a paused live station whose stream ${how} stays paused when the app returns`, async () => {
    const { tv } = await watchStream();
    try {
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["live"] } });
        const heartbeat = sessionPath + "/heartbeat";
        const pauseReply = how === "expired" ? tv.fake.hold(heartbeat) : undefined;
        await tv.remote(19);
        assert.equal(await transportState(tv), "PAUSED");
        if (!pauseReply) await tv.page.evaluate(() => window.webapis.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED"));
        else {
            await tv.eventually(async () => tv.fake.heldReplies === 1, "paused heartbeat");
            assert.equal(tv.fake.requests.find(r => r.path === heartbeat)?.body?.is_paused, true);
            const replies = await trackReplyBodies(tv, heartbeat, 200);
            pauseReply.release();
            await tv.eventually(async () => await replies() === 1, "player read the paused heartbeat");
            const ended = { status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "expired", timeshift_window_seconds: 2 } };
            tv.fake.scripted.set(heartbeat, [ended]);
            await tv.jump(31000);
            await tv.eventually(async () => paths(tv).filter(path => path === heartbeat).length > 1 && !tv.pendingReplies, "ended heartbeat");
            tv.fake.scripted.set(heartbeat, [{ status: 200, body: ready }]);
        }
        await visibility(tv, true);
        if (how === "dropped") await stopped(tv, sessionPath, 1);
        await visibility(tv, false);
        await finishStreamStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
    } finally { await tv.page.context().close(); }
});

test("a live channel whose stream ended in a short pause says that it restarted", async () => {
    const { tv } = await watchStream();
    try {
        const heartbeat = sessionPath + "/heartbeat";
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "upstream_lost" } }]);
        await tv.remote(19);
        await tv.eventually(async () => paths(tv).includes(heartbeat) && !tv.pendingReplies, "ended heartbeat");
        assert.equal(await transportState(tv), "PAUSED");
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: ready }]);
        await tv.remote(10252);
        await finishStreamStart(tv);
        assert.equal(await tv.page.locator(".channel-notice").innerText(), "The channel’s stream restarted, so it picks up at live.");
    } finally { await tv.page.context().close(); }
});

test("a live channel paused for too long stays paused, and Play goes back to live and says why", async () => {
    const { tv } = await watchStream();
    try {
        const heartbeat = sessionPath + "/heartbeat";
        const pauseReply = tv.fake.hold(heartbeat);
        await tv.remote(19);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "paused heartbeat");
        const replies = await trackReplyBodies(tv, heartbeat, 200);
        pauseReply.release();
        await tv.eventually(async () => await replies() === 1, "paused heartbeat response");
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: {
            ...ready, state: "ended", master_url: "", end_reason: "expired", timeshift_window_seconds: 2,
        } }]);
        await tv.jump(31000);
        await tv.eventually(async () => !tv.pendingReplies && paths(tv).filter(path => path === heartbeat).length > 1, "ended heartbeat");
        // The picture, the controls and the word Paused stay. Nothing opens for a viewer who paused.
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        assert.equal(await tv.focused(), "pause");
        assert.equal(await tv.page.locator('.channel-stream [data-focus="pause"]').getAttribute("aria-label"), "Play");
        // LTV-07: TVPlayerLiveBadge stays red "Live" on a paused live stream (never "Paused").
        assert.equal(await tv.page.locator(".channel-live-badge").innerText(), "Live");
        assert.equal(await tv.page.locator(".channel-live-badge").evaluate(node => node.classList.contains("paused")), false);
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/long-pause.png", animations: "disabled", omitBackground: true });
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: ready }]);
        await tv.remote(10252);
        await message(tv, "Reconnecting");
        const notice = tv.page.locator(".channel-notice");
        assert.equal(await notice.isVisible(), false);
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "restarted live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); window.webapis.avplay.tick(500); });
        await tv.eventually(async () => await transportState(tv) === "PLAYING", "restarted live playback");
        assert.equal(await notice.innerText(), "You were paused for longer than this channel keeps. Playing live again.");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/long-pause-back.png", animations: "disabled", omitBackground: true });
        await tv.jump(7999);
        assert.equal(await notice.isVisible(), true);
        await tv.jump(1);
        assert.equal(await notice.isVisible(), false);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed live player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("live visibility releases the stream, stops heartbeats and watch retries, then retunes the paused station", async () => {
    const { tv, tune, watch } = await watchStream();
    try {
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["live"] } });
        const heartbeat = sessionPath + "/heartbeat";
        tv.fake.script(heartbeat, { status: 200, body: ready });
        const heartbeatReads = await trackReplyBodies(tv, heartbeat, 200);
        await tv.remote(19);
        await tv.eventually(async () => await heartbeatReads() === 1, "paused heartbeat");
        assert.equal(await transportState(tv), "PAUSED");
        await visibility(tv, true);
        await tv.eventually(async () => !tv.pendingReplies && await transportState(tv) === "NONE", "released stream");
        await stopped(tv, sessionPath, 1);
        const beats = () => paths(tv).filter(p => p.endsWith("/heartbeat")).length;
        const paused = beats();
        await tv.jump(31000);
        assert.deepEqual(tunes(tv), [tune]);
        assert.equal(beats(), paused);
        assert.equal(paths(tv).filter(p => p === watch).length, 1);
        await visibility(tv, false);
        await finishStreamStart(tv);
        await tv.eventually(async () => await heartbeatReads() === 2, "restored heartbeat");
        assert.deepEqual(tunes(tv), [tune, tune]);
        for (const path of [list, liveStart, watch]) assert.equal(paths(tv).filter(p => p === path).length, 2);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(415);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.eventually(async () => await heartbeatReads() === 3 && !tv.pendingReplies, "resume heartbeat");
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(tv.fake.requests.filter(r => r.path === heartbeat).map(r => r.body?.is_paused), [true, true, false]);
        assert.equal(tv.fake.requests.filter(r => r.method === "GET" && r.path === sessionPath).length, 0);
    } finally { await tv.page.context().close(); }
});

test("invalid live programme times leave the timeline at live without a countdown", async () => {
    const program = { ...now.program as object, channel_id: "ch-104", start_at: "2026-01-02T20:00:00Z", end_at: "2026-01-02T19:00:00Z" };
    const { tv } = await watchStream({ program });
    try {
        await tv.remote(38);
        assert.match(await tv.page.locator(".player-title").innerText(), /Glass Horizon/);
        assert.equal(await tv.page.locator(".player-time-remaining").isVisible(), false);
        assert.equal(await tv.page.locator(".player-bar-fill").evaluate(node => (node as HTMLElement).style.width), "100%");
        assert.equal(await tv.page.locator(".player-puck").evaluate(node => (node as HTMLElement).style.left), "100%");
    } finally { await tv.page.context().close(); }
});

test("paused live audio remembers the choice and switches once on resume", async () => {
    const { tv } = await watchStream();
    try {
        const switches = () => tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack")));
        await tv.remote(19);
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio:1");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio");
        assert.equal(await transportState(tv), "PAUSED");
        assert.deepEqual(await switches(), []);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio:2");
        await tv.remote(10009);
        await tv.remote(415);
        await tv.jump(1000);
        assert.deepEqual(await switches(), ["setSelectTrack AUDIO 2"]);
    } finally { await tv.page.context().close(); }
});

test("audio chosen on a paused channel is not carried to the next channel", async () => {
    const { tv } = await watchStream({ channels: [channel("ch-104", "live"), channel("ch-105", "live")] });
    try {
        tv.fake.script(station("ch-105"), liveTune);
        tv.fake.script(liveStart.replace("ch-104", "ch-105"), { status: 201, body: { ...ready, channel_id: "ch-105" } });
        await tv.remote(19);
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "next channel");
        await finishStreamStart(tv);
        await tv.page.locator(livePicture).waitFor();
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.getState()), "PLAYING");
        assert.deepEqual(tunes(tv), ["ch-104", "ch-105"].map(station));
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), []);
    } finally { await tv.page.context().close(); }
});

test("audio chosen while a channel is paused before its first picture applies once it plays", async () => {
    const { tv } = await open();
    try {
        const switches = () => tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack")));
        tv.fake.script(feed, livePage);
        tv.fake.script(list, lineup([channel("ch-104", "live")]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", ...Array(3).fill({ status: 200, body: ready }));
        tv.fake.script(sessionPath, { status: 204 });
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        await tv.remote(19);
        await tv.eventually(async () => await transportState(tv) === "PAUSED", "paused before a picture");
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.deepEqual(await switches(), []);
        await tv.remote(10252);
        await tv.page.evaluate(() => window.webapis.avplay.tick(500));
        await tv.page.locator(livePicture).waitFor();
        assert.deepEqual(await switches(), ["setSelectTrack AUDIO 2"]);
    } finally { await tv.page.context().close(); }
});

for (const same of [true, false]) test(`audio chosen before a paused channel reconnects ${same ? "applies to the same track" : "is dropped when its track changed"}`, async () => {
    const { tv } = await watchStream();
    try {
        tv.fake.script(probe, { status: 200, body: { ...available, supported_modes: ["live"] } });
        tv.fake.scripted.set(sessionPath + "/heartbeat", Array(9).fill({ status: 200, body: ready }));
        await tv.remote(19);
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.page.evaluate(() => window.webapis.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED"));
        if (!same) await tv.page.evaluate(() => { window.webapis.avplay.audioTracks[1] = { index: 2, type: "AUDIO", extra_info: '{"track_lang":"spa"}' }; });
        await visibility(tv, true);
        await stopped(tv, sessionPath, 1);
        await visibility(tv, false);
        await finishStreamStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(415);
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), same ? ["setSelectTrack AUDIO 2"] : []);
    } finally { await tv.page.context().close(); }
});

test("audio chosen before a paused channel reconnects waits until the TV can list its tracks again", async () => {
    const { tv, tune } = await watchStream();
    try {
        // A second reconnect needs one more of every reply.
        tv.fake.script(tune, liveTune, liveTune);
        tv.fake.script(liveStart, ...Array(2).fill({ status: 201, body: ready }));
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), ...Array(2).fill({ status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" }));
        tv.fake.script(sessionPath, { status: 204 }, { status: 204 });
        tv.fake.script(probe, ...Array(2).fill({ status: 200, body: { ...available, supported_modes: ["live"] } }));
        tv.fake.scripted.set(sessionPath + "/heartbeat", Array(15).fill({ status: 200, body: ready }));
        await tv.remote(19);
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        const listed = await tv.page.evaluate(() => window.webapis.avplay.audioTracks);
        for (const [count, tracks] of [[1, []], [2, listed]] as const) {
            await tv.page.evaluate(() => window.webapis.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED"));
            await tv.page.evaluate(tracks => { window.webapis.avplay.audioTracks = [...tracks]; }, tracks);
            await visibility(tv, true);
            await stopped(tv, sessionPath, count);
            await visibility(tv, false);
            await finishStreamStart(tv);
            assert.equal(await transportState(tv), "PAUSED");
            await tv.remote(415);
            assert.equal(await transportState(tv), "PLAYING");
            if (count === 2) break;
            assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), [], "nothing to choose from yet");
            await tv.remote(19);
        }
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), ["setSelectTrack AUDIO 2"]);
    } finally { await tv.page.context().close(); }
});

test("live captions ignore interrupted AVPlay and keep the current selection", async () => {
    const { tv } = await watchStream();
    try {
        const button = tv.page.locator('[data-focus="captions"]');
        await tv.remote(38);
        await button.focus();
        const symbol = () => button.locator("svg").innerHTML();
        const off = await symbol();
        assert.equal(await button.innerText(), "Subtitles: Off");
        await tv.page.evaluate(() => { window.webapis.avplay.state = "IDLE"; });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.isVisible(), true);
        assert.equal(await button.getAttribute("aria-pressed"), "false");
        await tv.page.evaluate(() => { window.webapis.avplay.state = "PAUSED"; });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.getAttribute("aria-pressed"), "true");
        assert.equal(await button.innerText(), "Subtitles: On");
        assert.notEqual(await symbol(), off);
        await tv.page.evaluate(() => { window.webapis.avplay.state = "READY"; });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.getAttribute("aria-pressed"), "true");
        await tv.page.evaluate(() => { window.webapis.avplay.state = "PLAYING"; });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.getAttribute("aria-pressed"), "false");
        assert.equal(await button.innerText(), "Subtitles: Off");
        assert.equal(await symbol(), off);
    } finally { await tv.page.context().close(); }
});

test("a transient live caption failure keeps the available track open to retry", async () => {
    const { tv } = await watchStream();
    try {
        await tv.remote(38);
        const button = tv.page.locator('[data-focus="captions"]');
        await button.focus();
        await tv.page.evaluate(() => {
            const av = window.webapis.avplay;
            const select = av.setSelectTrack;
            av.setSelectTrack = () => {
                av.setSelectTrack = select;
                throw new DOMException("Interrupted", "InvalidStateError");
            };
        });
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "captions");
        assert.equal(await button.innerText(), "Subtitles: Off");
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.innerText(), "Subtitles: On");
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), ["setSelectTrack TEXT 7"]);
    } finally { await tv.page.context().close(); }
});

test("live captions survive a mute failure but a refused text track returns focus to Pause", async () => {
    const { tv } = await watchStream();
    try {
        const button = tv.page.locator('[data-focus="captions"]');
        await tv.remote(38);
        await button.focus();
        await tv.page.evaluate(() => {
            window.webapis.avplay.setSilentSubtitle = () => { throw new DOMException("Interrupted", "InvalidStateError"); };
        });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.isVisible(), true);
        assert.equal(await button.getAttribute("aria-pressed"), "false");
        await tv.page.evaluate(() => { window.webapis.avplay.tracks = []; });
        await tv.page.keyboard.press("Enter");
        assert.equal(await button.isVisible(), false);
        assert.equal(await tv.focused(), "pause");
    } finally { await tv.page.context().close(); }
});

test("Select on the timeline joins a programme that came up paused", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.remote(19);
        await tv.jump(6400);
        await finishProgrammeStart(tv);
        await tv.jump(2000);
        assert.equal(await tv.focused(), "pause");
        await tv.remote(38);
        assert.equal(await tv.focused(), "position");
        await tv.page.keyboard.press("Enter");
        assert.equal((await seekCalls(tv)).at(-1), "seekTo 14500");
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        assert.equal(await transportState(tv), "PLAYING");
    } finally { await tv.page.context().close(); }
});

for (const kind of ["scheduled", "live"]) test(`${kind} picture and controls distinguish taps, 500 ms holds and lost releases`, async () => {
    const scheduled = kind === "scheduled";
    const tv = scheduled ? await watchScheduled() : (await watchStream()).tv;
    try {
        const current = scheduled ? "ch-000" : "ch-104";
        const drawer = tv.page.locator(".channel-drawer");
        const hidden = () => tv.page.locator(".player-overlay-hidden, .channel-stream[hidden], .channel-stream .player-transport[hidden]").count();
        if (scheduled) await tv.remote(10009);
        else tv.fake.script(sessionPath + "/heartbeat", ...Array(6).fill({ status: 200, body: ready }));
        for (const key of [38, 40]) {
            await tv.down(key);
            await tv.jump(499);
            await tv.down(key, true);
            await tv.down(key);
            assert.equal(await drawer.count(), 0);
            assert.equal(await hidden(), 1);
            await tv.up(key);
            assert.equal(await tv.focused(), "pause");
            await tv.remote(38);
            assert.equal(await tv.focused(), scheduled ? "position" : "pause");
            await tv.remote(40);
            if (!scheduled) {
                assert.equal(await tv.focused(), "shelf-info");
                await tv.remote(10009);
            }
            assert.equal(await tv.focused(), "pause");
            await tv.remote(10009);
        }
        await tv.down(40);
        await tv.jump(200);
        await tv.down(40);
        await tv.jump(300);
        assert.equal(await tv.focused(), "station:" + current);
        await tv.down(40);
        await tv.down(40, true);
        assert.equal(await tv.focused(), "station:" + current);
        await tv.page.evaluate(() => { window.dispatchEvent(new Event("blur")); });
        await tv.remote(40);
        assert.equal(await tv.focused(), scheduled ? "station:ch-001" : "station:ch-104");
        await tv.remote(10009);
        assert.equal(await hidden(), 1);
        if (!scheduled) assert.equal(await tv.page.locator(livePicture).isVisible(), false);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "pause");
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(39);
        const opener = "channels";
        assert.equal(await tv.focused(), opener);
        await tv.jump(4800);
        await tv.down(38);
        await tv.jump(500);
        assert.equal(await tv.focused(), "station:" + current);
        await tv.up(38);
        await tv.jump(5100);
        await tv.remote(10009);
        assert.equal(await tv.focused(), opener);
        assert.equal(await hidden(), 0);
        await tv.remote(37);
        await tv.page.keyboard.press("Enter");
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(10009);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.jump(300);
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(tunes(tv), [station(current)]);
    } finally { await tv.page.context().close(); }
});

test("closing Channels over a paused picture lands on Play/Pause, and over shown controls keeps them for five more seconds", async () => {
    const tv = await watchScheduled();
    try {
        await tv.down(40);
        await tv.jump(500);
        await tv.up(40);
        await tv.jump(4200);
        await tv.remote(10009);
        await tv.jump(4900);
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 0);
        await tv.jump(200);
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1);
        await holdForChannels(tv);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        await tv.page.keyboard.press("Enter");
        assert.equal(await transportState(tv), "PLAYING");
    } finally { await tv.page.context().close(); }
});

test("closing Channels on a live channel keeps the remote when its opener has gone", async () => {
    const { tv } = await open();
    const reading = tv.fake.hold(list);
    try {
        const channels = [channel("ch-104", "live"), channel("ch-105", "live")];
        tv.fake.script(feed, { status: 200, body: { ...page, items: channels.map(channel => ({ channel })) } });
        tv.fake.script(list, lineup([channels[0]!]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath, { status: 204 });
        tv.fake.script(sessionPath + "/heartbeat", ...Array(3).fill({ status: 200, body: ready }));
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live channel");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); window.webapis.avplay.tick(500); });
        await tv.page.locator(livePicture).waitFor();
        await tv.remote(38);
        await tv.remote(39);
        assert.equal(await tv.focused(), "channels");
        await tv.down(40);
        await tv.jump(500);
        await tv.up(40);
        assert.equal(await tv.focused(), "station:ch-104");
        reading.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "lineup read");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "channels");
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PAUSED");
    } finally { reading.release(); await tv.page.context().close(); }
});

test("double Play/Pause skips a channel that was paused before its first picture", async () => {
    const { tv } = await open();
    try {
        const channels = [channel("ch-000"), channel("ch-104", "live"), channel("ch-105", "live")];
        tv.fake.script(feed, { status: 200, body: { ...page, items: channels.map(channel => ({ channel })) } });
        tv.fake.script(list, lineup(channels));
        const movie = airing("a", "42", 60000);
        tv.fake.script(tunePath, movie, movie);
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(station("ch-105"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        const second = { ...ready, channel_id: "ch-105" };
        tv.fake.script(liveStart.replace("ch-104", "ch-105"), { status: 201, body: second });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), ...Array(2).fill({ status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" }));
        tv.fake.script(sessionPath, { status: 204 }, { status: 204 });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: second });
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.finishPrepare(); window.webapis.avplay.tick(0); });
        await tv.remote(19);
        await tv.eventually(async () => await transportState(tv) === "PAUSED", "paused before a picture");
        await tv.remote(427);
        await tv.jump(300);
        await finishStreamStart(tv);
        await tv.jump(401);
        await tv.remote(10252);
        await tv.remote(10252);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-104"), station("ch-105"), tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a channel keeps its Play/Pause and arrows after the TV loses a release", async () => {
    const tv = await watchScheduled();
    try {
        await tv.down(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.jump(600);
        await tv.remote(39);
        await tv.jump(600);
        await tv.down(10252);
        assert.equal(await transportState(tv), "PLAYING", "another key in between does not extend the lost press");
        await tv.down(40);
        await tv.jump(500);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.jump(1001);
        await tv.down(40);
        assert.equal(await tv.focused(), "station:ch-001");
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a long hold stays one press on a channel, however long it lasts and whether or not the TV marks its repeats", async () => {
    const tv = await watchScheduled();
    const hold = async (key: number): Promise<void> => {
        for (let repeat = 0; repeat < 3; repeat++) {
            await tv.jump(600);
            await tv.down(key);
        }
        await tv.jump(1100);
        await tv.down(key, true);
    };
    try {
        await tv.down(10252, true);
        assert.equal(await transportState(tv), "PLAYING", "a key already held when the channel opened is not a press");
        await tv.up(10252);
        await tv.down(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await hold(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.up(10252);
        await tv.down(40);
        await tv.jump(500);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.down(40);
        await hold(40);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.up(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a channel arrow cancels Select even before the hold opens Channels", async () => {
    const tv = await watchScheduled();
    try {
        await tv.page.keyboard.down("Enter");
        await tv.down(38);
        await tv.page.keyboard.up("Enter");
        assert.equal(await transportState(tv), "PLAYING");
        await tv.jump(500);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.up(38);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a channel hold survives a programme change and cancelled holds never open Channels", async () => {
    const tv = await watchScheduled(6000);
    try {
        await tv.down(38);
        await tv.page.evaluate(() => { window.dispatchEvent(new Event("blur")); });
        await tv.jump(500);
        assert.equal(await tv.focused(), "pause");
        await tv.down(40);
        await tv.remote(39);
        await tv.up(40);
        await tv.jump(500);
        assert.equal(await tv.focused(), "channels");
        await tv.jump(5100);
        await tv.down(40);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "43"]);
        await tv.jump(200);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.down(40);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.up(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        await tv.down(38);
        await visibility(tv, true);
        await tv.jump(500);
        assert.equal(await tv.page.locator(".channel-drawer").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("tuning, failed and waiting cards ignore taps and offer Channels on a hold", async () => {
    const { tv } = await open();
    const pending = tv.fake.hold(tunePath);
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script("/playback/start", problem(404, "not_found", "private"));
        tv.fake.script(station("ch-001"), gap);
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "first station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "tune pending");
        for (const phase of ["tuning", "failed", "waiting"]) {
            if (phase === "failed") {
                pending.release();
                await message(tv, "This program can’t be played right now");
            } else if (phase === "waiting") {
                await tv.remote(427);
                await tv.jump(300);
                await message(tv, "Nothing playing right now");
            }
            // While it tunes the picture holds focus and there is nothing to move to.
            const origin = phase === "tuning" ? null : "next-channel";
            if (origin) assert.equal(await tv.focused(), "guide");
            await tv.remote(37);
            assert.equal(await tv.focused(), origin);
            await tv.remote(38);
            await tv.remote(40);
            await tv.down(38);
            await tv.jump(499);
            assert.equal(await tv.focused(), origin);
            await tv.jump(1);
            assert.equal(await tv.focused(), phase === "waiting" ? "station:ch-001" : "station:ch-000");
            await tv.up(38);
            await tv.remote(10009);
            assert.equal(await tv.focused(), origin);
            await tv.remote(39);
        }
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
        assert.equal(starts(tv).length, 1);
    } finally { pending.release(); await tv.page.context().close(); }
});

test("double Play/Pause uses the last other picture at 400 ms, ignores repeats and skips a refusal", async () => {
    const { tv } = await open();
    try {
        const channels = [channel("ch-000"), channel("ch-104", "live"), channel("refused", "live")];
        tv.fake.script(feed, { status: 200, body: { ...page, items: channels.map(channel => ({ channel })) } });
        tv.fake.script(list, lineup(channels));
        const movie = airing("a", "42", 60000);
        tv.fake.script(tunePath, movie, movie);
        const stream = station("ch-104");
        tv.fake.script(stream, liveTune, liveTune, liveTune);
        tv.fake.script(liveStart, ...Array(3).fill({ status: 201, body: ready }));
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), ...Array(3).fill({ status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" }));
        tv.fake.script(sessionPath, { status: 204 }, { status: 204 });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: ready });
        tv.fake.script(station("refused"), liveTune);
        tv.fake.script("/tv/channels/refused/session", problem(409, "tv_stream_limit_reached", "private"));
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.remote(427);
        await tv.jump(300);
        await finishStreamStart(tv);
        await tv.remote(38);
        await fiveMinutes(tv);
        assert.equal(await tv.page.locator(".player-sleep").innerText(), "5:00");
        const release = tv.fake.hold(sessionPath);
        const preflight = await trackReplyBodies(tv, "/playback/capabilities", 200);
        try {
            await tv.remote(427);
            await tv.remote(10252);
            await tv.remote(10252);
            assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
            await tv.jump(300);
            await tv.eventually(async () => tv.fake.heldReplies === 1 && await preflight() === 1, "previous session stop pending");
            assert.equal(paths(tv).includes("/tv/channels/refused/session"), false);
            assert.equal(await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares), 0);
        } finally { release.release(); }
        await finishStreamStart(tv);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        assert.equal(await tv.page.locator(".player-sleep").textContent(), "5:00");
        assert.equal(paths(tv).filter(path => path === liveStart).length, 2);
        assert.equal(paths(tv).filter(path => path === "/tv/channels/refused/session").length, 1);
        assert.match(await tv.page.locator(".channel-notice").innerText(), /Couldn’t switch to .*refused/);
        await tv.down(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.down(10252, true);
        await tv.down(10252);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(paths(tv).filter(path => path === sessionPath + "/heartbeat").length, 1);
        await tv.up(10252);
        await tv.jump(401);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.jump(400);
        await tv.remote(10252);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(38);
        assert.equal(await tv.page.locator(".player-sleep").innerText(), "4:59");
        assert.deepEqual(tunes(tv), [tunePath, stream, station("refused"), stream, tunePath]);

        await holdForChannels(tv);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.remote(10009);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await playbackSetting(tv, "aspect");
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.focused(), "video-aspect");
        await tv.remote(10009);
        await tv.remote(10252);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".player-bar-preview").count(), 1);
        await tv.remote(10252);
        assert.equal(await tv.page.locator(".player-bar-preview").count(), 0);
        assert.equal(await transportState(tv), "PLAYING");
        await tv.down(10252);
        await tv.down(10252);
        await tv.up(10252);
        assert.equal(await transportState(tv), "PAUSED");
        await tv.jump(400);
        await tv.remote(10252);
        await tv.jump(300);
        await finishStreamStart(tv);
        assert.equal(await transportState(tv), "PLAYING");
        assert.deepEqual(tunes(tv), [tunePath, stream, station("refused"), stream, tunePath, stream]);
    } finally { await tv.page.context().close(); }
});

test("live Playback keeps its timer by the clock, returns from each layer and never seeks", async () => {
    const { tv, tune } = await watchStream();
    try {
        tv.fake.script(sessionPath + "/heartbeat", ...Array(10).fill({ status: 200, body: ready }));
        await tv.remote(38);
        assert.deepEqual(await buttons(tv), ["pause", "channels", "captions", "audio", "playback"]);
        const row = tv.page.locator(".player-transport");
        const firstTwo = await row.locator("button:visible").evaluateAll(async buttons => {
            await document.fonts.ready;
            return buttons.slice(0, 2).map(node => {
                const { x, y, width, height } = node.getBoundingClientRect();
                return [x, y, width, height].map(Math.round);
            });
        });
        assert.deepEqual(firstTwo, [[80, 876, 161, 66], [255, 876, 199, 66]]);
        await tv.jump(4999);
        assert.equal(await tv.focused(), "pause");
        await tv.jump(1);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        await tv.remote(40);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        assert.equal(await tv.page.locator(".player-time-note").innerText(), "Rewind isn’t available");
        for (const id of ["channels", "captions", "audio"]) {
            await tv.remote(39);
            assert.equal(await tv.focused(), id);
        }
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio:1");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio");
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("setSelectTrack"))), ["setSelectTrack AUDIO 2"]);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "video-aspect");
        assert.deepEqual(await tv.page.locator(".player-menu-list .player-menu-heading").allTextContents(), ["PLAYBACK"]);
        assert.deepEqual(await tv.page.locator(".player-menu-list [data-focus]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus"))), ["video-aspect", "video-sleep"]);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/live-playback.png", animations: "disabled", omitBackground: true });
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(c => c.startsWith("display "))), ["display PLAYER_DISPLAY_MODE_FULL_SCREEN"]);
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.jump(5001);
        assert.equal(await tv.focused(), "subtitle-picker:0");
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/live-sleep.png", animations: "disabled", omitBackground: true });
        await tv.remote(10009);
        assert.equal(await tv.focused(), "video-sleep");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
        await fiveMinutes(tv);
        assert.equal(await tv.focused(), "playback");
        assert.equal(await tv.page.locator(".player-clock .player-sleep").innerText(), "5:00");
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/live-timer.png", animations: "disabled", omitBackground: true });
        await tv.jump(1000);
        assert.equal(await tv.page.locator(".player-sleep").innerText(), "4:59");
        await tv.remote(19);
        await tv.jump(5100);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.focused(), "playback");
        await tv.remote(10009);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        assert.equal(await tv.page.locator(".player-paused").innerText(), "Paused");
        assert.deepEqual(await seekCalls(tv), []);
        assert.deepEqual(tunes(tv), [tune]);
        await tv.remote(10009);
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("a refused switch that returns off air does not open controls on the next programme", async () => {
    const tv = await watchScheduled(60000);
    try {
        tv.fake.scripted.set(tunePath, [{ ...gap, body: { ...gap.body, retry_after_seconds: 1 } }, airing("b", "43", 60000)]);
        tv.fake.script(station("ch-001"), problem(409, "tv_stream_limit_reached", "private"));
        await tv.remote(427);
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        await tv.jump(1000);
        await finishProgrammeStart(tv);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001"), tunePath, tunePath]);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1);
    } finally { await tv.page.context().close(); }
});

for (const opened of [false, true]) test(`a live channel that refuses a change returns to the last one ${opened ? "with the controls the viewer opened meanwhile" : "with its name and the reason only"}`, async () => {
    const { tv } = await watchStream({ channels: [channel("ch-104", "live"), channel("refused", "live")] });
    const refused = tv.fake.hold("/tv/channels/refused/session");
    try {
        tv.fake.script(station("refused"), liveTune);
        tv.fake.script("/tv/channels/refused/session", problem(409, "tv_stream_limit_reached", "private"));
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "refused start pending");
        if (opened) await tv.remote(40);
        assert.equal(await tv.focused(), opened ? "channels" : null);
        refused.release();
        await finishStreamStart(tv);
        assert.match(await tv.page.locator(".channel-notice").innerText(), /Couldn’t switch to .*1 Channel refused.*\s+Try again when someone stops watching\./);
        assert.match(await tv.page.locator(".channel-stream .player-footer").innerText(), /Channel ch-104/);
        assert.equal(await tv.focused(), opened ? "channels" : null);
        assert.equal(await tv.page.locator(".player-transport:visible").count(), opened ? 1 : 0);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + `/refused-${opened}.png`, animations: "disabled", omitBackground: true });
        await tv.jump(5000);
        assert.equal(await tv.page.locator(livePicture).isVisible(), false);
    } finally { refused.release(); await tv.page.context().close(); }
});

test("a message that replaces another keeps its own eight seconds", async () => {
    const { tv } = await watchStream({ channels: [channel("ch-104", "live"), channel("refused", "live")] });
    try {
        const heartbeat = sessionPath + "/heartbeat";
        tv.fake.script(station("refused"), liveTune);
        tv.fake.script("/tv/channels/refused/session", problem(409, "tv_stream_limit_reached", "private"));
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        await tv.remote(427);
        await tv.jump(300);
        await finishStreamStart(tv);
        const notice = tv.page.locator(".channel-notice");
        assert.match(await notice.innerText(), /Couldn’t switch/);
        tv.fake.scripted.set(heartbeat, [{ status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "upstream_lost" } }]);
        await tv.remote(19);
        await tv.eventually(async () => paths(tv).includes(heartbeat) && !tv.pendingReplies, "ended heartbeat");
        tv.fake.scripted.set(heartbeat, Array(4).fill({ status: 200, body: ready }));
        await tv.jump(2000);
        await tv.remote(10252);
        await finishStreamStart(tv);
        await tv.jump(7999);
        assert.match(await notice.innerText(), /restarted/);
        await tv.jump(1);
        assert.equal(await notice.isVisible(), false);
    } finally { await tv.page.context().close(); }
});

test("a refused scheduled start returns to the previous channel without controls and with a single load", async () => {
    const tv = await watchScheduled(60000);
    try {
        tv.fake.scripted.set(tunePath, [airing("a", "42", 60000)]);
        tv.fake.script(station("ch-001"), airing("other", "43", 60000, "ch-001"));
        tv.fake.script("/playback/start", problem(409, "tv_stream_limit_reached", "private"));
        await tv.remote(427);
        await tv.jump(300);
        await finishProgrammeStart(tv);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001"), tunePath]);
        assert.deepEqual(starts(tv).map(request => request.body?.file_id), ["42", "43", "42"]);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1);
        assert.equal(await tv.page.locator("object.player-video").count(), 1);
        assert.match(await tv.page.locator(".channel-notice").innerText(), /Couldn’t switch to .*2 Comedy/);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/refusal.png", animations: "disabled", omitBackground: true });
    } finally { await tv.page.context().close(); }
});

test("a live grant arriving after Channel Up is released before a scheduled start", async () => {
    const { tv } = await open();
    const grant = tv.fake.hold(liveStart);
    const stop = tv.fake.hold(sessionPath);
    try {
        const channels = [channel("ch-104", "live"), channel("ch-000")];
        tv.fake.script(feed, { status: 200, body: { ...page, items: channels.map(channel => ({ channel })) } });
        tv.fake.script(list, lineup(channels));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(sessionPath, { status: 204 });
        tv.fake.script(tunePath, airing("a", "42"));
        await enter(tv, ["live", "scheduled"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "pending live grant");
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 2 && tv.pendingReplies === 1, "scheduled tune answered");
        assert.equal(starts(tv).length, 0);
        grant.release();
        await stopped(tv, sessionPath, 1);
        assert.equal(starts(tv).length, 0);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares), 0);
        stop.release();
        await finishProgrammeStart(tv);
        assert.deepEqual(tunes(tv), [station("ch-104"), tunePath]);
        assert.deepEqual(starts(tv).map(request => request.body?.file_id), ["42"]);
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
        await stopped(tv, sessionPath, 1);
    } finally { grant.release(); stop.release(); await tv.page.context().close(); }
});

test("a live sleep timer pauses at its deadline even after the controls hide", async () => {
    const { tv, tune } = await watchStream();
    try {
        tv.fake.script(sessionPath + "/heartbeat", ...Array(110).fill({ status: 200, body: ready }));
        await tv.remote(38);
        await fiveMinutes(tv);
        await tv.jump(299999);
        assert.equal(await transportState(tv), "PLAYING");
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        await tv.jump(1);
        assert.equal(await transportState(tv), "PAUSED");
        assert.equal(await tv.focused(), "pause");
        assert.equal(await tv.page.locator(".player-sleep").isVisible(), false);
        assert.deepEqual(tunes(tv), [tune]);
        assert.equal(paths(tv).filter(path => path === liveStart).length, 1);
    } finally { await tv.page.context().close(); }
});

for (const mode of ["scheduled", "live"]) test(`Info below the ${mode} controls shows the programme and returns to Pause`, async () => {
    const tv = mode === "scheduled" ? await watchScheduled() : (await watchStream({ listed: true })).tv;
    try {
        if (mode === "live") {
            tv.fake.script("/tv/programs/prog-1", { status: 200, body: {
                ...now.program as object, channel_id: "ch-104", description: "Tonight at the observatory.",
            } });
            await tv.remote(40);
        }
        assert.equal(await tv.focused(), "pause");
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        const summary = mode === "live" ? /Tonight at the observatory/ : /orbital weather array/;
        await tv.eventually(async () => summary.test(await tv.page.locator(".shelf-info").innerText()), "programme overview");
        const facts = await tv.page.locator(".shelf-info .shelf-fact").allInnerTexts();
        if (mode === "live") assert.deepEqual(facts, ["Audio\nTrack 1", "Subtitles\nOff"]);
        else {
            assert.deepEqual(facts.slice(0, 4), ["Video\n1080p", "Audio\nEnglish · EAC3 5.1", "Subtitles\nOff", "Playback\nDirect play"]);
            assert.match(facts[4]!, /^Next\nThe Long Voyage, \d+:\d\d\s[AP]M$/);
        }
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "shelf-details");
        assert.match(await tv.page.locator(".shelf-details").innerText(), summary);
        assert.equal(await tv.page.locator(".player-overlay:visible, .player-shelf:visible").count(), 0);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        assert.equal(tunes(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("double Play/Pause on the Info row returns to the last channel, but not over its details", async () => {
    const { tv } = await watchStream({ channels: [channel("ch-104", "live"), channel("ch-105", "live")] });
    try {
        tv.fake.script(station("ch-105"), liveTune);
        const moved = { ...ready, channel_id: "ch-105" };
        tv.fake.script(liveStart.replace("ch-104", "ch-105"), { status: 201, body: moved });
        tv.fake.scripted.set(sessionPath + "/heartbeat", Array.from({ length: 6 }, () => ({ status: 200, body: moved })));
        await tv.remote(427);
        await tv.jump(300);
        await finishStreamStart(tv);
        await tv.remote(38);
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "shelf-details");
        for (let i = 0; i < 2; i++) await tv.remote(10252);
        await tv.jump(300);
        assert.deepEqual(tunes(tv), ["ch-104", "ch-105"].map(station));
        await tv.remote(10009);
        assert.equal(await tv.focused(), "shelf-info");
        for (let i = 0; i < 2; i++) await tv.remote(10252);
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 3, "last channel");
        assert.deepEqual(tunes(tv), ["ch-104", "ch-105", "ch-104"].map(station));
    } finally { await tv.page.context().close(); }
});

test("a late live Info description cannot reopen a closed player", async () => {
    const { tv } = await watchStream({ listed: true });
    const path = "/tv/programs/prog-1";
    const wait = tv.fake.hold(path);
    try {
        tv.fake.script(path, { status: 200, body: { ...now.program as object, channel_id: "ch-104", description: "Old programme" } });
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "pending description");
        await tv.remote(413);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "player closed");
        wait.release();
        await tv.eventually(async () => !tv.pendingReplies, "late response");
        assert.equal(await tv.page.getByText("Old programme").count(), 0);
        assert.equal(paths(tv).filter(p => p === path).length, 1);
    } finally { wait.release(); await tv.page.context().close(); }
});

/** One live channel with what is on and what comes next, opened up to its stream start. */
async function openLive(starts: Parameters<Tv["fake"]["script"]>[1][]) {
    const { tv } = await open("UTC");
    const slot = (title: string, from: number, to: number) => ({ program: { ...now.program as object, channel_id: "ch-104", title, kind: "sports",
        is_live: true, start_at: scheduleAt(from), end_at: scheduleAt(to) } });
    const items = [{ channel: channel("ch-104", "live"), now: slot("Cup Final", -900000, 900000), next: slot("Later news", 900000, 1800000) }, rows[1]];
    const body = { status: 200, body: { ...page, items } };
    tv.fake.script(feed, body, body);
    tv.fake.script("/tv/on-now?channel_id=ch-104&upcoming=5", body, body);
    tv.fake.script(list, lineup(items.map(item => item!.channel)));
    tv.fake.script(station("ch-104"), liveTune, liveTune);
    tv.fake.script(liveStart, ...starts);
    tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
    tv.fake.script(sessionPath + "/heartbeat", ...Array(4).fill({ status: 200, body: ready }));
    tv.fake.script(sessionPath, { status: 204 });
    await enter(tv, ["scheduled", "live"]);
    await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
    await tv.page.keyboard.press("Enter");
    return tv;
}

test("a live channel opens its controls while it tunes and keeps them for the picture", async () => {
    const tv = await openLive([{ status: 201, body: ready }]);
    try {
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
        assert.match(await tv.page.locator(".channel-stream .player-footer").innerText(), /Channel ch-104[\s\S]*Cup Final/);
        assert.equal(await tv.page.locator(".channel-live-badge:visible, .player-transport:visible, .player-bar:visible").count(), 0);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/tuning-live.png", animations: "disabled" });
        await tv.remote(37);
        assert.equal(await tv.page.locator(".player-time-note").innerText(), "Rewind isn’t available");
        await tv.remote(40);
        assert.equal(await tv.focused(), "channels");
        const pause = tv.page.locator('.channel-stream [data-focus="pause"]');
        assert.equal(await pause.evaluate(node => getComputedStyle(node).opacity), "0.5");
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/tuning-live-controls.png", animations: "disabled" });
        await tv.remote(37);
        assert.equal(await tv.focused(), "pause");
        await tv.page.keyboard.press("Enter");
        assert.equal(await pause.getAttribute("aria-label"), "Pause");
        await tv.remote(39);
        await tv.jump(8000);
        assert.equal(await tv.focused(), "channels", "nothing hides before the picture");
        assert.equal(await tv.page.locator(".channel-card .channel-message").innerText(), "Tuning…");
        await finishStreamStart(tv);
        assert.equal(await tv.focused(), "channels");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
        assert.equal(await tv.page.locator(".channel-live-badge").isVisible(), true);
        assert.equal(await pause.evaluate(node => getComputedStyle(node).opacity), "1");
        await tv.jump(4999);
        assert.equal(await tv.page.locator(livePicture).isVisible(), true);
        await tv.jump(1);
        assert.equal(await tv.page.locator(livePicture).isVisible(), false);
        assert.equal(await tv.page.locator(".channel-player:focus").count(), 1);
    } finally { await tv.page.context().close(); }
});

test("a live reconnect keeps the open controls and the chosen picture size", async () => {
    const { tv } = await watchStream();
    try {
        await tv.page.evaluate(() => {
            const { avplay } = window.webapis;
            Object.assign(avplay, { setDisplayMethod: (mode: string) => avplay.calls.push("display " + mode) });
        });
        const sizes = () => tv.page.evaluate(() => window.webapis.avplay.calls.filter(call => call.startsWith("display ")));
        await tv.remote(38);
        await playbackSetting(tv, "aspect");
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "playback");
        const stretch = ["display PLAYER_DISPLAY_MODE_FULL_SCREEN"];
        assert.deepEqual(await sizes(), stretch);
        tv.fake.scripted.set(sessionPath + "/heartbeat", [{ status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "upstream_lost" } }]);
        await tv.jump(3100);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "replacement live prepare");
        assert.equal(await tv.page.locator(".channel-card").isVisible(), true);
        assert.equal(await tv.focused(), "playback");
        await finishStreamStart(tv);
        assert.equal(await tv.focused(), "playback");
        assert.deepEqual(await sizes(), [...stretch, ...stretch]);
    } finally { await tv.page.context().close(); }
});

for (const open of [true, false]) test(`a reconnect to one audio track moves from ${open ? "the Audio menu" : "the Audio button"} to Playback`, async () => {
    const { tv } = await watchStream();
    try {
        await tv.remote(38);
        await tv.page.locator('[data-focus="audio"]').focus();
        if (open) await tv.page.keyboard.press("Enter");
        tv.fake.scripted.set(sessionPath + "/heartbeat", [{ status: 200, body: { ...ready, state: "ended", master_url: "", end_reason: "upstream_lost" } }]);
        await tv.jump(3100);
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "replacement live prepare");
        await tv.page.evaluate(() => { window.webapis.avplay.audioTracks.length = 1; });
        await finishStreamStart(tv);
        assert.equal(await tv.focused(), "playback");
        assert.equal(await tv.page.locator(".player-menu:visible").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("Back leaves a live channel that has no picture even with its controls open", async () => {
    const tv = await openLive([{ status: 201, body: ready }]);
    try {
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "channels");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed player");
        await stopped(tv, sessionPath, 1);
    } finally { await tv.page.context().close(); }
});

test("a live channel that stopped shows what was on over one row of buttons", async () => {
    const tv = await openLive([problem(409, "tv_stream_limit_reached", "private")]);
    try {
        await message(tv, "No stream is free");
        await tv.eventually(async () => !tv.pendingReplies && await tv.page.locator(".channel-banner-title").count() === 1, "station schedule");
        const lines = (await tv.page.locator(".channel-banner").innerText()).replace(/[\u2066-\u2069]/g, "");
        assert.match(lines, /Channel ch-104[\s\S]*Cup Final[\s\S]*Sports[\s\S]*Live broadcast[\s\S]*Next: Later news/);
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /Up next/);
        assert.equal(await tv.focused(), "retry");
        const box = (name: string) => frame(tv, `.channel-strip [data-focus="${name}"]`);
        near(await frame(tv, ".channel-banner .channel-progress"), [162, 919, 1644, 3]);
        near(await box("close"), [1714, 936, 104, 74]);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/stopped.png", animations: "disabled" });
        const previous = await box("previous-channel");
        assert.deepEqual([previous[1], previous[2], previous[3]], [940, 94, 66]);
        await tv.remote(38);
        await tv.down(40);
        await tv.jump(600);
        await tv.up(40);
        assert.equal(await tv.focused(), "retry");
        assert.equal(await tv.page.locator(".channel-drawer").count(), 0);
        for (const next of ["previous-channel", "next-channel", "guide", "channels", "close"]) {
            await tv.remote(39);
            assert.equal(await tv.focused(), next);
        }
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator(".channel-player").count() === 0, "closed player");
    } finally { await tv.page.context().close(); }
});

for (const live of [true, false]) test(`the Channels count ${live ? "waits until the list has been reached from end to end" : "shows at once on a Server without live channels"}`, async () => {
    const tv = await fortyStations(70, live ? ["scheduled", "live"] : ["scheduled"]);
    try {
        tv.fake.script(station("1"), airing("a", "42", 60000, "1"));
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.eventually(async () => !tv.pendingReplies, "lineup");
        await holdForChannels(tv);
        const count = tv.page.locator(".channel-count");
        if (!live) return assert.equal(await count.innerText(), "70");
        assert.equal(await count.innerText(), "");
        for (let i = 0; i < 33; i++) await tv.remote(40);
        assert.equal(await count.innerText(), "");
        await tv.remote(40);
        assert.equal(await count.innerText(), "70");
    } finally { await tv.page.context().close(); }
});

test("Pause and Play/Pause on a stopped live channel leave the next try playing", async () => {
    const tv = await openLive([problem(409, "tv_stream_limit_reached", "private"), { status: 201, body: ready }]);
    try {
        await message(tv, "No stream is free");
        await tv.remote(19);
        await tv.remote(10252);
        await tv.remote(19);
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await finishStreamStart(tv);
        assert.equal(await transportState(tv), "PLAYING");
    } finally { await tv.page.context().close(); }
});

test("the Channels count opened in the middle appears once the first station is reached", async () => {
    const tv = await fortyStations(50, ["scheduled", "live"]);
    try {
        tv.fake.script(station("33"), airing("a", "42", 60000, "33"));
        for (let i = 0; i < 8; i++) await tv.remote(40);
        assert.equal(await tv.focused(), "channel:33");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.eventually(async () => !tv.pendingReplies, "lineup");
        await holdForChannels(tv);
        assert.equal(await tv.focused(), "station:33");
        const count = tv.page.locator(".channel-count");
        assert.equal(await count.innerText(), "");
        // The first page holds rows 13 to 52. Row 24 is the first within twelve of its start.
        for (let i = 0; i < 8; i++) await tv.remote(38);
        assert.equal(await count.innerText(), "");
        await tv.remote(38);
        assert.equal(await count.innerText(), "50");
    } finally { await tv.page.context().close(); }
});

test("Try again starts one fresh tune, then a final refusal leaves Guide and Channels", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, livePage);
        tv.fake.script(list, lineup([channel("ch-104", "live")]));
        tv.fake.script(station("ch-104"), liveTune, liveTune);
        tv.fake.script(liveStart, problem(409, "tv_stream_limit_reached", "private"), problem(403, "permission_denied", "private"));
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
        await tv.page.keyboard.press("Enter");
        await message(tv, "No stream is free");
        assert.equal(await tv.focused(), "retry");
        assert.equal(await tv.page.locator(".channel-action:focus").innerText(), "Try again");
        await tv.page.keyboard.press("Enter");
        await message(tv, "You don’t have permission");
        assert.equal(await tv.focused(), "channels");
        assert.deepEqual(await tv.page.locator(".channel-action:visible").evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.focus)),
            ["guide", "channels", "close"]);
        await tv.remote(37);
        assert.equal(await tv.focused(), "guide");
        await tv.jump(60000);
        assert.deepEqual(tunes(tv), [station("ch-104"), station("ch-104")]);
        const attempts = tv.fake.requests.filter(r => r.path === liveStart).map(r => r.body?.attempt_id);
        assert.equal(attempts.length, 2);
        assert.notEqual(attempts[0], attempts[1]);
        assert.doesNotMatch(await tv.page.locator(".channel-card").innerText(), /private/);
    } finally { await tv.page.context().close(); }
});

for (const [after, move] of [[600000, false], [600000, true], [601000, true]] as const) test(`a wait of ${after} ms uses the Profile day and sets focus only on entry (move: ${move})`, async () => {
    const { tv } = await open("Australia/Melbourne");
    const row = (delay: number, title: string) => {
        const time = Date.parse("2026-01-02T23:55:00Z");
        return { status: 200, body: { ...page, timezone: "UTC", server_time: new Date(time).toISOString(), items: [{
            channel: channel("ch-000"), next: { program: { ...now.program as object, title,
                start_at: new Date(time + delay).toISOString(), end_at: new Date(time + delay + 3600000).toISOString() } },
        }] } };
    };
    const held = tv.fake.hold(watchedStation);
    try {
        tv.fake.script("/settings/values/effective?keys=tv.timezone", { status: 200, body: {
            revision: 30, items: [{ key: "tv.timezone", value: "UTC", source: "profile", definition_revision: 26 }],
        } });
        tv.fake.script(feed, row(after, "Midnight news"));
        tv.fake.script(list, lineup([channel("ch-000"), channel("ch-001")]));
        tv.fake.script(watchedStation, row(after === 600000 ? 900000 : 300000, "Revised programme"));
        tv.fake.script(tunePath, gap);
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "off air");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        const text = (await tv.page.locator(".channel-card").innerText()).replace(/[\u2066-\u2069]/g, "");
        assert.match(text, /Up next.*Sat.*Jan 3.*12:05 AM UTC.*Midnight news/);
        assert.equal(await tv.focused(), after > 600000 ? "guide" : "channels");
        if (move) await tv.remote(after > 600000 ? 39 : 37);
        const moved = !move || after > 600000 ? "channels" : "guide";
        assert.equal(await tv.focused(), moved);
        held.release();
        await message(tv, "Revised programme");
        assert.equal(await tv.focused(), moved);
        assert.equal(paths(tv).filter(p => p === watchedStation).length, 1);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { held.release(); await tv.page.context().close(); }
});

for (const [resolution, terminal, only4K] of [
    ["2160p", "no_alternate_version", true], ["1080p", "no_alternate_version", false],
    ["2160p", "another_reason", false], [undefined, "no_alternate_version", false],
] as const) test(`the scheduled refusal ${terminal} with 2160p and ${resolution} explains 4K only when certain`, async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script("/watch/movie-1?file_id=42", { status: 200, body: { content_id: "movie-1", type: "movie", title: "Film",
            versions: [{ file_id: "42", resolution: "2160p", duration_seconds: 60 }, { file_id: "43", resolution, duration_seconds: 60 }] } });
        playback.next.push({ terminal });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "station");
        await tv.page.keyboard.press("Enter");
        await message(tv, "This program can’t be played right now");
        await tv.eventually(async () => paths(tv).includes(watchedStation) && !tv.pendingReplies, "watched schedule");
        const text = await tv.page.locator(".channel-card").innerText();
        assert.equal(text.includes("4K transcoding is turned off"), only4K);
        assert.match(text, /The Long Voyage/);
        assert.doesNotMatch(text, /Cannot play|another_reason|no_alternate_version/);
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("a scheduled start rejoins live five seconds after the last 503 without another tune", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(tunePath, airing("a", "42", 60000));
        const busy = problem(503, "unavailable", "private");
        tv.fake.script("/playback/start", busy, busy, busy);
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        const replies = await trackReplyBodies(tv, "/playback/start", 503);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await replies() === 1, "start refused");
        await tv.jump(1000);
        await tv.eventually(async () => await replies() === 2, "first resend refused");
        await tv.jump(2000);
        await message(tv, "Can’t reach the channel");
        await tv.jump(4999);
        assert.equal(starts(tv).length, 3);
        await tv.jump(1);
        await finishProgrammeStart(tv);
        assert.deepEqual(starts(tv).map(r => [r.body?.file_id, r.body?.start_position]),
            [["42", 12.5], ["42", 12.5], ["42", 12.5], ["42", 20.5]]);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a paused early stop rejoins live once after release, then backs off and cancels on Back", async () => {
    const tv = await watchScheduled(60000);
    try {
        const end = () => tv.page.evaluate(() => {
            window.webapis.avplay.tick(25000);
            window.webapis.avplay.listener!.onstreamcompleted();
        });
        await tv.remote(10252);
        await end();
        await stopped(tv, "/playback/", 1);
        assert.equal(await transportState(tv), "NONE");
        await tv.jump(4999);
        assert.equal(starts(tv).length, 1);
        await tv.jump(1);
        await finishProgrammeStart(tv);
        assert.equal(await transportState(tv), "PAUSED");
        await end();
        await stopped(tv, "/playback/", 2);
        await tv.jump(14999);
        assert.equal(starts(tv).length, 2);
        await tv.jump(1);
        await finishProgrammeStart(tv);
        assert.deepEqual(starts(tv).map(r => r.body?.start_position), [12.5, 17.5, 32.5]);
        assert.deepEqual(tunes(tv), [tunePath]);
        await end();
        await tv.remote(10009);
        await tv.jump(60000);
        assert.equal(starts(tv).length, 3);
        await stopped(tv, "/playback/", 3);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a server reconnection takes a pending rejoin once, even with an online event", async () => {
    const events = new FakeEventsServer();
    const tv = await watchScheduled(60000, false, events);
    try {
        await events.acceptTV(tv);
        await events.close(tv, 1011);
        await tv.page.evaluate(() => window.webapis.avplay.listener!.onstreamcompleted());
        await stopped(tv, "/playback/", 1);
        await tv.jump(1000);
        await events.acceptTV(tv, 1);
        await tv.eventually(async () => starts(tv).length === 2, "server returned");
        await tv.page.evaluate(() => window.dispatchEvent(new Event("online")));
        await finishProgrammeStart(tv);
        await tv.jump(4000);
        assert.deepEqual(starts(tv).map(r => r.body?.start_position), [12.5, 13.5]);
        assert.deepEqual(tunes(tv), [tunePath]);
        await tv.remote(10009);
        await stopped(tv, "/playback/", 2);
    } finally { await tv.page.context().close(); }
});

test("a long natural gap replaces soon with the next programme and releases once on Guide", async () => {
    const tv = await watchScheduled(10000);
    try {
        await tv.jump(4999);
        await tv.page.evaluate(() => {
            window.webapis.avplay.tick(7200000);
            window.webapis.avplay.listener!.onstreamcompleted();
        });
        await message(tv, "Nothing playing right now");
        const text = await tv.page.locator(".channel-card").innerText();
        assert.match(text, /Up next.*The Long Voyage/);
        assert.doesNotMatch(text, /starts soon/);
        assert.equal(await tv.focused(), "guide");
        await tv.page.keyboard.press("Enter");
        await stopped(tv, "/playback/", 1);
        await tv.jump(10000);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 1);
        assert.equal(await tv.page.locator(".channel-player").count(), 0);
        await stopped(tv, "/playback/", 1);
    } finally { await tv.page.context().close(); }
});

test("an online signal retries one waiting tune, then Guide and Back leave no timer", async () => {
    const { tv } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(tunePath, gap, gap);
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "schedule");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        await tv.jump(1000);
        await tv.page.evaluate(() => {
            window.dispatchEvent(new Event("online"));
            window.dispatchEvent(new Event("online"));
        });
        await tv.eventually(async () => tunes(tv).length === 2 && !tv.pendingReplies, "immediate retry");
        await tv.jump(299000);
        assert.deepEqual(tunes(tv), [tunePath, tunePath]);
        await tv.remote(10009);
        await tv.page.evaluate(() => window.dispatchEvent(new Event("online")));
        await tv.jump(2000);
        assert.deepEqual(tunes(tv), [tunePath, tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a rejoin that answers at the slot end releases its grant without loading the old file", async () => {
    const tv = await watchScheduled(6000);
    const late = tv.fake.hold("/playback/start");
    try {
        await tv.page.evaluate(() => {
            window.webapis.avplay.tick(3600000);
            window.webapis.avplay.listener!.onstreamcompleted();
        });
        await stopped(tv, "/playback/", 1);
        await tv.jump(5000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "rejoin in flight");
        await tv.jump(1000);
        late.release();
        await tv.eventually(async () => !tv.pendingReplies, "late rejoin answered");
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares), 0);
        await stopped(tv, "/playback/", 2);
        await tv.jump(399);
        assert.deepEqual(tunes(tv), [tunePath]);
        await tv.jump(1);
        await finishProgrammeStart(tv);
        assert.deepEqual(starts(tv).map(r => r.body?.file_id), ["42", "42", "43"]);
        assert.deepEqual(tunes(tv), [tunePath, tunePath]);
        await tv.remote(10009);
        await stopped(tv, "/playback/", 3);
    } finally { late.release(); await tv.page.context().close(); }
});

test("a live source that never answered keeps its identity without an Up next line and yields its pending retry to online", async () => {
    const { tv } = await open();
    try {
        const start = Date.parse(String(page.server_time)) + 601000;
        const next = { program: { ...now.program as object, channel_id: "ch-104", title: "Later news",
            start_at: new Date(start).toISOString(), end_at: new Date(start + 3600000).toISOString() } };
        const listing = { status: 200, body: { ...page, items: [{ channel: channel("ch-104", "live"), next }] } };
        const watched = "/tv/on-now?channel_id=ch-104&upcoming=5";
        tv.fake.script(feed, listing);
        tv.fake.script(watched, listing);
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, problem(503, "dependency_unavailable", "private"), problem(409, "tv_stream_limit_reached", "private"));
        await enter(tv, ["live"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live station");
        await tv.page.keyboard.press("Enter");
        await message(tv, "The channel is not answering");
        await tv.eventually(async () => paths(tv).includes(watched) && !tv.pendingReplies, "watched schedule");
        assert.match(await tv.page.locator(".channel-card").innerText(), /Trying again by itself/);
        assert.doesNotMatch(await tv.page.locator(".channel-player").innerText(), /Later news/);
        assert.match(await tv.page.locator(".channel-stream .player-footer").innerText(), /Channel ch-104/);
        assert.equal(await tv.page.locator(".channel-card [role=progressbar]").isVisible(), true);
        assert.equal(await tv.page.locator(".channel-action").count(), 0);
        await tv.jump(4999);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 1);
        await tv.page.evaluate(() => window.dispatchEvent(new Event("online")));
        await message(tv, "No stream is free");
        assert.equal(await tv.focused(), "retry");
        assert.equal(await tv.page.locator(".channel-card [role=progressbar]").isVisible(), false);
        await tv.jump(1);
        assert.equal(paths(tv).filter(p => p === liveStart).length, 2);
        assert.deepEqual(tunes(tv), [station("ch-104")]);
    } finally { await tv.page.context().close(); }
});

test("a missing file in the scheduled title shows the failure card without opening a session", async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page });
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script(tunePath, airing("a", "42", 60000));
        const detail = "/watch/movie-1?file_id=42";
        tv.fake.script(detail, { status: 200, body: { content_id: "movie-1", type: "movie", title: "Film",
            versions: [{ file_id: "43", resolution: "2160p", duration_seconds: 60 }] } });
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "station");
        await tv.page.keyboard.press("Enter");
        await message(tv, "This program can’t be played right now");
        await tv.eventually(async () => paths(tv).includes(watchedStation) && !tv.pendingReplies, "watched schedule");
        assert.match(await tv.page.locator(".channel-card").innerText(), /The Long Voyage/);
        assert.equal(await tv.focused(), "guide");
        assert.equal(tv.fake.requests.filter(r => r.path === detail).length, 1);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.equal(starts(tv).length, 0);
        assert.equal(playback.sessions.size, 0);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares), 0);
    } finally { await tv.page.context().close(); }
});

const browserPage = "/tv/on-now?limit=40";
const stationSchedule = (id: string) => "/tv/on-now?channel_id=" + id + "&upcoming=5";
const browserReply = (items: unknown[], extra: object = {}) => ({ status: 200, body: { ...page, items, ...extra } });

async function chooseChannelMenu(tv: Tv, key: string) {
    await tv.remote(37);
    await tv.page.locator('[data-focus="browser:' + key + '"]').waitFor();
    for (let i = 0; i < 8 && await tv.focused() !== "browser:" + key; i++) await tv.remote(38);
    for (let i = 0; i < 8 && await tv.focused() !== "browser:" + key; i++) await tv.remote(40);
    assert.equal(await tv.focused(), "browser:" + key);
    await tv.page.keyboard.press("Enter");
}

test("clearing an empty type restores the playing station and the centred Channels list", async () => {
    const tv = await fortyStations();
    try {
        for (const code of [40, 40, 40, 39, 39, 39]) await tv.remote(code);
        tv.fake.script(station("16"), airing("a", "42", 60000, "16"));
        const shopping = browserPage + "&program_kind=shopping";
        tv.fake.script(shopping, browserReply([], { search_revision: "type" }));
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await holdForChannels(tv);
        assert.deepEqual(await frame(tv, ".channel-rail"), [0, 0, 112, 1080]);
        assert.deepEqual(await frame(tv, ".channel-station-row:focus .live-tv-logo"), [146, 562, 62, 62]);
        assert.deepEqual(await frame(tv, ".channel-station-row:focus .channel-progress"), [226, 627, 480, 5]);
        assert.equal(await tv.page.locator(".channel-count").innerText(), "40");
        await chooseChannelMenu(tv, "type");
        assert.deepEqual(await frame(tv, ".channel-menu :focus"), [132, 108, 628, 80]);
        assert.equal(await tv.page.locator(".channel-menu :focus svg").count(), 1);
        for (let i = 0; i < 8; i++) await tv.remote(40);
        assert.deepEqual(await frame(tv, ".channel-menu :focus"), [132, 788, 628, 80]);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "browser:clear", "no shopping programmes");
        assert.deepEqual(await frame(tv, ".channel-result"), [357, 246, 178, 73]);
        assert.equal(await tv.page.locator(".channel-type").innerText(), "Shopping");
        assert.equal(await tv.page.locator(".channel-count").innerText(), "0");
        assert.equal(await tv.page.locator(".channel-rail [aria-current]").count(), 2);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:16");
        assert.deepEqual(await frame(tv, ".channel-station-row:focus"), [132, 536, 628, 116]);
        await chooseChannelMenu(tv, "search");
        assert.equal(await tv.focused(), "browser:search-input");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "browser:search-input", "Select keeps the field for the TV's keyboard");
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:16", "Down reaches the playing channel, which the empty search shows");
        tv.fake.script(browserPage + "&q=new", browserReply([]));
        await chooseChannelMenu(tv, "search");
        const input = tv.page.locator(".channel-drawer input");
        await input.fill("new");
        await tv.jump(250);
        await tv.eventually(async () => !tv.pendingReplies, "no match");
        await input.fill("");
        await tv.jump(250);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:16", "clearing the search keeps it too");
        assert.deepEqual(paths(tv).filter(p => p.startsWith(browserPage)), [shopping, browserPage + "&q=new"]);
        const around = browserPage + "&around=16&program_kind=shopping", typed = browserPage + "&program_kind=shopping&q=new";
        for (const path of [shopping, around, typed]) tv.fake.script(path, browserReply([]));
        await chooseChannelMenu(tv, "type");
        for (let i = 0; i < 8; i++) await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => !tv.pendingReplies, "no shopping programmes");
        await input.fill("new");
        await tv.jump(250);
        await tv.eventually(async () => paths(tv).includes(typed), "the search keeps the type");
        const before = paths(tv).filter(p => p === around).length;
        await input.fill("");
        await tv.jump(250);
        await tv.eventually(async () => paths(tv).filter(p => p === around).length === before + 1, "a cleared search with a type asks around the playing channel");
    } finally { await tv.page.context().close(); }
});

test("Channels menu filters independently, clears an empty type and keeps search across a tune", async () => {
    const tv = await watchScheduled();
    const stale = tv.fake.hold(browserPage + "&q=old", true);
    try {
        tv.fake.script("/tv/groups", browserReply([{ name: "Sport", channel_count: 3 }, { name: "Empty", channel_count: 0 }]));
        tv.fake.script("/tv/collections?include_hidden=true", browserReply([
            { id: "good", name: "Local", channel_count: 2, hidden: false },
            { id: "hidden", name: "Secret", channel_count: 1, hidden: true },
        ]));
        tv.fake.script(browserPage + "&q=old", browserReply([first]));
        const matches = browserPage + "&q=new%20show";
        const later = { ...rows[1] as object, channel: { ...rows[1]!.channel as object, matched: { by: "upcoming", program_start_at: scheduleAt(3600000), program_title: "New show tonight" } } };
        tv.fake.script(matches, browserReply([later]), browserReply([rows[1]]));
        tv.fake.script(browserPage + "&around=ch-001&q=new%20show", browserReply([rows[1]]));
        tv.fake.script("/tv/on-now?limit=1&program_kind=movie", browserReply([first], { search_revision: "kind" }));
        const kind = browserPage + "&program_kind=movie&q=new%20show";
        tv.fake.script(kind, browserReply([], { search_revision: "empty" }));
        tv.fake.script(station("ch-001"), gap);
        tv.fake.script(stationSchedule("ch-001"), browserReply([rows[1]]));
        await holdForChannels(tv);
        await tv.remote(37);
        await tv.eventually(async () => await tv.focused() === "browser:all" && !tv.pendingReplies, "choices loaded");
        const menu = tv.page.locator(".channel-menu");
        assert.deepEqual(await menu.locator("button").allInnerTexts(), ["Search", "Recent", "Favorites", "All channels", "Program type", "Local", "Sport"]);
        assert.deepEqual(await menu.locator("h2").allInnerTexts(), ["Collections", "Groups"]);
        assert.deepEqual(await frame(tv, ".channel-menu"), [0, 0, 400, 1080]);
        assert.deepEqual(await frame(tv, ".channel-menu :focus"), [16, 260, 368, 66]);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/channels-menu.png", animations: "disabled" });
        await tv.remote(39);
        tv.fake.script(browserPage + "&group=Sport", browserReply([first]));
        tv.fake.script(browserPage + "&collection_id=good", browserReply([first]));
        await chooseChannelMenu(tv, "group:Sport");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "group opened directly");
        assert.equal(await tv.page.locator(".channel-scope-name").innerText(), "Sport");
        assert.equal(await tv.page.locator(".channel-count").innerText(), "3");
        await chooseChannelMenu(tv, "collection:good");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "collection opened directly");
        assert.equal(await tv.page.locator(".channel-scope-name").innerText(), "Local");
        assert.deepEqual(paths(tv).filter(path => path.includes("&group=") || path.includes("&collection_id=")),
            [browserPage + "&group=Sport", browserPage + "&collection_id=good"]);
        await chooseChannelMenu(tv, "search");
        const input = tv.page.locator(".channel-drawer input");
        assert.deepEqual(await frame(tv, ".channel-drawer input:focus"), [132, 26, 628, 67]);
        await input.fill("old");
        await tv.jump(250);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "first search");
        await input.fill("new   show");
        await tv.jump(250);
        await tv.eventually(async () => paths(tv).includes(matches) && await tv.page.locator(".channel-station-row").count() === 1, "new search");
        stale.release();
        await tv.eventually(async () => !tv.pendingReplies, "stale result discarded");
        const match = tv.page.locator('[data-focus="station:ch-001"]');
        assert.match(await match.locator(".channel-station-title").innerText(), / · New show tonight$/);
        assert.equal(await match.locator(".channel-progress").isVisible(), false);
        await tv.jump(400);
        assert.equal(await input.evaluate(node => node === document.activeElement), true);
        assert.match(await tv.page.locator(".channel-preview-name").innerText(), /Movies/);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await chooseChannelMenu(tv, "type");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "browser:clear", "empty movie list");
        assert.equal(await tv.page.locator(":focus").innerText(), "All types");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "station:ch-001", "type removed");
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        await holdForChannels(tv);
        await tv.eventually(async () => await tv.focused() === "station:ch-001", "search restored");
        assert.equal(await input.inputValue(), "new show");
        assert.equal(paths(tv).filter(path => path === matches).length, 2);
        assert.equal(paths(tv).filter(path => path === kind).length, 1);
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001" && !tv.pendingReplies, "Live tab");
        assert.equal(await tv.page.locator(".live-tv-card").count(), 3);
        assert.equal(paths(tv).filter(path => path === feed).length, 2);
    } finally { stale.release(); await tv.page.context().close(); }
});

test("Channels previews the resting station, ignores a late schedule and lists at most five later programmes", async () => {
    const tv = await watchScheduled();
    const late = tv.fake.hold(stationSchedule("ch-001"), true);
    try {
        const slot = (channel_id: string, i: number) => ({ program: {
            ...now.program as object, id: channel_id + "-" + i, channel_id, title: channel_id + " show " + i,
            start_at: scheduleAt(i * 60000 - 30000), end_at: scheduleAt(i * 60000 + 30000),
        } });
        for (const id of ["ch-001", "ch-002"]) tv.fake.script(stationSchedule(id), browserReply([{
            channel: channel(id), now: slot(id, 0), next: slot(id, 1), upcoming: Array.from({ length: 7 }, (_, i) => slot(id, i + 1)),
        }]));
        await holdForChannels(tv);
        await tv.remote(40);
        await tv.jump(399);
        assert.equal(paths(tv).includes(stationSchedule("ch-001")), false);
        await tv.jump(1);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "resting preview");
        await tv.remote(40);
        await tv.jump(400);
        const preview = tv.page.locator(".channel-preview");
        await tv.eventually(async () => (await preview.innerText()).includes("ch-002 show 0"), "new station preview");
        await tv.remote(39);
        late.release();
        await tv.eventually(async () => !tv.pendingReplies, "stale schedule discarded");
        assert.equal(await tv.focused(), "schedule:now");
        assert.deepEqual(await frame(tv, ".channel-schedule button:focus"), [132, 104, 628, 92]);
        assert.deepEqual(await frame(tv, ".channel-schedule .live-tv-logo"), [180, 38, 52, 52]);
        assert.equal(await tv.page.locator(".channel-schedule button:focus span").last().innerText(), "1m left");
        assert.deepEqual(await preview.locator(".channel-preview-next bdi").allInnerTexts(), ["ch-002 show 1", "ch-002 show 2"]);
        assert.deepEqual(await tv.page.locator(".channel-schedule button bdi").allInnerTexts(),
            Array.from({ length: 6 }, (_, i) => "ch-002 show " + i));
        await tv.remote(40);
        assert.match(await preview.innerText(), /ch-002 show 1/);
        assert.deepEqual(await frame(tv, ".channel-schedule button:focus"), [132, 201, 628, 92]);
        assert.equal(await tv.page.locator(".channel-schedule button:focus span").last().innerText(), "1m");
        assert.equal(await preview.locator(".channel-preview-next").count(), 0);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/channels-schedule.png", animations: "disabled" });
        await tv.page.keyboard.press("Enter");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "station:ch-002");
        await tv.remote(38);
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".channel-drawer").count(), 0);
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.deepEqual(paths(tv).filter(p => p.includes("upcoming=")), [watchedStation, stationSchedule("ch-001"), stationSchedule("ch-002")]);
    } finally { late.release(); await tv.page.context().close(); }
});

test("Channels centres 320 stations, keeps focus and position across both edges and retries exactly the failed pages", async () => {
    const { tv } = await open();
    const start = browserPage + "&around=160";
    const earlier = browserPage + "&cursor=before";
    const later = browserPage + "&cursor=after";
    const opening = tv.fake.hold(start);
    const before = tv.fake.hold(earlier);
    try {
        const items = Array.from({ length: 320 }, (_, i) => card(String(i)));
        const part = (offset: number) => browserReply(items.slice(offset, offset + 40), {
            position: { offset, total: 320, previous_cursor: offset === 140 ? "before" : "older" },
            page: { has_more: true, next_cursor: offset === 140 ? "after" : "newer" },
        });
        tv.fake.script(feed, browserReply([items[160]]));
        tv.fake.script(list, { status: 200, body: { ...fixture("tv_channels_list"), items: items.slice(0, 100).map(item => item.channel),
            position: { offset: 0, total: 320 }, page: { has_more: true, next_cursor: "no-scan" } } });
        tv.fake.script(station("160"), airing("a", "42", 60000, "160"));
        tv.fake.script(stationSchedule("160"), browserReply([items[160]]));
        tv.fake.script(start, problem(404, "unexpected", "private"), part(140));
        tv.fake.script(earlier, part(100));
        tv.fake.script(later, problem(404, "unexpected", "private"), part(180));
        await enter(tv, ["scheduled", "live"]);
        await tv.eventually(async () => await tv.focused() === "channel:160", "launch station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await holdForChannels(tv);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "centred read");
        const focused = async (id: string) => await tv.focused() === id && await tv.page.locator(":focus").isVisible();
        assert.equal(await focused("browser:loading"), true);
        opening.release();
        await tv.eventually(() => focused("browser:retry"), "retry first page");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => focused("station:160"), "centre");
        for (let i = 0; i < 15; i++) await tv.remote(38);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "earlier page");
        const row = await tv.page.locator(".channel-station-row:focus").elementHandle();
        const top = (await row!.boundingBox())!.y;
        before.release();
        await tv.eventually(async () => !tv.pendingReplies, "earlier page joined");
        assert.equal(await row!.evaluate(node => document.activeElement === node), true);
        assert.equal((await row!.boundingBox())!.y, top);
        for (let i = 0; i < 6; i++) await tv.remote(38);
        assert.equal(await focused("station:139"), true);
        for (let i = 0; i < 40; i++) await tv.remote(40);
        await tv.eventually(async () => paths(tv).includes(later) && !tv.pendingReplies, "later page failed");
        assert.equal(await focused("station:179"), true);
        await tv.remote(40);
        assert.equal(await focused("browser:retry"), true);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => paths(tv).filter(p => p === later).length === 2 && !tv.pendingReplies
            && await tv.page.locator('[data-focus="station:180"]').count() === 1, "later page joined");
        assert.equal(await focused("station:179"), true);
        await tv.remote(40);
        assert.equal(await focused("station:180"), true);
        assert.ok(await tv.page.locator(".channel-station-row").count() <= 19);
        assert.deepEqual(paths(tv).filter(p => p.startsWith(browserPage)), [start, start, earlier, later, later]);
        assert.equal(paths(tv).some(p => p.includes("no-scan")), false);
    } finally { opening.release(); before.release(); await tv.page.context().close(); }
});

for (const mode of ["scheduled", "live"]) test(`Channels on ${mode} teaches button users until the third hold or Hide tips`, async () => {
    const tv = mode === "live" ? (await watchStream()).tv : await watchScheduled();
    const current = mode === "live" ? "ch-104" : "ch-000";
    try {
        if (mode === "live") await tv.remote(38);
        await tv.remote(39);
        assert.equal(await tv.focused(), "channels");
        const tip = tv.page.locator(".channel-tip");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tip.isVisible(), true);
        assert.match(await tip.innerText(), /Hold Up or Down/);
        assert.equal(await tv.focused(), "station:" + current);
        if (mode === "live") {
            await chooseChannelMenu(tv, "hide");
            assert.equal(await tv.focused(), "station:" + current);
            assert.equal(await tip.isVisible(), false);
            await tv.remote(10009);
            await tv.page.keyboard.press("Enter");
            assert.equal(await tip.isVisible(), false);
        } else {
            for (let use = 1; use <= 3; use++) {
                await tv.remote(10009);
                assert.equal(await tv.focused(), "channels");
                await holdForChannels(tv);
                assert.equal(await tip.isVisible(), false);
                await tv.remote(10009);
                assert.equal(await tv.focused(), "channels");
                await tv.page.keyboard.press("Enter");
                assert.equal(await tip.isVisible(), use < 3);
            }
        }
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".channel-drawer").count(), 0);
        assert.deepEqual(tunes(tv), [station(current)]);
    } finally { await tv.page.context().close(); }
});

test("a failed favorite read can be retried and an empty answer returns to All channels", async () => {
    const tv = await watchScheduled();
    const favorites = browserPage + "&favorites_only=true";
    try {
        tv.fake.script(favorites, problem(404, "unexpected", "private"), browserReply([]));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "favorites");
        await tv.eventually(async () => await tv.focused() === "browser:retry", "retry refused filter");
        const retry = await frame(tv, ".channel-result");
        assert.deepEqual([retry[1], retry[3]], [217, 74]);
        assert.ok(retry[2]! < 222);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "browser:clear", "empty favorites");
        assert.deepEqual(await frame(tv, ".channel-result"), [335, 217, 222, 74]);
        assert.equal(await tv.page.locator(".channel-explanation").innerText(), "No results");
        assert.equal(await tv.page.locator(":focus").innerText(), "All channels");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "station:ch-000");
        assert.equal(paths(tv).filter(p => p === favorites).length, 2);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a deleted collection returns the rail and the list to All channels", async () => {
    const tv = await watchScheduled();
    try {
        tv.fake.script("/tv/collections?include_hidden=true", browserReply([{ id: "gone", name: "Gone", channel_count: 2, hidden: false }]));
        tv.fake.script(browserPage + "&collection_id=gone", problem(404, "not_found", "private"));
        tv.fake.script(browserPage, browserReply(rows.slice(0, 2)));
        await holdForChannels(tv);
        await tv.eventually(async () => await tv.page.locator(".channel-rail hr").count() === 1 && !tv.pendingReplies, "collections");
        const all = await tv.page.locator(".channel-rail").innerHTML();
        await chooseChannelMenu(tv, "collection:gone");
        await tv.eventually(async () => !!(await tv.focused())?.startsWith("station:") && !tv.pendingReplies, "all channels");
        assert.equal(await tv.page.locator(".channel-scope-name").innerText(), "All channels");
        assert.equal(await tv.page.locator(".channel-rail").innerHTML(), all);
    } finally { await tv.page.context().close(); }
});

test("a refused channel browser read releases the picture and exits playback", async () => {
    const tv = await watchScheduled();
    try {
        tv.fake.script(browserPage + "&favorites_only=true", problem(403, "permission_denied", "private"));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "favorites");
        await stopped(tv, "/playback/", 1);
        assert.equal(await tv.page.locator(".channel-player").count(), 0);
        assert.equal(await transportState(tv), "NONE");
        assert.equal(paths(tv).filter(p => p.includes("favorites_only=true")).length, 1);
    } finally { await tv.page.context().close(); }
});

test("Channels leaves out empty scopes, lets a viewer edit a miss and forgets the search on exit", async () => {
    const { tv } = await open();
    try {
        const row = { ...rows[1], channel: { ...channel("ch-001"), favorite: false } };
        const read = browserPage + "&q=missing";
        tv.fake.script(feed, browserReply([row]), browserReply([row]));
        tv.fake.script(list, lineup([row.channel]), lineup([row.channel]));
        tv.fake.script(station("ch-001"), gap, gap);
        tv.fake.script(stationSchedule("ch-001"), browserReply([row]), browserReply([row]));
        tv.fake.script("/tv/groups", browserReply([]));
        tv.fake.script("/tv/collections?include_hidden=true", browserReply([{ id: "empty", name: "Empty", channel_count: 0, hidden: false }]));
        tv.fake.script(read, browserReply([]));
        await enter(tv);
        for (const firstVisit of [true, false]) {
            await tv.eventually(async () => await tv.focused() === "channel:ch-001", "waiting station");
            await tv.page.keyboard.press("Enter");
            await message(tv, "Nothing playing right now");
            await tv.eventually(async () => !tv.pendingReplies, "lineup");
            await holdForChannels(tv);
            assert.equal(await tv.focused(), "station:ch-001");
            assert.equal(await tv.page.locator(".channel-drawer input").isVisible(), false);
            const card = (await tv.page.locator(".channel-card").boundingBox())!;
            assert.deepEqual([card.x, card.y, card.width, card.height], [780, 96, 1140, 641]);
            if (!firstVisit) break;
            await tv.remote(37);
            await tv.eventually(async () => !tv.pendingReplies && paths(tv).includes("/tv/groups"), "menu");
            assert.deepEqual(await tv.page.locator(".channel-menu button").allInnerTexts(), ["Search", "Favorites", "All channels", "Program type"]);
            await tv.remote(38);
            await tv.remote(38);
            await tv.page.keyboard.press("Enter");
            await tv.page.locator(".channel-drawer input").fill("missing");
            await tv.jump(250);
            await tv.page.locator('[data-focus="browser:clear"]').waitFor();
            assert.equal(await tv.focused(), "browser:search-input");
            assert.match(await tv.page.locator(".channel-drawer").innerText(), /No results/);
            await tv.remote(40);
            assert.equal(await tv.focused(), "browser:clear");
            await tv.remote(38);
            assert.equal(await tv.focused(), "browser:search-input");
            await tv.remote(10009);
            await tv.remote(10009);
        }
        assert.deepEqual(paths(tv).filter(p => p.includes("&q=")), [read]);
        assert.deepEqual(tunes(tv), [station("ch-001"), station("ch-001")]);
    } finally { await tv.page.context().close(); }
});

test("Recent shows the playing picture without another read and returns to its station", async () => {
    const tv = await watchScheduled();
    try {
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "recent");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "recent station");
        assert.equal(await tv.page.locator(".channel-station-row").count(), 1);
        await tv.remote(39);
        assert.equal(await tv.focused(), "schedule:now");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".channel-drawer").count(), 0);
        assert.deepEqual(paths(tv).filter(p => p.includes("upcoming=")), [watchedStation]);
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("opening the schedule while the player is still reading it shares one request", async () => {
    const { tv } = await open();
    const path = stationSchedule("ch-001");
    const held = tv.fake.hold(path);
    try {
        tv.fake.script(feed, browserReply([rows[1]]));
        tv.fake.script(list, lineup([rows[1]!.channel]));
        tv.fake.script(station("ch-001"), gap);
        tv.fake.script(path, browserReply([{ ...rows[1], upcoming: [first.next] }]));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "waiting station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "watch pending");
        await holdForChannels(tv);
        await tv.remote(39);
        assert.equal(await tv.focused(), "schedule:now");
        held.release();
        await tv.eventually(async () => !tv.pendingReplies, "schedule");
        assert.deepEqual(paths(tv).filter(p => p.includes("upcoming=")), [path]);
        assert.equal(await tv.page.locator(".channel-schedule button").count(), 2);
    } finally { held.release(); await tv.page.context().close(); }
});

test("the Channels menu reads more groups only near their end and selects one by name", async () => {
    const tv = await watchScheduled();
    const groups = "/tv/groups";
    const more = groups + "?cursor=next";
    const filtered = browserPage + "&group=Local%20sport";
    try {
        tv.fake.script(groups, browserReply(Array.from({ length: 50 }, (_, n) => ({ name: "Group " + n, channel_count: 1 })),
            { page: { has_more: true, next_cursor: "next" } }));
        tv.fake.script(more, browserReply([{ name: "Local sport", channel_count: 1 }]));
        tv.fake.script(filtered, browserReply([first]));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "groups");
        assert.equal(await tv.focused(), "browser:group:Group 0");
        assert.deepEqual(paths(tv).filter(path => path.startsWith(groups)), [groups]);
        for (let i = 0; i < 49; i++) await tv.remote(40);
        await tv.eventually(async () => await tv.page.locator('[data-focus="browser:group:Local sport"]').count() === 1, "second group page");
        assert.equal(await tv.focused(), "browser:group:Group 49");
        await tv.remote(40);
        assert.equal(await tv.focused(), "browser:group:Local sport");
        assert.ok(await tv.page.locator(".channel-menu button").count() <= 25);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "group station");
        assert.deepEqual(paths(tv).filter(path => path.startsWith(groups) || path.includes("&group=")), [groups, more, filtered]);
    } finally { await tv.page.context().close(); }
});

test("Channels reuses the complete list for empty search and keeps unchanged matches mounted", async () => {
    const tv = await watchScheduled();
    try {
        const query = browserPage + "&q=new";
        tv.fake.script(query, browserReply([{ ...first, channel: { ...first.channel as object, matched: { by: "upcoming", program_start_at: scheduleAt(3600000), program_title: "New show" } } }]));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "search");
        const input = tv.page.locator(".channel-drawer input");
        const emptyRows = await tv.page.locator(".channel-station-row").count();
        await input.fill("new");
        await tv.jump(250);
        await tv.eventually(async () => paths(tv).includes(query) && !tv.pendingReplies, "matches");
        const match = await tv.page.locator(".channel-station-row").elementHandle();
        await input.fill("new ");
        await tv.jump(250);
        assert.deepEqual([emptyRows, await match!.evaluate(node => node.isConnected),
            paths(tv).filter(p => p.startsWith(browserPage))], [3, true, [query]]);
        const title = tv.page.locator('[data-focus="station:ch-000"] .channel-station-title');
        assert.match(await title.innerText(), /New show$/);
        await input.fill("");
        await tv.jump(250);
        assert.equal(await title.innerText(), "The Glass Horizon", "the full list shows what is on, not the old match");
    } finally { await tv.page.context().close(); }
});

test("Channels returns Up to search after a failed first page or a failed later page", async () => {
    const tv = await watchScheduled();
    try {
        const query = browserPage + "&q=new";
        const later = browserPage + "&cursor=more&q=new";
        tv.fake.script(query, problem(500, "unexpected", "private"), browserReply(rows.slice(0, 2),
            { page: { has_more: true, next_cursor: "more" } }));
        tv.fake.script(later, problem(500, "unexpected", "private"));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "search");
        await tv.page.locator(".channel-drawer input").fill("new");
        await tv.jump(250);
        const retry = tv.page.locator('[data-focus="browser:retry"]');
        await retry.waitFor();
        await tv.remote(40);
        assert.equal(await tv.focused(), "browser:retry");
        await tv.remote(38);
        assert.equal(await tv.focused(), "browser:search-input");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "retried search");
        await tv.remote(40);
        await retry.waitFor();
        await tv.remote(40);
        assert.equal(await tv.focused(), "browser:retry");
        await tv.jump(61_000);
        assert.equal(await tv.focused(), "browser:retry");
        await tv.remote(38);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.remote(38);
        await tv.remote(38);
        assert.equal(await tv.focused(), "browser:search-input");
        assert.deepEqual(paths(tv).filter(p => p.includes("q=new")), [query, query, later]);
    } finally { await tv.page.context().close(); }
});

test("Up passes Retry on a failed earlier page to reach search", async () => {
    const tv = await watchScheduled();
    try {
        const query = browserPage + "&q=new";
        tv.fake.script(query, browserReply(rows.slice(0, 2), { position: { offset: 40, total: 42, previous_cursor: "before" } }));
        tv.fake.script(browserPage + "&cursor=before&q=new", problem(500, "unexpected", "private"));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "search");
        await tv.page.locator(".channel-drawer input").fill("new");
        await tv.jump(250);
        await tv.eventually(async () => paths(tv).includes(query) && !tv.pendingReplies, "matches");
        await tv.remote(40);
        await tv.remote(40);
        await tv.remote(38);
        await tv.page.locator('[data-focus="browser:retry"]').waitFor();
        await tv.remote(38);
        assert.equal(await tv.focused(), "browser:retry");
        await tv.remote(38);
        assert.equal(await tv.focused(), "browser:search-input");
    } finally { await tv.page.context().close(); }
});

test("an expired group cursor starts the groups again once, even when fewer come back", async () => {
    const tv = await watchScheduled();
    const groups = "/tv/groups";
    const more = groups + "?cursor=next";
    try {
        const names = (length: number, from = 0) => Array.from({ length }, (_, n) => ({ name: "Group " + (n + from), channel_count: 1 }));
        tv.fake.script(groups, browserReply(names(8), { page: { has_more: true, next_cursor: "next" } }), browserReply(names(3), { page: { has_more: true, next_cursor: "next" } }));
        tv.fake.script(more, problem(400, "invalid_cursor", "private"), problem(400, "invalid_cursor", "private"));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "groups");
        for (let i = 0; i < 4; i++) await tv.remote(40);
        await tv.eventually(async () => await tv.focused() === "browser:group:Group 2" && paths(tv).filter(path => path === more).length === 2 && !tv.pendingReplies, "groups read again");
        await tv.jump(1000);
        assert.deepEqual(paths(tv).filter(path => path.startsWith(groups)), [groups, more, groups, more]);
    } finally { await tv.page.context().close(); }
});

test("groups that are gone after an expired cursor return to the Channels menu", async () => {
    const tv = await watchScheduled();
    const more = "/tv/groups?cursor=next";
    try {
        const names = Array.from({ length: 8 }, (_, n) => ({ name: "Group " + n, channel_count: 1 }));
        tv.fake.script("/tv/groups", browserReply(names, { page: { has_more: true, next_cursor: "next" } }), browserReply([]));
        tv.fake.script(more, problem(400, "invalid_cursor", "private"));
        await holdForChannels(tv);
        await tv.eventually(async () => await tv.page.locator(".channel-rail hr").count() === 1 && !tv.pendingReplies, "groups");
        await chooseChannelMenu(tv, "groups");
        for (let i = 0; i < 2; i++) await tv.remote(40);
        await tv.eventually(async () => await tv.focused() === "browser:all" && !tv.pendingReplies, "main menu");
        assert.equal(await tv.page.locator('[data-focus="browser:groups"]').count(), 0);
        assert.equal(await tv.page.locator(".channel-rail hr").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("a later group page that loads allows one more restart", async () => {
    const tv = await watchScheduled();
    const groups = "/tv/groups", next = groups + "?cursor=next", last = groups + "?cursor=last";
    try {
        const names = (from: number) => Array.from({ length: 8 }, (_, n) => ({ name: "Group " + (n + from), channel_count: 1 }));
        const start = browserReply(names(0), { page: { has_more: true, next_cursor: "next" } });
        const expired = problem(400, "invalid_cursor", "private");
        tv.fake.script(groups, start, start, start);
        tv.fake.script(next, expired, browserReply(names(8), { page: { has_more: true, next_cursor: "last" } }), browserReply(names(8)));
        tv.fake.script(last, expired);
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "groups");
        const read = (count: number) => tv.eventually(async () => paths(tv).filter(path => path.startsWith(groups)).length >= count && !tv.pendingReplies, count + " group reads");
        for (let i = 0; i < 2; i++) await tv.remote(40);
        await read(3);
        await tv.remote(40);
        await read(4);
        for (let i = 0; i < 9; i++) await tv.remote(40);
        await read(6);
        assert.deepEqual(paths(tv).filter(path => path.startsWith(groups)).slice(0, 6), [groups, next, groups, next, last, groups]);
    } finally { await tv.page.context().close(); }
});

for (const loaded of [false, true]) test(`a schedule that ${loaded ? "loaded" : "failed"} while the channel tuned gives way to the player's own read`, async () => {
    const { tv } = await open();
    const tuning = tv.fake.hold(tunePath);
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        const early = browserReply([{ ...first, upcoming: [{ program: { ...now.program as object, id: "early", title: "Early read", start_at: scheduleAt(3600000), end_at: scheduleAt(7200000) } }] }]);
        tv.fake.script(watchedStation, loaded ? early : problem(500, "unexpected", "private"), { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script(tunePath, airing("a", "42", 60000));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "scheduled station");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "tuning");
        await holdForChannels(tv);
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "Channels over the tune");
        await tv.remote(39);
        const retry = tv.page.locator('[data-focus="schedule:retry"]');
        await (loaded ? tv.page.getByText("Early read").first() : retry).waitFor();
        tuning.release();
        await finishProgrammePrepare(tv);
        await tv.eventually(async () => !tv.pendingReplies && await retry.count() === 0 && await tv.page.getByText("Early read").count() === 0, "the player's schedule");
        assert.equal(await tv.focused(), "schedule:now");
    } finally { tuning.release(); await tv.page.context().close(); }
});

test("Channels retries an earlier page only at the top and can still load the later page", async () => {
    const tv = await watchScheduled();
    try {
        const favorites = "&favorites_only=true";
        const earlier = browserPage + "&cursor=before" + favorites;
        const later = browserPage + "&cursor=after" + favorites;
        tv.fake.script(browserPage + favorites, browserReply(rows.slice(0, 2), {
            position: { offset: 1, total: 4, previous_cursor: "before" }, page: { has_more: true, next_cursor: "after" },
        }));
        tv.fake.script(earlier, problem(500, "unexpected", "private"), browserReply([card("prior")], { position: { offset: 0, total: 4 } }));
        tv.fake.script(later, browserReply([rows[2]], { position: { offset: 3, total: 4 } }));
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "favorites");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "first page");
        await tv.remote(38);
        await tv.page.locator('[data-focus="browser:retry"]').waitFor();
        await tv.remote(40);
        await tv.page.locator('[data-focus="station:ch-002"]').waitFor();
        assert.deepEqual(paths(tv).filter(p => p.includes("cursor=")), [earlier, later]);
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-002");
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:ch-002");
        for (let i = 0; i < 3; i++) await tv.remote(38);
        assert.equal(await tv.focused(), "browser:retry");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "station:ch-000" && !tv.pendingReplies
            && await tv.page.locator('[data-focus="station:prior"]').count() === 1, "earlier stations");
        await tv.remote(38);
        assert.equal(await tv.focused(), "station:prior");
        assert.deepEqual(paths(tv).filter(p => p.includes("cursor=")), [earlier, later, earlier]);
    } finally { await tv.page.context().close(); }
});

test("Channels reopens on the changed lineup after a guide event while closed", async () => {
    const events = new FakeEventsServer();
    const tv = await watchScheduled(60000, false, events);
    try {
        await events.acceptTV(tv);
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.scripted.set(tunePath, [airing("a", "42", 60000)]);
        tv.fake.script(watchedStation, browserReply([first]));
        tv.fake.script(browserPage + "&around=ch-000", browserReply([first, card("added")], { lineup_revision: "new" }));
        await events.send(tv, guideChange);
        await tv.jump(500);
        await tv.eventually(async () => tunes(tv).length === 2 && !tv.pendingReplies, "verified");
        await holdForChannels(tv);
        await tv.eventually(async () => !tv.pendingReplies && await tv.focused() === "station:ch-000", "updated drawer");
        await tv.remote(40);
        assert.equal(await tv.focused(), "station:added");
        assert.equal(await tv.page.locator(".channel-station-row").count(), 2);
        assert.equal(starts(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

test("Channels hides Recent when no saved station on a paged lineup is playable", async () => {
    const { tv } = await open();
    try {
        await tv.page.evaluate(server => localStorage.setItem("auger.channelHistory." + JSON.stringify([server, "p-owner"]),
            JSON.stringify({ ids: ["gone"] })), tv.fake.serverId);
        tv.fake.script(feed, browserReply([rows[1]]));
        tv.fake.script(list, { status: 200, body: { ...lineup([rows[1]!.channel]).body,
            position: { offset: 0, total: 300 }, page: { has_more: true, next_cursor: "more" } } });
        tv.fake.script(station("ch-001"), gap);
        tv.fake.script(stationSchedule("ch-001"), browserReply([rows[1]]));
        tv.fake.script(stationSchedule("gone"), problem(404, "not_found", "private"));
        tv.fake.script(browserPage + "&around=ch-001", browserReply([rows[1]]));
        await enter(tv);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "station");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        await holdForChannels(tv);
        await tv.eventually(async () => await tv.focused() === "station:ch-001", "current station");
        await tv.remote(37);
        await tv.eventually(async () => ["/tv/groups", stationSchedule("gone")].every(path => paths(tv).includes(path)) && !tv.pendingReplies, "menu settled");
        assert.equal(await tv.page.locator('[data-focus="browser:recent"]').count(), 0);
        assert.deepEqual(paths(tv).filter(p => p.includes("channel_id=gone")), [stationSchedule("gone")]);
    } finally { await tv.page.context().close(); }
});

test("Channels retries a failed current station schedule before the automatic retry", async () => {
    const { tv, watch } = await watchStream();
    try {
        const next = { program: { ...now.program as object, channel_id: "ch-104", title: "Late news",
            start_at: scheduleAt(60000), end_at: scheduleAt(120000) } };
        tv.fake.script(watch, browserReply([{ channel: channel("ch-104", "live"), next, upcoming: [next] }]));
        await holdForChannels(tv);
        await tv.remote(39);
        await tv.page.locator('[data-focus="schedule:retry"]').waitFor();
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => !tv.pendingReplies && (await tv.page.locator(".channel-schedule").innerText()).includes("Late news"), "upcoming");
        assert.equal(paths(tv).filter(p => p === watch).length, 3);
        assert.equal(await tv.focused(), "schedule:now");
    } finally { await tv.page.context().close(); }
});

test("Channels reads a missing live description only after resting and cancels when moving away", async () => {
    const tv = await watchScheduled();
    const path = "/tv/programs/news";
    const late = tv.fake.hold(path, true);
    try {
        const program = { ...now.program as object, channel_id: "news", id: "news", title: "News" };
        tv.fake.script(browserPage + "&favorites_only=true", browserReply([{ channel: channel("news", "live"), now: { program } }, first]));
        const full = { status: 200, body: { ...program, description: "Headlines and weather" } };
        tv.fake.script(path, full, full);
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "favorites");
        await tv.eventually(async () => await tv.focused() === "station:news", "live station");
        await tv.jump(399);
        assert.equal(paths(tv).includes(path), false);
        await tv.jump(1);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "resting description");
        await tv.remote(40);
        late.release();
        await tv.eventually(async () => !tv.pendingReplies, "late answer");
        const detail = tv.page.locator(".channel-preview-detail");
        assert.match(await detail.innerText(), /orbital weather/);
        await tv.remote(38);
        await tv.jump(400);
        await tv.eventually(async () => await detail.isVisible() && await detail.innerText() === "Headlines and weather", "description");
        assert.deepEqual(paths(tv).filter(p => p.startsWith("/tv/programs/")), [path, path]);
    } finally { late.release(); await tv.page.context().close(); }
});

test("Channels retries unavailable menu data on reopening and follows empty group pages", async () => {
    const tv = await watchScheduled();
    try {
        const groups = "/tv/groups";
        const next = groups + "?cursor=next";
        const collections = "/tv/collections?include_hidden=true";
        tv.fake.script(collections, problem(500, "unexpected", "private"), browserReply([{ id: "x", name: "Local", channel_count: 2, hidden: false }]));
        tv.fake.script(groups, browserReply([{ name: "Empty", channel_count: 0 }], { page: { has_more: true, next_cursor: "next" } }));
        tv.fake.script(next, browserReply([{ name: "News", channel_count: 1 }]));
        // Left also retries a failed read, so the failure lands after it and only reopening retries.
        const failure = tv.fake.hold(collections);
        await holdForChannels(tv);
        await tv.remote(37);
        failure.release();
        await tv.eventually(async () => paths(tv).includes(next) && !tv.pendingReplies, "menu loaded");
        await tv.remote(39);
        await tv.remote(37);
        await tv.eventually(async () => await tv.page.locator('[data-focus="browser:collection:x"]').isVisible() && !tv.pendingReplies, "menu reopened");
        assert.deepEqual(paths(tv).filter(p => p === collections || p.startsWith(groups)), [collections, groups, next, collections]);
        for (const id of ["group:News", "collection:x"]) assert.equal(await tv.page.locator('[data-focus="browser:' + id + '"]').isVisible(), true);
    } finally { await tv.page.context().close(); }
});

test("after a package reload Channels remembers Recent and the retired tip for the same Profile", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await chooseChannelMenu(tv, "hide");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.remote(10009);
        await stopped(tv, "/playback/", 1);
        await tv.eventually(async () => !tv.pendingReplies, "player closed");
        tv.fake.scripted.set(feed, [browserReply([rows[1], first])]);
        tv.fake.script(list, lineup([rows[1]!.channel, first.channel]));
        tv.fake.script(station("ch-001"), gap);
        tv.fake.script(stationSchedule("ch-001"), browserReply([rows[1]]));
        tv.fake.script(watchedStation, browserReply([first]));
        await tv.page.reload();
        // The fake TV gets a new KeyManager on reload. Sign into the same Server and Profile again.
        tv.fake.script(probe, { status: 200, body: available });
        await tv.page.locator('[data-focus="add-account"]').click();
        await approveCode(tv);
        await tv.page.locator('[data-focus="profile:p-owner"]').click();
        await tv.page.locator(tab).click();
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "waiting channel");
        await tv.page.keyboard.press("Enter");
        await message(tv, "Nothing playing right now");
        await tv.page.locator('[data-focus="channels"]:visible').click();
        assert.equal(await tv.page.locator(".channel-tip").isVisible(), false);
        await chooseChannelMenu(tv, "recent");
        await tv.eventually(async () => await tv.focused() === "station:ch-000", "station from the previous visit");
        assert.equal(await tv.page.locator(".channel-station-row").count(), 1);
    } finally { await tv.page.context().close(); }
});

test("Select on the schedule tunes once and leaves the Live tab's original search intact", async () => {
    const { tv } = await open();
    try {
        const query = feed + "&q=movies";
        tv.fake.script(feed, browserReply(rows));
        tv.fake.script(query, browserReply([first]), browserReply([first]));
        tv.fake.script(list, lineup(rows.map(item => item.channel)));
        tv.fake.script(tunePath, airing("a", "42", 60000));
        tv.fake.script(watchedStation, browserReply([first]));
        tv.fake.script(browserPage + "&q=other", browserReply([rows[1]]));
        tv.fake.script(station("ch-001"), gap);
        tv.fake.script(stationSchedule("ch-001"), browserReply([rows[1]]), browserReply([rows[1]]));
        await enter(tv, ["live", "scheduled"]);
        await tv.page.locator('[data-focus="search-live"]').click();
        await tv.page.locator(".live-search-input").fill("movies");
        await tv.page.locator('[data-focus="apply-search"]').click();
        await tv.eventually(async () => paths(tv).includes(query) && await tv.focused() === "channel:ch-000", "filtered grid");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "search");
        await tv.page.locator(".channel-drawer input").fill("other");
        await tv.jump(250);
        await tv.page.locator('[data-focus="station:ch-001"]').waitFor();
        await tv.remote(40);
        await tv.remote(39);
        assert.equal(await tv.focused(), "schedule:now");
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await message(tv, "Nothing playing right now");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000" && !tv.pendingReplies, "original search");
        assert.equal(await tv.page.locator('[data-focus="search-live"]').innerText(), "movies");
        assert.equal(paths(tv).filter(p => p === query).length, 2);
    } finally { await tv.page.context().close(); }
});

const collectionPath = "/tv/collections";
const nearbyPath = browserPage + "&around=ch-000&collection_id=col-1";
const longStation = "Seaside International Documentary and Nature Channel";
const neighbour = { ...rows[1], channel: { ...rows[1]!.channel as object, name: longStation }, now: {
    ...now, program: { ...now.program as object, id: "other", channel_id: "ch-001" },
} };
const recentStation = { ...neighbour, next: { program: {
    ...now.program as object, id: "later", channel_id: "ch-001", title: "Still waters", start_at: scheduleAt(6000000), end_at: scheduleAt(8000000),
} } };

async function seedHistory(tv: Tv, ids: string[]) {
    await tv.page.evaluate(({ server, ids }) => {
        const save = (key: string[], ids: string[]) => localStorage.setItem("auger.channelHistory." + JSON.stringify(key), JSON.stringify({ ids }));
        save([server, "p-owner"], ids);
        save([server, "other"], ["another-profile"]);
        save(["other", "p-owner"], ["another-server"]);
    }, { server: tv.fake.serverId, ids });
}

// One read each: hiding the controls or leaving the channel must not ask again.
const rowReads = (tv: Tv) => [stationSchedule("ch-002"), collectionPath, nearbyPath].map(path => paths(tv).filter(p => p === path).length);

async function watchRows(events?: FakeEventsServer, nearbyFailures = 0) {
    const { tv } = await open();
    if (events) {
        events.advertiseTV(tv);
        await events.attach(tv);
    }
    await seedHistory(tv, ["ch-001", "gone", "blocked", "ch-002"]);
    tv.fake.script(feed, browserReply(rows));
    tv.fake.script(list, lineup(rows.map(row => row.channel)));
    tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
    const playing = airing("prog-1", "42", 600000);
    tv.fake.script(tunePath, { ...playing, body: { ...playing.body, program: now.program } });
    tv.fake.script(stationSchedule("ch-001"), browserReply([recentStation]), browserReply([recentStation]), browserReply([recentStation]));
    tv.fake.script(stationSchedule("ch-002"), browserReply([rows[2]]), browserReply([rows[2]]));
    tv.fake.script(stationSchedule("blocked"), browserReply([{ channel: { ...channel("blocked"), unplayable: "unsupported" } }]));
    tv.fake.script(stationSchedule("gone"), problem(404, "not_found", "private"));
    const collections = { status: 200, body: fixture("tv_collections_list_with_hidden") };
    tv.fake.script(collectionPath, collections, ...nearbyFailures ? [collections] : []);
    tv.fake.script(nearbyPath, ...Array.from({ length: nearbyFailures }, () => problem(500, "unexpected", "private")), browserReply([first, neighbour]));
    await enter(tv, ["scheduled"], true);
    await tv.eventually(async () => await tv.focused() === "channel:ch-000", "initial station");
    await tv.page.keyboard.press("Enter");
    await finishProgrammeStart(tv);
    await tv.remote(38);
    await tv.eventually(async () => await tv.page.locator('[data-focus="recent:ch-001"]').isVisible() && !tv.pendingReplies, "player rows");
    return tv;
}

async function holdChannel(tv: Tv) {
    await tv.page.keyboard.down("Enter");
    await tv.jump(499);
    assert.equal(await tv.page.locator(".shelf-channel-panel:visible").count(), 0);
    await tv.jump(1);
    await tv.page.keyboard.down("Enter");
    await tv.page.keyboard.up("Enter");
    assert.equal(await tv.focused(), "channel-panel:watch");
}

test("Recent then More in the first collection then Info remember separate cards on scheduled TV", async () => {
    const tv = await watchRows();
    try {
        await tv.remote(40);
        assert.equal(await tv.focused(), "recent:ch-001");
        assert.equal(await tv.page.locator(".player-shelf h2").innerText(), "Recent Channels");
        assert.deepEqual(await tv.page.locator(".shelf-channel:visible").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))),
            ["recent:ch-001", "recent:ch-002"]);
        assert.equal(paths(tv).some(path => path.includes("another-")), false);
        const box = await tv.page.locator(".shelf-channel:focus").boundingBox();
        assert.deepEqual(box, { x: 80, y: 760, width: 410, height: 226 });
        const rolling = () => tv.page.locator(".shelf-channel .shelf-name > span").evaluateAll(nodes => nodes.filter(node => node.getAnimations().length).length);
        assert.equal(await rolling(), 1);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ animations: "disabled", omitBackground: true, path: process.env.PLAYER_CAPTURE_DIR + "/shelf-recent.png" });
        await tv.remote(39);
        assert.equal(await rolling(), 0);
        await tv.remote(40);
        assert.equal(await tv.focused(), "more:ch-000");
        assert.match(await tv.page.locator(".player-shelf h2").innerText(), /More in .*Everything/);
        assert.match(await tv.page.locator(".shelf-channel:focus").innerText(), /Watching/);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.remote(39);
        assert.equal(await rolling(), 0);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ animations: "disabled", omitBackground: true, path: process.env.PLAYER_CAPTURE_DIR + "/shelf-more.png" });
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.remote(38);
        assert.equal(await tv.focused(), "more:ch-001");
        await tv.remote(38);
        assert.equal(await tv.focused(), "recent:ch-002");
        await tv.jump(5100);
        assert.equal(await tv.focused(), "recent:ch-002");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        await tv.remote(40);
        assert.equal(await tv.focused(), "recent:ch-002");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.remote(40);
        await tv.eventually(async () => await tv.page.locator('[data-focus="recent:ch-001"]').isVisible() && !tv.pendingReplies, "controls reopened");
        await tv.remote(40);
        assert.equal(await tv.focused(), "recent:ch-001");
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.deepEqual(rowReads(tv), [1, 1, 1]);
    } finally { await tv.page.context().close(); }
});

test("holding a recent channel shows the schedule, toggles its favorite and returns without tuning", async () => {
    const tv = await watchRows();
    try {
        const favorite = "/tv/favorites/ch-001";
        tv.fake.script(favorite, { status: 204 });
        await tv.remote(40);
        await holdChannel(tv);
        const panel = tv.page.locator(".shelf-channel-panel");
        assert.match(await panel.innerText(), /The Glass Horizon/);
        assert.match(await panel.innerText(), /Still waters/);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ animations: "disabled", omitBackground: true, path: process.env.PLAYER_CAPTURE_DIR + "/shelf-panel.png" });
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await panel.innerText()).includes("Remove from favorites") && !tv.pendingReplies, "favorite confirmed");
        assert.deepEqual(tv.fake.requests.filter(r => r.path === favorite).map(r => r.method), ["PUT"]);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "recent:ch-001");
        assert.deepEqual(tunes(tv), [tunePath]);
        await holdChannel(tv);
        tv.fake.script(station("ch-001"), gap);
        await tv.page.keyboard.press("Enter");
        await tv.jump(299);
        assert.deepEqual(tunes(tv), [tunePath]);
        await tv.jump(1);
        await tv.eventually(async () => tunes(tv).length === 2, "Watch tuned once");
        assert.deepEqual(tunes(tv), [tunePath, station("ch-001")]);
        await tv.eventually(async () => !tv.pendingReplies, "left the channel");
        assert.deepEqual(rowReads(tv), [1, 1, 1]);
    } finally { await tv.page.context().close(); }
});

test("rows that reload while Select is held still open the channel panel", async () => {
    const tv = await watchRows(undefined, 1);
    const late = tv.fake.hold(nearbyPath, true);
    try {
        await tv.remote(40);
        await tv.jump(15000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "rows read again");
        await tv.page.keyboard.down("Enter");
        await tv.jump(200);
        const reply = tv.page.waitForResponse(response => response.url().endsWith(nearbyPath));
        late.release();
        await (await reply).finished();
        for (let i = 0; i < 5; i++) await tv.page.evaluate(() => new Promise<void>(done => { const c = new MessageChannel(); c.port1.onmessage = () => done(); c.port2.postMessage(0); }));
        await tv.jump(300);
        await tv.page.keyboard.up("Enter");
        assert.equal(await tv.focused(), "channel-panel:watch");
        assert.deepEqual(tunes(tv), [tunePath]);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "recent:ch-001");
        await tv.jump(1000);
        await tv.remote(40);
        assert.equal(await tv.focused(), "more:ch-000", "the new rows appear after the release");
    } finally { late.release(); await tv.page.context().close(); }
});

test("a guide change removes cached Recent rows until the Profile can watch them again", async () => {
    const events = new FakeEventsServer();
    const { tv } = await open();
    const old = stationSchedule("other");
    const other = { channel: channel("other"), now: { program: { ...now.program as object, id: "old", channel_id: "other" } } };
    try {
        events.advertiseTV(tv);
        await events.attach(tv);
        tv.fake.script(feed, browserReply([first, other]));
        tv.fake.script(list, lineup([first.channel, other.channel]));
        tv.fake.script(tunePath, airing("a", "42", 60000), airing("a", "42", 60000));
        tv.fake.script(watchedStation, browserReply([first]), browserReply([first]));
        tv.fake.script(old, browserReply([other]), problem(404, "not_found", "private"));
        await enter(tv);
        await events.acceptTV(tv);
        await tv.page.evaluate(server => localStorage.setItem("auger.channelHistory." + JSON.stringify([server, "p-owner"]),
            JSON.stringify({ ids: ["other"] })), tv.fake.serverId);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "playing station");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await holdForChannels(tv);
        await chooseChannelMenu(tv, "recent");
        const saved = tv.page.locator('[data-focus="station:other"]');
        await saved.waitFor();
        assert.equal(paths(tv).filter(p => p === old).length, 1);
        const recheck = tv.fake.hold(old);
        tv.fake.script(probe, { status: 200, body: available });
        await events.send(tv, guideChange);
        await tv.jump(500);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "rechecking Recent");
        assert.equal(await saved.count(), 0);
        recheck.release();
        await tv.eventually(async () => !tv.pendingReplies && await tv.focused() === "station:ch-000", "remaining station");
        assert.equal(await saved.count(), 0);
        assert.equal(paths(tv).filter(p => p === old).length, 2);
    } finally { await tv.page.context().close(); }
});

test("the live channel group wins over collections, and a Select release tunes its neighbour only once", async () => {
    const { tv, tune } = await watchStream({ listed: true, group: "Coastal" });
    try {
        const group = browserPage + "&around=ch-104&group=Coastal";
        tv.fake.script(group, browserReply([first, { channel: { ...channel("ch-104", "live"), group: "Coastal" } }]));
        tv.fake.script(tunePath, gap);
        await tv.remote(40);
        await tv.eventually(async () => await tv.page.locator('[data-focus="more:ch-104"]').isVisible() && !tv.pendingReplies, "group loaded");
        await tv.remote(40);
        assert.equal(await tv.focused(), "more:ch-104");
        assert.match(await tv.page.locator(".player-shelf h2").innerText(), /More in .*Coastal/);
        assert.equal(paths(tv).includes(collectionPath), false);
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.remote(38);
        await tv.remote(37);
        tv.fake.script(watchedStation, browserReply([first]));
        await holdChannel(tv);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "more:ch-000");
        assert.deepEqual(tunes(tv), [tune]);
        await tv.page.keyboard.down("Enter");
        await tv.jump(200);
        await tv.page.keyboard.down("Enter");
        assert.deepEqual(tunes(tv), [tune]);
        await tv.page.keyboard.up("Enter");
        await tv.jump(299);
        assert.deepEqual(tunes(tv), [tune]);
        await tv.jump(1);
        await tv.eventually(async () => tunes(tv).length === 2, "tap tuned once");
        assert.deepEqual(tunes(tv), [tune, tunePath]);
    } finally { await tv.page.context().close(); }
});

test("choosing a card on scheduled TV leaves once and reads nothing more for the old channel", async () => {
    const tv = await watchRows();
    try {
        tv.fake.script(station("ch-001"), gap);
        await tv.remote(40);
        assert.equal(await tv.focused(), "recent:ch-001");
        await tv.page.keyboard.press("Enter");
        await tv.jump(300);
        await tv.eventually(async () => tunes(tv).length === 2 && !tv.pendingReplies, "card tuned");
        await tv.jump(20000);
        await tv.eventually(async () => !tv.pendingReplies, "settled");
        assert.deepEqual(rowReads(tv), [1, 1, 1]);
    } finally { await tv.page.context().close(); }
});

test("a favorite sent just before leaving the panel still lands on the card", async () => {
    const tv = await watchRows();
    const favorite = "/tv/favorites/ch-001";
    const late = tv.fake.hold(favorite, true);
    try {
        tv.fake.script(favorite, { status: 204 });
        await tv.remote(40);
        await holdChannel(tv);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "favorite pending");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "recent:ch-001");
        late.release();
        await tv.page.locator('[data-focus="recent:ch-001"] .live-tv-star').waitFor();
        assert.equal(await tv.focused(), "recent:ch-001");
    } finally { late.release(); await tv.page.context().close(); }
});

test("a failed More row keeps Recent and asks again after fifteen seconds", async () => {
    const tv = await watchRows(undefined, 1);
    try {
        await tv.remote(40);
        const more = tv.page.locator('[data-focus="more:ch-000"]');
        assert.equal(await more.count(), 0);
        const before = paths(tv).filter(p => p === nearbyPath).length;
        await tv.jump(20000);
        await tv.page.evaluate(() => window.webapis.avplay.tick(21000));
        await tv.eventually(async () => await more.count() === 1 && !tv.pendingReplies, "More row");
        assert.equal(await tv.focused(), "recent:ch-001");
        assert.equal(paths(tv).filter(p => p === nearbyPath).length, before + 1);
        assert.equal(paths(tv).filter(p => p === stationSchedule("ch-001")).length, 1);
    } finally { await tv.page.context().close(); }
});

test("a lineup change discards cached Recent and its open panel before a late schedule can return", async () => {
    const events = new FakeEventsServer();
    const tv = await watchRows(events);
    const delayed = tv.fake.hold(stationSchedule("ch-001"), true);
    try {
        await events.acceptTV(tv);
        await tv.remote(40);
        await holdChannel(tv);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "panel schedule pending");
        tv.fake.script(probe, { status: 200, body: available });
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script(tunePath, airing("prog-1", "42", 600000));
        tv.fake.scripted.set(stationSchedule("ch-001"), [problem(404, "not_found", "private")]);
        tv.fake.script(collectionPath, browserReply([]));
        await events.send(tv, guideChange);
        await tv.jump(300);
        await tv.eventually(async () => !await tv.page.locator(".shelf-channel-panel").isVisible(), "revoked panel closed");
        delayed.release();
        await tv.eventually(async () => !tv.pendingReplies && paths(tv).filter(p => p === stationSchedule("ch-001")).length === 3, "new lineup");
        assert.equal(await tv.page.locator('[data-focus="recent:ch-001"], [data-focus="more:ch-001"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="recent:ch-002"]').count(), 1);
        assert.equal(await tv.page.locator(".shelf-channel-panel:visible").count(), 0);
        assert.equal(await transportState(tv), "PLAYING");
    } finally { delayed.release(); await tv.page.context().close(); }
});

test("the More row opens the channel browser in its collection at the last card", async () => {
    const tv = await watchRows();
    try {
        const atEnd = browserPage + "&around=ch-001&collection_id=col-1";
        tv.fake.script(atEnd, browserReply([first, neighbour]));
        for (const key of [40, 40, 39, 39]) await tv.remote(key);
        assert.match(await tv.page.locator(".player-shelf :focus").innerText(), /All channels/);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "station:ch-001", "collection browser");
        assert.equal(paths(tv).filter(path => path === atEnd).length, 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "player");
        assert.deepEqual(tunes(tv), [tunePath]);
    } finally { await tv.page.context().close(); }
});

test("a late More row after a channel change cannot replace the new channel", async () => {
    const { tv, tune } = await watchStream({ listed: true, group: "Coastal" });
    const path = browserPage + "&around=ch-104&group=Coastal";
    const late = tv.fake.hold(path, true);
    try {
        tv.fake.script(path, browserReply([first, { channel: channel("ch-104", "live") }]));
        await tv.remote(38);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "pending neighbours");
        tv.fake.script(tunePath, airing("prog-1", "42", 600000));
        tv.fake.script(watchedStation, { status: 200, body: fixture("tv_on_now_channel") });
        await tv.remote(427);
        await tv.jump(300);
        await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "new station");
        await finishProgrammePrepare(tv);
        await tv.eventually(async () => await transportState(tv) === "PLAYING", "new picture");
        late.release();
        await tv.eventually(async () => !tv.pendingReplies, "late neighbours");
        assert.deepEqual(tunes(tv), [tune, tunePath]);
        assert.equal(await tv.page.locator('[data-focus^="more:"]').count(), 0);
        assert.equal(await transportState(tv), "PLAYING");
    } finally { late.release(); await tv.page.context().close(); }
});

test("Remove from Recent focuses the next card and leaves the channel in its collection", async () => {
    const tv = await watchRows();
    try {
        await tv.remote(40);
        await holdChannel(tv);
        await tv.remote(39);
        await tv.remote(39);
        assert.equal(await tv.focused(), "channel-panel:remove");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "recent:ch-002");
        assert.equal(await tv.page.locator('[data-focus="recent:ch-001"]').count(), 0);
        await tv.remote(40);
        await tv.remote(39);
        assert.equal(await tv.focused(), "more:ch-001");
        assert.deepEqual(tunes(tv), [tunePath]);
        const saved = await tv.page.evaluate(server => JSON.parse(localStorage.getItem(
            "auger.channelHistory." + JSON.stringify([server, "p-owner"]))!).ids, tv.fake.serverId);
        assert.deepEqual(saved, ["ch-000", "gone", "blocked", "ch-002"]);
    } finally { await tv.page.context().close(); }
});

test("a channel its panel found gone stays out of Recent when the row is read again", async () => {
    const tv = await watchRows();
    const gone = stationSchedule("ch-001");
    const answer = tv.fake.hold(gone, true);
    try {
        tv.fake.scripted.set(gone, [problem(404, "not_found", "private"), problem(404, "not_found", "private")]);
        await tv.remote(40);
        await holdChannel(tv);
        answer.release();
        await tv.eventually(async () => await tv.focused() === "recent:ch-002" && !tv.pendingReplies, "panel closed");
        const before = paths(tv).filter(p => p === gone).length;
        await holdChannel(tv);
        await tv.remote(39);
        await tv.remote(39);
        assert.equal(await tv.focused(), "channel-panel:remove");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => paths(tv).filter(p => p === gone).length === before + 1 && !tv.pendingReplies, "Recent read again");
        assert.equal(await tv.page.locator('[data-focus^="recent:"]').count(), 0);
    } finally { answer.release(); await tv.page.context().close(); }
});

test("Watching channel has no Watch action, a refused favorite stays put and tapping it returns to the picture", async () => {
    const tv = await watchRows();
    try {
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "more:ch-000");
        await tv.page.keyboard.down("Enter");
        await tv.jump(499);
        assert.equal(await tv.focused(), "more:ch-000");
        await tv.jump(1);
        await tv.page.keyboard.up("Enter");
        assert.equal(await tv.focused(), "channel-panel:favorite");
        assert.equal(await tv.page.locator(".shelf-channel-panel button").count(), 1);
        const favorite = "/tv/favorites/ch-000";
        tv.fake.script(favorite, problem(409, "conflict", "private"));
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => paths(tv).includes(favorite) && !tv.pendingReplies, "favorite refused");
        assert.deepEqual(tv.fake.requests.filter(r => r.path === favorite).map(r => r.method), ["DELETE"]);
        assert.match(await tv.page.locator(".shelf-channel-panel").innerText(), /Remove from favorites/);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "more:ch-000");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "player");
        assert.deepEqual(tunes(tv), [tunePath]);
        assert.deepEqual(paths(tv).filter(path => path === watchedStation || path === nearbyPath), [watchedStation, nearbyPath]);
    } finally { await tv.page.context().close(); }
});

test("scheduled channel Go to live stays aligned on the transport row in RTL and when shelf opens (LTV-06, LTV-07)", async () => {
    const tv = await watchScheduled();
    try {
        await tv.remote(10252);
        await tv.jump(25000);
        const goLive = tv.page.locator('[data-focus="go-live"]');
        assert.equal(await goLive.isVisible(), true);
        assert.equal(await tv.page.locator(".channel-live-badge").innerText(), "0:25 behind live");
        // Focus moves onto Go to live with prominent white fill / black ink.
        await goLive.focus();
        assert.deepEqual(await goLive.evaluate(node => ({
            bg: getComputedStyle(node).backgroundColor,
            color: getComputedStyle(node).color,
        })), { bg: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
        // Opening shelf moves Go to live up with the transport row (same baseline).
        await tv.page.locator('[data-focus="pause"]').focus();
        await tv.remote(40);
        assert.equal(await tv.page.locator(".player.shelf-open").count(), 1);
        const shelfAligned = await tv.page.evaluate(() => {
            const go = document.querySelector<HTMLElement>('[data-focus="go-live"]')!.getBoundingClientRect();
            const pause = document.querySelector<HTMLElement>('[data-focus="pause"]')!.getBoundingClientRect();
            return { sameRow: Math.abs(go.bottom - pause.bottom) <= 1, bottom: Math.round(1080 - go.bottom) };
        });
        assert.deepEqual(shelfAligned, { sameRow: true, bottom: 395 });
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        // In RTL, transport aligns right, Go to live sits on physical left, and physical Left/Right navigates between Pause and Go to live.
        await tv.page.locator(".channel-frame .player").evaluate(node => node.setAttribute("dir", "rtl"));
        const rtlBox = await tv.page.evaluate(() => {
            const go = document.querySelector<HTMLElement>('[data-focus="go-live"]')!.getBoundingClientRect();
            const pause = document.querySelector<HTMLElement>('[data-focus="pause"]')!.getBoundingClientRect();
            return { left: Math.round(go.left), clearsPause: go.right < pause.left };
        });
        assert.deepEqual(rtlBox, { left: 80, clearsPause: true });
        await tv.remote(37);
        assert.equal(await tv.focused(), "go-live", "Left from Pause reaches Go to live in RTL");
        await tv.remote(39);
        assert.equal(await tv.focused(), "pause", "Right from Go to live returns to Pause in RTL");
    } finally { await tv.page.context().close(); }
});

test("scheduled Playback -> Chapters marks unaired chapters Not aired yet and updates live as they air (LTV-10)", async () => {
    const { tv, playback } = await open();
    try {
        tv.fake.script(feed, { status: 200, body: page }, { status: 200, body: page });
        tv.fake.script(list, lineup(rows.map(row => row.channel)));
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script(tunePath, { status: 200, body: { ...tuned, file_id: "42", media_item_id: "movie-1", start_position_seconds: 90 } });
        tv.fake.script("/watch/movie-1?file_id=42", { status: 200, body: {
            content_id: "movie-1", type: "movie", title: "The Glass Horizon",
            versions: [{
                file_id: "42",
                audio_tracks: playback.files.get("42")!.audio,
                subtitle_tracks: [],
                chapters: [
                    { index: 0, title: "Opening", start_seconds: 0, end_seconds: 95 },
                    { index: 1, title: "Arriving Soon", start_seconds: 95, end_seconds: 200 },
                    { index: 2, title: "Finale", start_seconds: 200, end_seconds: 400 },
                ],
            }],
        } });
        await enter(tv, ["scheduled"]);
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "grid");
        await tv.page.keyboard.press("Enter");
        await finishProgrammeStart(tv);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        await tv.page.locator('[data-focus="playback"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="playback-chapters"]').waitFor();
        await tv.page.locator('[data-focus="playback-chapters"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="chapter:0"]').waitFor();

        const readChapter = (index: number) => tv.page.locator(`[data-focus="chapter:${index}"]`).evaluate(node => {
            const badge = node.querySelector<HTMLElement>(".player-chapter-later-badge");
            const digit = node.querySelector<HTMLElement>(".player-chapter-digit");
            return {
                later: node.classList.contains("player-chapter-later"),
                badgeText: badge?.textContent?.trim() ?? null,
                hasClock: Boolean(badge?.querySelector("svg")),
                badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
                digitOpacity: digit ? Number(getComputedStyle(digit).opacity) : null,
                ariaDescription: node.getAttribute("aria-description"),
            };
        });
        assert.deepEqual(await readChapter(0), {
            later: false, badgeText: null, hasClock: false, badgeBg: null, digitOpacity: 1, ariaDescription: "Currently playing",
        });
        const future = await readChapter(1);
        assert.equal(future.later, true);
        assert.equal(future.badgeText, "Not aired yet");
        assert.equal(future.hasClock, true);
        assert.equal(future.badgeBg, "rgba(0, 0, 0, 0.75)");
        assert.equal(future.digitOpacity, 0.45);
        assert.match(future.ariaDescription ?? "", /Not aired yet/);
        assert.match(future.ariaDescription ?? "", /Go to live/);

        // Focus future chapter 1 and let livePosition advance past 95s: pill clears live while focus stays on chapter:1.
        await tv.remote(39);
        assert.equal(await tv.focused(), "chapter:1");
        await tv.jump(6000);
        await tv.eventually(async () => (await readChapter(1)).later === false, "chapter 1 aired");
        assert.equal(await tv.focused(), "chapter:1");
        assert.equal((await readChapter(1)).badgeText, null);
        assert.equal((await readChapter(1)).digitOpacity, 1);
        assert.equal((await readChapter(2)).later, true);
    } finally { await tv.page.context().close(); }
});

test("Info row Next omits timezone suffix under a custom schedule zone and live Details uses expanded episode format (LTV-43)", async () => {
    const { tv } = await open("Australia/Melbourne");
    try {
        tv.fake.script("/settings/values/effective?keys=tv.timezone", { status: 200, body: {
            revision: 30, items: [{ key: "tv.timezone", value: "America/New_York", source: "profile", definition_revision: 26 }],
        } });
        const customPage = {
            ...page,
            timezone: "America/New_York",
            utc_offsets: [{ from: page.server_time, utc_offset_seconds: -18000 }],
        };
        const liveRow = {
            channel: channel("ch-104", "live"),
            now: {
                ...now,
                program: {
                    ...(now.program as Record<string, unknown>),
                    id: "prog-ep", channel_id: "ch-104", title: "Harbor Lights", subtitle: "Storm",
                    season_number: 2, episode_number: 5,
                },
            },
            next: first.next,
        };
        const liveOnNow = { ...customPage, items: [liveRow] };
        tv.fake.script(feed, { status: 200, body: liveOnNow }, { status: 200, body: liveOnNow });
        tv.fake.script(list, lineup([liveRow.channel]));
        tv.fake.script(station("ch-104"), liveTune);
        tv.fake.script(liveStart, { status: 201, body: ready });
        tv.fake.script(String(fixture("tv_live_session_ready").master_url).slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        tv.fake.script(sessionPath + "/heartbeat", { status: 200, body: ready }, { status: 200, body: ready });
        tv.fake.script(sessionPath, { status: 204 });
        tv.fake.script("/tv/on-now?channel_id=ch-104&upcoming=5", { status: 200, body: liveOnNow });
        tv.fake.script("/tv/programs/prog-ep", { status: 200, body: { ...(liveRow.now.program as object), description: "A storm rolls in." } });
        await enter(tv, ["live"], true);
        await tv.eventually(async () => await tv.focused() === "channel:ch-104", "live grid");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "live prepare");
        await finishStreamStart(tv);
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        const nextFact = await tv.page.locator(".shelf-info .shelf-fact").last().innerText();
        assert.match(nextFact, /^Next\nThe Long Voyage, \d+:\d\d\s[AP]M$/, `Next time must omit timezone suffix, got: ${nextFact}`);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "shelf-details");
        const lines = await tv.page.locator(".shelf-details .shelf-lines").innerText();
        assert.match(lines, /S2 · E5 · Storm/, `live Details byline must use expanded episode code, got: ${lines}`);
    } finally { await tv.page.context().close(); }
});
