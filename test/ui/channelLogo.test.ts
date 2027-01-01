import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Page, Route } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback, type PlanShape } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem, type Reply } from "../native/support/fakeSilo.ts";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { signIn } from "./support/accounts.ts";
import { openTv, pauseTvClock, suiteBrowser, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const SETTING = "/settings/values/effective?keys=tv.on_screen_logos";
const page = fixture("tv_on_now");
const first = (page.items as Record<string, unknown>[])[0]!;
const tuned = fixture("tv_tune_on_air");
const wire = {
    enabled: true, corner: "bottom_right", anchor: "picture", style: "color", width_percent: 10, margin_x_percent: 4, margin_y_percent: 2,
    opacity_percent: 60, every_seconds: 600, show_seconds: 20, avoid_credits: true, show_on_tune: false,
};
type Wire = Partial<Record<keyof typeof wire, unknown>>;
const setting = (value: boolean): Reply => ({ status: 200, body: { revision: 39, items: [{ key: "tv.on_screen_logos", value, source: "default", definition_revision: 39 }] } });
const markers = (file: string, ...rows: [string, number, number][]): Reply => ({ status: 200, body: { file_id: file, marker_segments: rows.map(([kind, start_seconds, end_seconds]) => ({ kind, start_seconds, end_seconds })) } });
const image = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="${fill}"/></svg>`;
const serve = (route: Route) => route.fulfill({ contentType: "image/svg+xml", body: image("#c03") });

const item = (id: string, logo: Wire | undefined, more: Record<string, unknown> = {}) => ({
    ...first, upcoming: [], channel: { ...first.channel as object, id, name: "Channel " + id, logo_url: undefined,
        ...(logo && { on_screen_logo: { ...wire, ...logo }, on_screen_logo_url: `/art/logo-${id}.svg?sig=1` }), ...more },
});
const airing = (id: string, file: string, start: number, slotMs = 3600000): Reply => ({ status: 200, body: {
    ...tuned, program: { ...tuned.program as object, id: "p-" + file, channel_id: id }, file_id: file, media_item_id: "movie-1", start_position_seconds: start,
    slot_end_at: new Date(Date.parse(String(tuned.server_time)) + slotMs).toISOString(),
} });

interface Options {
    logo?: Wire;
    second?: Wire;
    start?: number;
    slotMs?: number;
    allowed?: Reply;
    markers?: Reply;
    /** The markers of file 43. */
    otherMarkers?: Reply;
    /** Answers the logo image of the first channel. */
    art?: (route: Route) => Promise<void>;
    language?: string;
    /** The watched channel as its later schedule reads answer. */
    refreshed?: ReturnType<typeof item>[];
    /** The Server's decision for the first file. */
    plan?: PlanShape;
    prepare?: (page: Page) => Promise<void>;
}

/** Counts API replies the page has asked for and not finished reading. A reply can leave the Server well before that. */
const countUnread = (page: Page) => page.addInitScript(() => {
    const state = { unread: 0 };
    Object.assign(window, { replies: state });
    const fetch = window.fetch;
    window.fetch = async (...args) => {
        state.unread++;
        let response: Response;
        try { response = await fetch.apply(window, args); }
        catch (error) { state.unread--; throw error; }
        const text = response.text;
        response.text = () => text.call(response).finally(() => { state.unread--; });
        return response;
    };
});
const allRead = (tv: Tv) => tv.eventually(() => tv.page.evaluate(() => (window as unknown as { replies: { unread: number } }).replies.unread === 0), "replies read");

/** Opens the first channel and starts its file. The clock is paused, so only `jump` and `at` move the picture. */
async function watch(options: Options = {}): Promise<Tv> {
    const tv = await openTv(browser, { packaged: true, prepare: async page => { await countUnread(page); await options.prepare?.(page); } });
    await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
    tv.fake.catalog = new FakeCatalog();
    const playback = new FakePlayback(tv.fake);
    if (options.language) {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 39;
        settings.profile().set(APP_LANGUAGE_KEY, options.language);
    }
    if (options.plan) playback.next.push(options.plan);
    await tv.page.route("**/art/logo-*", serve);
    if (options.art) await tv.page.route("**/art/logo-one.svg*", options.art);
    const items = [item("one", options.logo ?? {}), item("two", options.second)];
    const listing = { status: 200, body: { ...page, items } };
    tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["scheduled"] } });
    tv.fake.script("/tv/on-now?limit=100", listing, listing);
    tv.fake.script("/tv/channels", { status: 200, body: { ...fixture("tv_channels_list"), items: items.map(row => row.channel) } });
    for (const row of items) {
        const id = (row.channel as unknown as { id: string }).id;
        const watched = [row, ...(id === "one" ? options.refreshed ?? [] : []), row].map(read => ({ status: 200, body: { ...page, items: [read] } }));
        tv.fake.script(`/tv/on-now?channel_id=${id}&upcoming=5`, ...watched);
    }
    tv.fake.script("/tv/channels/one/tune", airing("one", "42", options.start ?? 0, options.slotMs));
    tv.fake.script(SETTING, options.allowed ?? setting(true));
    tv.fake.script("/markers/files/42", options.markers ?? markers("42"));
    if (options.otherMarkers) tv.fake.script("/markers/files/43", options.otherMarkers);
    await signIn(tv);
    await pauseTvClock(tv);
    await tv.page.locator('[data-focus="live"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "channel:one", "station");
    await tv.page.keyboard.press("Enter");
    await started(tv);
    return tv;
}

async function started(tv: Tv): Promise<void> {
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "prepare");
    await tv.page.evaluate(() => {
        const { avplay } = window.webapis;
        avplay.finishPrepare();
        if (avplay.calls.at(-1)?.startsWith("seekTo")) avplay.finishSeek();
    });
    await tv.eventually(async () => await tv.page.evaluate(() => window.webapis.avplay.state === "PLAYING") && await tv.page.locator(".channel-frame .player").count() === 1 && !tv.pendingReplies, "picture");
}

/** The picture reaches `seconds` of the file. */
const at = (tv: Tv, seconds: number) => tv.page.evaluate(ms => { window.webapis.avplay.listener!.oncurrentplaytime(ms); }, seconds * 1000);
/** The opacity the logo is at or fading to. */
const opacity = (tv: Tv) => tv.page.evaluate(() => {
    const logo = document.querySelector<HTMLImageElement>(".channel-logo");
    return logo ? Number(logo.style.opacity) : undefined;
});
const ready = (tv: Tv) => tv.eventually(() => tv.page.evaluate(() => {
    const logo = document.querySelector<HTMLImageElement>(".channel-logo");
    return !!logo && logo.complete && logo.naturalWidth > 0;
}), "logo image");
/** Lets the controls fade and the logo settle. */
async function settle(tv: Tv): Promise<void> {
    await ready(tv);
    await allRead(tv);
    await tv.jump(120);
}
/** The controls time out, then fade. */
async function controlsGone(tv: Tv): Promise<void> {
    await tv.jump(5000);
    await tv.jump(120);
}
/** Reads the opacity at each second of the file. */
async function seen(tv: Tv, seconds: readonly number[]): Promise<(number | undefined)[]> {
    const found = [];
    for (const second of seconds) { await at(tv, second); found.push(await opacity(tv)); }
    return found;
}
const requests = (tv: Tv, path: string) => tv.fake.requests.filter(request => request.path === path).length;

for (const bundle of ["modern", "lowered"] as const) for (const language of ["en", "ar"]) {
    test(`the channel logo stands in each physical corner under subtitles, ${bundle} ${language}`, async () => {
        for (const [corner, left, top] of [["top_left", 76.8, 38.4], ["top_right", 1651.2, 38.4], ["bottom_left", 76.8, 849.6], ["bottom_right", 1651.2, 849.6]] as const) {
            const white = corner.startsWith("top");
            const tv = await watch({
                language, logo: { corner, every_seconds: 0, style: white ? "white" : "color", opacity_percent: white ? 45 : 60 },
                ...(bundle === "lowered" && { prepare: async page => { await page.addInitScript(() => { Reflect.deleteProperty(Object, "hasOwn"); }); } }),
            });
            try {
                assert.equal(tv.packageReads.includes("js/main-legacy.js"), bundle === "lowered");
                await settle(tv);
                const drawn = await tv.page.locator(".channel-logo").evaluate((logo: HTMLImageElement) => ({
                    box: [logo.offsetLeft, logo.offsetTop, logo.offsetWidth, logo.offsetHeight], opacity: Number(logo.style.opacity),
                    fit: getComputedStyle(logo).objectFit, position: getComputedStyle(logo).objectPosition, filter: logo.style.filter,
                    under: Boolean(logo.compareDocumentPosition(document.querySelector(".player-caption-viewport")!) & Node.DOCUMENT_POSITION_FOLLOWING),
                    direction: document.querySelector(".channel-frame .player")!.getAttribute("dir"), hidden: logo.getAttribute("aria-hidden"), tab: logo.tabIndex,
                }));
                assert.deepEqual(drawn.box, [Math.round(left), Math.round(top), 192, 192], corner);
                assert.equal(drawn.opacity, white ? .45 : .6);
                assert.equal(drawn.fit, "contain");
                assert.equal(drawn.position, `${corner.endsWith("left") ? "0%" : "100%"} ${corner.startsWith("top") ? "0%" : "100%"}`);
                assert.equal(drawn.filter.startsWith("brightness(0) invert(1)"), white);
                assert.equal(drawn.under, true);
                assert.equal(drawn.direction, language === "ar" ? "rtl" : "ltr");
                assert.deepEqual([drawn.hidden, drawn.tab], ["true", -1]);
            } finally { await tv.page.context().close(); }
        }
    });
}

test("the channel logo follows the file position through a pause, a seek and Go to live", async () => {
    const tv = await watch({ start: 1190 });
    try {
        await settle(tv);
        assert.deepEqual(await seen(tv, [1199, 1200, 1219, 1220, 1210]), [0, .6, .6, 0, .6]);
        // The clock alone changes nothing.
        await tv.jump(60000);
        assert.equal(await opacity(tv), .6);
        await tv.remote(19);
        assert.equal(await opacity(tv), 0, "a pause shows the controls");
        await tv.jump(60000);
        await tv.remote(415);
        await controlsGone(tv);
        assert.equal(await opacity(tv), .6, "the picture is where it was");
        await at(tv, 1225);
        assert.equal(await opacity(tv), 0);
        const seek = () => tv.page.evaluate(() => {
            const { avplay } = window.webapis;
            avplay.finishSeek();
            return avplay.positionMs / 1000;
        });
        await tv.remote(412);
        assert.equal(await seek(), 1215);
        await controlsGone(tv);
        assert.equal(await opacity(tv), .6, "back inside the showing");
        await tv.remote(38);
        await tv.page.locator('[data-focus="go-live"]').focus();
        await tv.page.keyboard.press("Enter");
        const live = await seek();
        assert.ok(live > 1300 && live < 1400, String(live));
        await controlsGone(tv);
        assert.deepEqual([await opacity(tv), ...await seen(tv, [1799, 1800])], [0, 0, .6]);
    } finally { await tv.page.context().close(); }
});

test("tuning in shows the channel logo once by the clock", async () => {
    const tv = await watch({ start: 100, logo: { show_on_tune: true }, second: { show_on_tune: true }, slotMs: 60000 });
    try {
        await settle(tv);
        await at(tv, 101);
        assert.equal(await opacity(tv), .6);
        await tv.jump(10000);
        await tv.remote(38);
        assert.equal(await opacity(tv), 0);
        await controlsGone(tv);
        assert.equal(await opacity(tv), .6, "the showing goes on");
        await tv.jump(4880);
        assert.equal(await opacity(tv), 0, "20 seconds after it began");
        // The next program on the channel is the same visit.
        tv.fake.script("/tv/channels/one/tune", airing("one", "43", 100));
        tv.fake.script(SETTING, setting(true));
        tv.fake.script("/markers/files/43", markers("43"));
        await tv.jump(40400);
        await started(tv);
        await settle(tv);
        assert.deepEqual(await seen(tv, [101, 600]), [0, .6]);
        // Another channel and back is a new one.
        tv.fake.script("/tv/channels/two/tune", airing("two", "42", 100));
        tv.fake.script(SETTING, setting(true));
        tv.fake.script("/markers/files/42", markers("42"));
        await tv.remote(427);
        assert.ok(!await opacity(tv), "the channel change takes the logo down");
        await tv.jump(300);
        await started(tv);
        await settle(tv);
        await at(tv, 101);
        assert.equal(await opacity(tv), .6);
        assert.match(await tv.page.locator(".channel-logo").getAttribute("src") ?? "", /logo-two/);
    } finally { await tv.page.context().close(); }
});

test("markers keep the channel logo away without prompts, automatic skips or timeline bands", async () => {
    const tv = await watch({ start: 5, logo: { every_seconds: 0, show_on_tune: true }, markers: markers("42", ["intro", 10, 20], ["recap", 30, 40], ["credits", 50, 60], ["preview", 70, 80]) });
    try {
        await settle(tv);
        assert.deepEqual(await seen(tv, [9, 10, 19, 20, 30, 40, 50, 60, 70, 80]), [.6, 0, 0, .6, 0, .6, 0, .6, 0, .6]);
        await at(tv, 12);
        assert.equal(await tv.page.locator(".player-skip:visible").count(), 0);
        await tv.remote(38);
        await at(tv, 13);
        assert.equal(await tv.page.locator(".player-skip:visible").count(), 0);
        assert.equal(await tv.page.locator(".player-bar-band").count(), 0);
        assert.deepEqual(await tv.page.evaluate(() => window.webapis.avplay.calls.filter(call => call.startsWith("seekTo"))), ["seekTo 5000"], "only the start");
        assert.equal(requests(tv, "/markers/files/42"), 1);
    } finally { await tv.page.context().close(); }
});

test("a logo that does not avoid credits stays over markers and reads none", async () => {
    const tv = await watch({ start: 5, logo: { every_seconds: 0, avoid_credits: false }, markers: markers("42", ["credits", 0, 60]) });
    try {
        await settle(tv);
        await at(tv, 6);
        assert.equal(await opacity(tv), .6);
        assert.equal(requests(tv, "/markers/files/42"), 0);
    } finally { await tv.page.context().close(); }
});

test("the channel logo avoids the markers of the file that plays, not the one the schedule asked for", async () => {
    const tv = await watch({ logo: { every_seconds: 0 }, plan: { effectiveFileId: "43" }, markers: markers("42"), otherMarkers: markers("43", ["credits", 10, 20]) });
    try {
        await settle(tv);
        assert.deepEqual(await seen(tv, [9, 10, 20]), [.6, 0, .6]);
        assert.deepEqual([requests(tv, "/markers/files/43"), requests(tv, "/markers/files/42")], [1, 0]);
    } finally { await tv.page.context().close(); }
});

test("a failed marker read leaves playback and the other logo timing alone", async () => {
    const tv = await watch({ start: 590, markers: problem(404, "not_found", "private") });
    try {
        await settle(tv);
        assert.deepEqual(await seen(tv, [599, 600, 620]), [0, .6, 0]);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PLAYING");
    } finally { await tv.page.context().close(); }
});

test("the channel logo leaves for the controls and the Channels list, moves every three minutes and never takes focus", async () => {
    const tv = await watch({ logo: { every_seconds: 0 } });
    try {
        await settle(tv);
        await at(tv, 1);
        const shift = () => tv.page.locator(".channel-logo").evaluate((logo: HTMLElement) => logo.style.transform);
        const before = await shift();
        assert.equal(await opacity(tv), .6);
        await tv.jump(180000);
        const moved = await shift();
        assert.notEqual(moved, before);
        assert.ok(moved.match(/-?[\d.]+(?=px)/g)!.every(step => [0, 3.84].includes(Math.abs(Number(step)))), moved);
        await tv.remote(38);
        assert.equal(await opacity(tv), 0);
        for (const key of [39, 38, 37, 40, 37]) {
            await tv.remote(key);
            assert.equal(await tv.page.evaluate(() => document.activeElement?.classList.contains("channel-logo")), false);
        }
        await tv.jump(5000);
        assert.equal(await opacity(tv), 0, "the controls are still fading");
        await tv.jump(120);
        assert.equal(await opacity(tv), .6);
        await tv.down(38);
        await tv.jump(500);
        await tv.up(38);
        assert.equal(await tv.page.locator(".channel-drawer").count(), 1);
        assert.equal(await tv.page.locator(".channel-logo").evaluate(logo => getComputedStyle(logo).visibility), "hidden");
        await tv.remote(10009);
        await tv.jump(120);
        assert.equal(await opacity(tv), .6);
        assert.equal(await tv.page.locator(".channel-logo").evaluate(logo => getComputedStyle(logo).visibility), "visible");
    } finally { await tv.page.context().close(); }
});

test("a late logo image or setting draws nothing for the channel left behind", async () => {
    let release: (() => void) | undefined;
    const tv = await watch({ logo: { every_seconds: 0 }, art: async route => { await new Promise<void>(done => { release = done; }); await serve(route).catch(() => undefined); } });
    try {
        await tv.eventually(async () => release !== undefined, "held image");
        const held = tv.fake.hold(SETTING);
        tv.fake.script("/tv/channels/two/tune", airing("two", "43", 0));
        await tv.remote(427);
        assert.equal(await tv.page.locator(".channel-logo").count(), 0);
        await tv.jump(300);
        await started(tv);
        release!();
        held.release();
        await tv.jump(1000);
        await at(tv, 1);
        assert.equal(await tv.page.locator(".channel-logo").count(), 0, "the second channel has no logo");
        assert.equal(requests(tv, SETTING), 1);
    } finally { await tv.page.context().close(); }
});

for (const how of ["suspend", "exit"] as const) test(`${how} removes the channel logo and its pending setting`, async () => {
    const tv = await watch({ logo: { every_seconds: 0 } });
    try {
        await settle(tv);
        await at(tv, 1);
        assert.equal(await opacity(tv), .6);
        if (how === "suspend") await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        else await tv.remote(10009);
        assert.equal(await tv.page.locator(".channel-logo").count(), 0);
        await tv.jump(200000);
        assert.equal(await tv.page.locator(".channel-logo").count(), 0);
    } finally { await tv.page.context().close(); }
});

for (const [name, allowed] of [["off", setting(false)], ["not readable", problem(422, "validation_failed", "Unknown setting")]] as const) test(`no channel logo is read while its setting is ${name}`, async () => {
    let images = 0;
    const tv = await watch({ logo: { every_seconds: 0 }, allowed, art: async route => { images++; await serve(route); } });
    try {
        await at(tv, 1);
        await tv.jump(1000);
        assert.equal(await tv.page.locator(".channel-logo").count(), 0);
        assert.equal(images, 0);
        assert.equal(requests(tv, SETTING), 1);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PLAYING");
    } finally { await tv.page.context().close(); }
});

test("a logo image that is missing or slow never delays the picture or shows a placeholder", async () => {
    const calls: string[][] = [];
    for (const art of [undefined, (route: Route) => route.fulfill({ status: 404 }), () => new Promise<void>(() => undefined)]) {
        const tv = await watch({ logo: art ? { every_seconds: 0 } : { corner: "center" }, ...(art && { art }) });
        try {
            await tv.jump(1000);
            await at(tv, 1);
            assert.ok(!await opacity(tv));
            assert.equal(await tv.page.locator(".channel-card").isVisible(), false);
            calls.push(await tv.page.evaluate(() => window.webapis.avplay.calls.map(call => call.split("?")[0]!.replace(/stream\/.*/, "stream"))));
        } finally { await tv.page.context().close(); }
    }
    assert.deepEqual(calls[1], calls[0]);
    assert.deepEqual(calls[2], calls[0]);
});

test("a logo in the picture stands inside the bars of a 4:3 file and uses the whole player when stretched", async () => {
    const tv = await watch({ logo: { every_seconds: 0 }, plan: { size: { width: 960, height: 720 } } });
    try {
        await settle(tv);
        await at(tv, 1);
        const box = () => tv.page.locator(".channel-logo").evaluate((logo: HTMLElement) => [logo.style.left, logo.style.top, logo.style.width].map(value => Math.round(parseFloat(value) * 10) / 10));
        assert.deepEqual(await box(), [1478.4, 907.2, 144]);
        await tv.page.evaluate(() => { Object.assign(window.webapis.avplay, { setDisplayMethod: () => undefined }); });
        await tv.remote(19);
        await tv.page.locator('[data-focus="playback"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="video-aspect"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.deepEqual(await box(), [1651.2, 849.6, 192]);
        assert.equal(await opacity(tv), 0, "the menu is open");
    } finally { await tv.page.context().close(); }
});

test("a schedule refresh keeps the logo it signs again and replaces one the administrator changed", async () => {
    const again = item("one", { every_seconds: 0 }, { on_screen_logo_url: "/art/logo-one.svg?sig=2" });
    const changed = item("one", { every_seconds: 0, corner: "top_left" }, { on_screen_logo_url: "/art/logo-new.svg?sig=3" });
    const tv = await watch({ logo: { every_seconds: 0 }, slotMs: 36000000, refreshed: [again, changed] });
    try {
        await settle(tv);
        await at(tv, 1);
        const src = async () => (await tv.page.locator(".channel-logo").getAttribute("src"))?.split("/art/")[1];
        const reads = () => requests(tv, "/tv/on-now?channel_id=one&upcoming=5");
        assert.deepEqual([await src(), reads()], ["logo-one.svg?sig=1", 1]);
        const read = await trackReplyBodies(tv, "/tv/on-now", 200);
        for (const [count, expected] of [[2, "logo-one.svg?sig=1"], [3, "logo-new.svg?sig=3"]] as const) {
            await tv.jump(7200000);
            // The reply can leave the Server before the page has read it.
            await tv.eventually(async () => await read() === count - 1, "schedule refresh");
            assert.equal(reads(), count);
            await at(tv, count);
            assert.equal(await src(), expected);
        }
        await settle(tv);
        assert.equal(await opacity(tv), .6);
        assert.equal(await tv.page.locator(".channel-logo").evaluate((logo: HTMLElement) => logo.style.top), "38.4px");
        assert.equal(await tv.page.locator(".channel-logo").count(), 1);
    } finally { await tv.page.context().close(); }
});
