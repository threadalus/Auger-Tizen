// The built package on a TV older than Tizen 8.0: which bundle it loads, that the app works on it, and that it looks the same.
// Desktop Chromium runs both bundles here; what an old engine is missing is taken away first. It is not a Samsung TV.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import type { Browser, Page } from "playwright";
import { lowerCssSource } from "../../scripts/lower-css.ts";
import { APP_LANGUAGE_KEY, CARD_OVERLAYS_KEY, CARD_PRESENTATION_KEY, QUALITY_KEY, SPOILER_IMAGE_KEY, SPOILER_OVERVIEW_KEY } from "../../src/contracts/v2/settings.ts";
import { translate } from "../../src/i18n/translate.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { FakeCalendar } from "../native/support/fakeCalendar.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { ageEngine } from "./support/ageEngine.ts";
import { leavePlayer } from "./support/leavePlayer.ts";
import { selectLibraryMode } from "./support/library.ts";
import { afterPaint, homeDetailsRead, jumpUntil, suiteBrowser, openTv, pauseTvClock, readLive, trackReplyBodies, type Tv } from "./support/tv.ts";

registerSourceCatalogs();

const BACK = 10009, ENTER = 13, KEYBOARD_DONE = 65376, LEFT = 37, RIGHT = 39;
const PACKAGE = new URL("../../dist/wgt/", import.meta.url);
const MODERN = ["boot.js", "js/main.css", "js/main.js"];
const LEGACY = ["boot.js", "js/legacy-dom.js", "js/main-legacy.css", "js/main-legacy.js"];

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function afterFrames(page: Page): Promise<void> {
    await page.evaluate(() => new Promise<void>(done => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done())), 0)));
}

async function openPackage(prepare?: (page: Page) => Promise<void>, catalog = new FakeCatalog()): Promise<{ tv: Tv; playback: FakePlayback; violations: string[] }> {
    const violations: string[] = [];
    const tv = await openTv(browser, { packaged: true, prepare: async page => {
        await page.exposeFunction("reportViolation", (what: string) => { violations.push(what); });
        await page.addInitScript(() => {
            document.addEventListener("securitypolicyviolation", event => {
                (window as unknown as { reportViolation(what: string): void }).reportViolation(`${event.effectiveDirective} ${event.blockedURI}`);
            });
        });
        await prepare?.(page);
    } });
    const playback = new FakePlayback(tv.fake);
    for (const id of ["movie:m0001", "movie:k1"]) { catalog.fileIds.set(id, "42"); playback.items.set(id, ["42"]); }
    tv.fake.catalog = catalog;
    return { tv, playback, violations };
}

async function approveCode(tv: Tv): Promise<void> {
    await tv.page.locator('[data-screen="code"]').waitFor();
    tv.fake.approve([...tv.fake.devices.keys()].pop() ?? "");
    await tv.jump(5000);
    await tv.page.locator('[data-screen="approved"], [data-screen="notice"], [data-screen="profiles"]').first().waitFor();
    if (await tv.screen() === "approved") await tv.jump(1000);
    await tv.page.locator('[data-screen="notice"], [data-screen="profiles"]').first().waitFor();
}

async function signIn(tv: Tv): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await approveCode(tv);
    if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    await homeDetailsRead(tv);
}

const bundleReads = (tv: Tv): string[] => tv.packageReads.filter(path => path === "boot.js" || path.startsWith("js/")).sort();

async function openDetails(tv: Tv): Promise<void> {
    await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="start-over"]').waitFor();
}

async function play(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="start-over"]').click();
    await finishPrepare(tv);
}

async function finishPrepare(tv: Tv): Promise<void> {
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares > 0), "AVPlay preparation");
    await tv.page.evaluate(() => {
        const { avplay } = window.webapis;
        avplay.finishPrepare();
        if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo") === true) avplay.finishSeek();
    });
    await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.state === "PLAYING"), "playback");
    await tv.page.locator(".player-overlay .player-bar").waitFor();
}

async function openSettings(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator(".settings-controls .browse-button").first().waitFor();
}

test("the lowered Arabic Settings rail reaches every enabled row and restores focus after dialogs", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.remainingRows = settings.profileSubtitles = settings.devicePlayback = settings.hdrRows = true;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        await signIn(tv);
        const id = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(id);
        settings.device("p-owner", id).set(QUALITY_KEY, "720p");
        await openSettings(tv);
        await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
        assert.deepEqual(bundleReads(tv), LEGACY);
        assert.equal(await tv.page.locator(".settings").evaluate(node => getComputedStyle(node).direction), "rtl");
        for (const [category, first] of [
            ["general", "remember-profile"], ["appearance", "customize-rows:home"], ["playback", "quality"],
            ["subtitles", "subtitle-language"], ["accountServer", "accounts"], ["supportAbout", "send-diagnostics"],
        ]) {
            if (category !== "general") await tv.remote(40);
            assert.equal(await tv.focused(), category);
            await tv.remote(LEFT);
            assert.equal(await tv.focused(), first);
            const enabled = await tv.page.locator('.settings-pane [data-focus]:not([aria-disabled="true"])').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
            for (const row of enabled.slice(1)) {
                await tv.remote(40);
                assert.equal(await tv.focused(), row);
            }
            if (category === "playback") {
                assert.equal(await tv.focused(), "reset-playback");
                await tv.page.keyboard.press("Enter");
                assert.equal(await tv.focused(), "cancel-playback-reset");
                await tv.remote(LEFT);
                assert.equal(await tv.focused(), "confirm-playback-reset");
                await tv.remote(BACK);
                assert.equal(await tv.focused(), "reset-playback");
                assert.equal(settings.device("p-owner", id).get(QUALITY_KEY), "720p");
            }
            await tv.remote(RIGHT);
            assert.equal(await tv.focused(), category);
            await tv.page.keyboard.press("Enter");
            assert.equal(await tv.focused(), first);
            await tv.remote(BACK);
            assert.equal(await tv.focused(), category);
        }
        await tv.remote(LEFT);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "send-diagnostics-playback");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("without IntersectionObserver, Browse loads each page once and keeps focus during a delayed reply", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        tv.fake.catalog = new FakeCatalog(260);
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"] [data-focus="movie:m0001"]').first().waitFor();
        const start = tv.fake.requests.length;
        const cursors = () => tv.fake.requests.slice(start)
            .filter(request => request.path.split("?")[0] === "/catalog/query")
            .map(request => request.body?.cursor);
        const cards = tv.page.locator(".catalog-grid .browse-card");
        await selectLibraryMode(tv, "Browse");
        await tv.eventually(async () => await cards.count() === 100, "first Browse page");
        await afterFrames(tv.page);
        assert.deepEqual(cursors(), [undefined], "the last rows are still off screen");

        const pageTwo = tv.fake.hold("/catalog/query", true);
        try {
            await cards.last().focus();
            await tv.remote(LEFT);
            await tv.remote(RIGHT);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "held second Browse page");
            await tv.remote(40);
            await afterFrames(tv.page);
            assert.equal(await tv.focused(), "movie:m0100");
            assert.equal(await cards.count(), 100);
            assert.deepEqual(cursors(), [undefined, "cursor-100"]);
        } finally { pageTwo.release(); }
        await tv.eventually(async () => await cards.count() === 200, "second Browse page");
        assert.equal(await tv.focused(), "movie:m0100");
        await tv.page.evaluate(() => {
            const computed = window.getComputedStyle.bind(window);
            window.getComputedStyle = (...args) => new Proxy(computed(...args), {
                get(style, key) {
                    if (key === "scrollMarginTop" || key === "scrollMarginBottom") return undefined;
                    const value = Reflect.get(style, key);
                    return typeof value === "function" ? value.bind(style) : value;
                },
            });
        });
        const focusInView = () => tv.page.locator(".catalog-grid .browse-card:focus").evaluate(card => {
            const bounds = card.closest(".skyline-content")!.getBoundingClientRect();
            const rect = card.getBoundingClientRect();
            return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
        });
        await tv.remote(40);
        assert.equal(await tv.focused(), "movie:m0106");
        await tv.jump(300);
        await afterFrames(tv.page);
        assert.ok(await focusInView(), "the next row scrolls into view without CSS scroll margins");
        await tv.remote(38);
        assert.equal(await tv.focused(), "movie:m0100");
        await tv.jump(300);
        await afterFrames(tv.page);
        assert.ok(await focusInView(), "the previous row scrolls back into view without CSS scroll margins");
        assert.deepEqual(cursors(), [undefined, "cursor-100"]);

        await cards.last().scrollIntoViewIfNeeded();
        await tv.eventually(async () => await cards.count() === 260, "last Browse page");
        await cards.last().scrollIntoViewIfNeeded();
        await afterFrames(tv.page);
        assert.deepEqual(cursors(), [undefined, "cursor-100", "cursor-200"]);
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("without IntersectionObserver, a failed Browse append retries only after the end leaves and returns", async () => {
    const { tv } = await openPackage(ageEngine);
    try {
        const catalog = new FakeCatalog(260);
        tv.fake.catalog = catalog;
        await signIn(tv);
        await tv.page.locator('[data-focus="movies"]').click();
        await selectLibraryMode(tv, "Browse");
        const cards = tv.page.locator(".catalog-grid .browse-card");
        await tv.eventually(async () => await cards.count() === 100, "first Browse page");
        const start = tv.fake.requests.length;
        const cursors = () => tv.fake.requests.slice(start)
            .filter(request => request.path.split("?")[0] === "/catalog/query")
            .map(request => request.body?.cursor);
        catalog.failNext("/catalog/query", problem(422, "validation_failed", "Could not read next page"));
        await cards.last().focus();
        await tv.eventually(async () => cursors().length === 1, "the failed append");
        await afterFrames(tv.page);
        assert.deepEqual(cursors(), ["cursor-100"], "no retry while the end stays on screen");
        await cards.first().focus();
        await afterFrames(tv.page);
        assert.deepEqual(cursors(), ["cursor-100"], "leaving alone does not retry");
        await cards.last().focus();
        await tv.eventually(async () => await cards.count() === 200, "the legacy retry appended one page");
        assert.deepEqual(cursors(), ["cursor-100", "cursor-100"]);
    } finally { await tv.page.context().close(); }
});

test("a Tizen 8.0 TV loads only the bundle made for it", async () => {
    const { tv, violations } = await openPackage();
    try {
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), MODERN);
        assert.equal(await tv.page.locator('[class*="tz-"]').count(), 0, "none of the older TVs' marks");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered bundle keeps Profile editor settings rows aligned", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        await signIn(tv);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="switch-profile"]').click();
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowLeft");
        await tv.page.locator('[data-focus="manage-profiles"]').click();
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await tv.page.locator('[data-screen="profile-create"]').waitFor();
        assert.deepEqual(bundleReads(tv), LEGACY);
        const layout = await tv.page.locator('[data-focus="edit-requests"]').evaluate(node => {
            const row = node.getBoundingClientRect();
            const title = node.querySelector<HTMLElement>(".settings-row-title")!.getBoundingClientRect();
            const help = node.querySelector<HTMLElement>(".profile-create-switch-detail")!.getBoundingClientRect();
            const indicator = node.querySelector<HTMLElement>(".settings-switch")!.getBoundingClientRect();
            const style = getComputedStyle(node);
            return { display: style.display, textCenter: (title.top + help.bottom) / 2, gap: help.top - title.bottom,
                switchCenter: indicator.top + indicator.height / 2, switchRight: indicator.right,
                expectedRight: row.right - Number.parseFloat(style.paddingRight) };
        });
        assert.equal(layout.display, "flex");
        assert.equal(layout.gap, 4);
        assert.ok(Math.abs(layout.textCenter - layout.switchCenter) < 1, JSON.stringify(layout));
        assert.ok(Math.abs(layout.switchRight - layout.expectedRight) < 1, JSON.stringify(layout));
        await tv.page.locator('[data-focus="edit-quality"]').click();
        assert.equal(await tv.focused(), "quality:1080p");
        await tv.page.keyboard.press("ArrowDown");
        const other = tv.page.locator('[role="radio"][aria-checked="false"]:focus');
        assert.deepEqual(await other.evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]),
            ["rgb(244, 244, 247)", "rgb(6, 6, 8)"]);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "edit-quality");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered Arabic Profile editor lists and removes Allowed titles for an age limit", async () => {
    const tv = await openTv(browser, { packaged: true, locale: "ar", prepare: ageEngine });
    try {
        const items = tv.fake.profiles.items;
        assert.ok(Array.isArray(items));
        tv.fake.profiles.items = [items[0], { ...items[1], max_advisory_age: 10 }];
        const path = "/profiles/p-kid/allowed-titles";
        tv.fake.script("/capabilities/title-allowances", { status: 200, body: { state: "available", allowed: true } });
        tv.fake.script(path + "?limit=50", { status: 200, body: {
            items: [{ content_id: "series:s1", type: "series", title: "Silo" }], page: { has_more: false },
        } }, { status: 200, body: { items: [], page: { has_more: false } } });
        tv.fake.script(path + "/series%3As1", { status: 204 });
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.locator('[data-focus="connect"]').click();
        await approveCode(tv);
        if (await tv.screen() === "notice") await tv.page.locator('[data-focus="continue"]').click();
        await tv.page.locator('[data-focus="manage-profiles"]').click();
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await tv.page.getByRole("button", { name: translate("web.profiles.allowedTitles.heading", {}, "ar") }).click();
        assert.deepEqual(bundleReads(tv), LEGACY);
        const title = tv.page.locator('[data-focus="allowed:series:s1"]');
        assert.deepEqual(await title.evaluate(row => [
            getComputedStyle(row).direction,
            row.querySelector(".settings-row-title")!.getBoundingClientRect().left > row.querySelector('[aria-hidden="true"]')!.getBoundingClientRect().right,
        ]), ["rtl", true]);
        assert.equal(await tv.focused(), "allowed:series:s1");
        await tv.page.keyboard.press("Enter");
        await tv.page.getByText(translate("web.profiles.allowedTitles.none", {}, "ar")).waitFor();
        assert.equal(await tv.focused(), "allowed-done");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "edit-allowed-titles");
        assert.deepEqual(tv.fake.paths().filter(p => p.includes("allowed-titles")), [
            "GET " + path + "?limit=50", "DELETE " + path + "/series%3As1", "GET " + path + "?limit=50",
        ]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

async function checkPlayerMenu(page: Page, width: number): Promise<void> {
    const rect = await page.locator(".player-menu").evaluate(node => node.getBoundingClientRect());
    assert.deepEqual([rect.width, rect.right, rect.bottom], [width, 1840, 754]);
    assert.ok(rect.top >= 0 && rect.height > 0);
}

test("Catch Up opens from the packaged app on an older TV", async () => {
    const { tv } = await openPackage(ageEngine);
    try {
        await signIn(tv);
        const root = "/watch/movie%3Am0001";
        const capability = { status: 200, body: { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true } };
        // The title page reads it first, then the player.
        tv.fake.script("/capabilities/watch-companion", capability, capability);
        tv.fake.script(`${root}/companion?file_id=42&app_language=en`, { status: 200, body: { chip_hidden: false, earlier_available: false, previously: { state: "empty" }, last_season: { state: "empty" } } });
        await openDetails(tv);
        await play(tv);
        const button = tv.page.locator('[data-focus="companion"]');
        await button.waitFor({ state: "visible" });
        const lines = { state: "ready", fallback: false, lines: [{ text: "Run.", start_seconds: 0, end_seconds: 1 }] };
        await tv.page.route("**/dialogue/lines?**", route => route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(lines) }));
        await button.click();
        await tv.page.locator('[data-focus="companion-line-0"]').waitFor();
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PAUSED");
        const layout = await tv.page.evaluate(() => {
            const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            const panel = box(".companion"), row = box(".companion-line"), label = box(".companion-line .companion-label"), text = box(".companion-line .companion-text"), first = box('[data-focus="companion-tab-so_far"]'), second = box('[data-focus="companion-tab-just_said"]');
            return { width: panel.width, height: panel.height, inside: row.left >= panel.left && row.right <= panel.right && row.bottom <= panel.bottom, columns: label.right <= text.left, pillGap: second.left - first.right };
        });
        assert.deepEqual(layout, { width: 1040, height: 676, inside: true, columns: true, pillGap: 8 });
        await tv.remote(BACK);
        assert.equal(await tv.page.locator(".companion").count(), 0);
        assert.equal(await tv.focused(), "companion");
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PLAYING");
    } finally {
        await tv.page.context().close();
    }
});

test("Catch Me Up opens from the packaged title page on an older TV", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        await signIn(tv);
        await tv.page.route("**/api/v2/capabilities/watch-companion", route => route.fulfill({ json: { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true } }));
        const soFar = { state: "ready", language: "fr", translation: { state: "ready", language: "en" }, up_to_seconds: 1200, exact: true, events: [{ text: "They ran for the boat.", line: { text: "Run.", start_seconds: 95 } }] };
        await tv.page.route("**/api/v2/watch/movie%3Am0001/companion?**", route => route.fulfill({ json: {
            target: { content_id: "movie:m0001", file_id: "42", resume_seconds: 1200, catch_up_suggested: true }, chip_hidden: false, earlier_available: false,
            previously: { state: "empty" }, last_season: { state: "empty" },
            so_far: route.request().url().includes("original=true") ? { ...soFar, translation: undefined, events: [{ text: "Ils ont couru." }] } : soFar,
        } }));
        await openDetails(tv);
        const row = tv.page.locator('[data-focus="catch-me-up"]');
        await tv.jump(400);
        await tv.page.locator('[data-focus="more"]').click();
        await row.click();
        await tv.eventually(async () => { if (await tv.page.locator(".catch-me-up").count() > 0) return true; await tv.jump(30); return false; }, "the panel");
        assert.equal(await tv.focused(), "stop:current");
        const layout = await tv.page.evaluate(() => {
            const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            const panel = box(".catch-me-up"), side = box(".catch-me-up-side"), rows = box(".catch-me-up-rows"), mark = box(".catch-me-up-mark"), stop = box(".catch-me-up-row"), from = box(".companion-original-from"), show = box(".companion-original-switch");
            return { panel: [panel.left, panel.top, panel.width, panel.height], columnGap: rows.left - side.right, markGap: stop.left - mark.right, middle: Math.abs((stop.top + box(".companion-original").bottom) / 2 - (rows.top + rows.bottom) / 2) < 12, translationGap: Math.round(show.left - from.right) };
        });
        assert.deepEqual(layout, { panel: [232, 200, 1456, 680], columnGap: 48, markGap: 26, middle: true, translationGap: 20 });
        await tv.remote(40);
        assert.equal(await tv.focused(), "original");
        await tv.page.locator('[data-focus="original"]').click();
        await tv.page.getByText("Ils ont couru.").waitFor();
        await tv.remote(37);
        assert.equal(await tv.focused(), "catch-me-up-play");
        await tv.remote(BACK);
        assert.equal(await tv.page.locator(".catch-me-up").count(), 0);
        assert.equal(await tv.focused(), "more");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an older TV loads only the lowered bundle and signs in, opens Details and Settings, and plays", async () => {
    const { tv, playback, violations } = await openPackage(ageEngine);
    try {
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        assert.deepEqual(await tv.page.evaluate(() => {
            const url = new URL("https://example.test/");
            url.searchParams.set("page", "2");
            const box = new DOMRect(10, 20, 30, 40);
            const token = document.createElement("span").classList;
            token.add("open");
            token.replace("open", "leaving");
            const intersects = Object.getOwnPropertyDescriptor(IntersectionObserverEntry.prototype, "isIntersecting")!.get!;
            return [box.left, box.top, box.right, box.bottom, token.value, intersects.call({ intersectionRatio: 0 }), intersects.call({ intersectionRatio: 0.5 }),
                url.search, new URLSearchParams({ limit: "5" }).toString(), Reflect.construct(URLSearchParams, [null]).toString(),
                new Intl.PluralRules("ar").select(3), "1".padEnd(3, "0"),
                new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).formatToParts(0).map(p => p.value).join("")];
        }), [10, 20, 40, 60, "leaving", false, true, "?page=2", "limit=5", "null=", "few", "100", "Jan 1, 1970"]);
        assert.equal(await tv.page.evaluate(async () => {
            const abort = new AbortController();
            const answer = await window.fetch("index.html", { signal: abort.signal });
            abort.abort();
            return answer.text().then(() => "read", () => "ended");
        }), "ended", "a request can still time out once its headers are here");
        assert.equal(await tv.page.evaluate(() => new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(0)), "Jan 1, 1970");
        assert.deepEqual(await tv.page.evaluate(async () => {
            const canvas = new OffscreenCanvas(4, 3);
            canvas.getContext("2d")!.fillRect(0, 0, 4, 3);
            return [canvas.width, canvas.height, (await canvas.convertToBlob({ type: "image/webp", quality: 0.9 })).type];
        }), [4, 3, "image/webp"], "Performance Mode can shrink artwork");
        await openDetails(tv);
        assert.notEqual(await tv.page.locator('[class*="tz-has-"]').count(), 0, "the page script stands in for :has()");
        await play(tv);
        await tv.remote(BACK);
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1);
        await tv.remote(ENTER);
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await tv.focused(), "pause");
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PLAYING");
        assert.equal(await tv.page.locator(".player-bar-preview").count(), 0);
        for (const name of ["Audio", "Subtitles", "Playback"]) {
            await tv.page.getByRole("button", { name, exact: true }).click();
            assert.equal(await tv.page.locator(".player-menu [data-focus]:focus").count(), 1);
            await checkPlayerMenu(tv.page, 570);
            assert.equal(await tv.page.locator(".player-bar").isVisible(), true);
            await tv.remote(BACK);
            assert.equal(await tv.focused(), name.toLowerCase());
        }
        await tv.remote(BACK);
        // The fake snapshots Details on receipt. Let it save Stop before reading the new position.
        assert.equal(playback.sessions.size, 1);
        const [session] = playback.sessions.values();
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", async route => {
            await tv.eventually(async () => session?.receipt !== undefined, "saved playback position");
            await route.fallback();
        }, { times: 1 });
        await tv.remote(BACK);
        await tv.page.locator('[data-focus="play"]').waitFor();
        assert.equal(await tv.focused(), "play");
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        await openSettings(tv);
        await afterPaint(tv);
        assert.equal(await tv.page.evaluate(() => {
            const button = document.querySelector<HTMLElement>(".settings-signout");
            if (button === null) throw new Error("no Sign Out");
            const fresh = button.cloneNode(true) as HTMLElement;
            fresh.querySelector(".tz-bt")?.classList.remove("tz-bt");
            button.replaceWith(fresh);
            // The page script acts at once when nothing has changed for a while.
            const now = Date.now;
            Date.now = () => now() + 1000;
            fresh.focus();
            Date.now = now;
            return Promise.resolve().then(() => fresh.querySelectorAll(".tz-bt").length);
        }), 1, "text keeps its gap when focus moves in the same turn as the render");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

function configureIntro(tv: Tv, mode: "ask" | "always"): FakeSettings {
    const settings = new FakeSettings(tv.fake);
    settings.remainingRows = true;
    settings.overrides.set("playback.intro_skip_mode", mode);
    tv.fake.script("/markers/files/42", { status: 200, body: { file_id: "42", marker_segments: [{ kind: "intro", start_seconds: 20, end_seconds: 60 }] } });
    return settings;
}

async function reachIntro(tv: Tv, mode: "ask" | "always"): Promise<void> {
    await tv.page.locator(".player-bar-band-intro").waitFor();
    assert.deepEqual(tv.fake.paths().filter(path => path.startsWith("GET /markers/")), ["GET /markers/files/42"]);
    await pauseTvClock(tv);
    await tv.page.evaluate(() => window.webapis.avplay.tick(25000));
    if (mode === "always") {
        assert.ok(await tv.page.evaluate(() => window.webapis.avplay.calls.includes("seekTo 60000")));
        await tv.page.evaluate(() => { window.webapis.avplay.finishSeek(); window.webapis.avplay.tick(60000); });
    }
}

for (const [bundle, prepare] of [["modern", undefined], ["legacy", ageEngine]] as const) {
    for (const [language, series, mode] of [
        ["ar", "Harbor Lights", "ask"], ["ar", "Harbor Lights", "always"],
        ["ar", "مسلسل", "ask"], ["en", "Harbor Lights", "ask"],
    ] as const) {
        test(`${bundle} player keeps ${series} clear of focused ${mode === "ask" ? "Skip Intro" : "Watch Intro"} in ${language}`, async () => {
            const catalog = new FakeCatalog();
            catalog.add({ ...catalog.titles.get("series:s1")!, title: series });
            catalog.fileIds.set("episode:s1e12", "42");
            const { tv, playback } = await openPackage(prepare, catalog);
            try {
                playback.items.set("episode:s1e12", ["42"]);
                const settings = configureIntro(tv, mode);
                settings.revision = 28;
                settings.profile().set(APP_LANGUAGE_KEY, language);
                await signIn(tv);
                assert.deepEqual(bundleReads(tv), prepare ? LEGACY : MODERN);
                await tv.page.locator('.skyline-continue[data-focus="episode:s1e12"]').focus();
                await tv.remote(415);
                await finishPrepare(tv);
                await reachIntro(tv, mode);
                const button = tv.page.locator(".player-skip-intro");
                await button.focus();
                assert.equal(await tv.focused(), "skip");
                const label = mode === "ask" ? "introSkip.pill.skip" : "introSkip.pill.undo";
                assert.equal(await button.locator(".player-skip-label").textContent(), translate(label, undefined, language));
                const layout = await button.evaluate(async prompt => {
                    await document.fonts.ready;
                    for (const transition of prompt.getAnimations()) transition.finish();
                    const footer = document.querySelector(".player-overlay:not(.player-overlay-hidden) .player-footer")!;
                    const line = footer.querySelector(".player-series")!;
                    const range = document.createRange();
                    const text = (node: Element) => {
                        range.selectNodeContents(node);
                        return range.getBoundingClientRect().toJSON() as DOMRect;
                    };
                    const letter = (index: number) => {
                        range.setStart(line.firstChild!, index);
                        range.setEnd(line.firstChild!, index + 1);
                        return range.getBoundingClientRect().left;
                    };
                    return {
                        name: line.textContent, bidi: getComputedStyle(line).unicodeBidi,
                        first: letter(0), last: letter(line.textContent!.length - 1),
                        series: text(line), title: text(footer.querySelector(".player-title")!),
                        footer: footer.getBoundingClientRect().toJSON() as DOMRect,
                        prompt: prompt.getBoundingClientRect().toJSON() as DOMRect,
                    };
                });
                assert.equal(layout.name, series);
                assert.equal(layout.bidi, "plaintext");
                if (series === "Harbor Lights") assert.ok(layout.first < layout.last);
                const rtl = language === "ar";
                const edge = rtl ? "right" : "left";
                assert.ok(Math.abs(layout.series[edge] - layout.footer[edge]) <= 1, `series ${edge} ${layout.series[edge]}, footer ${layout.footer[edge]}`);
                assert.ok(Math.abs(layout.prompt.height - 72 * 1.06) < 0.1, "the focused button has finished scaling");
                assert.ok(rtl ? layout.prompt.right < 960 : layout.prompt.left > 960);
                for (const line of [layout.series, layout.title]) {
                    assert.ok(line.width > 0);
                    assert.ok(rtl ? line.left > layout.prompt.right : line.right < layout.prompt.left);
                }
            } finally { await tv.page.context().close(); }
        });
    }

    for (const order of ["completed", "held", "held on More"] as const) {
        test(`${bundle} bundle refreshes Details when Stop finishes after the return read (${order})`, async () => {
            const held = order !== "completed";
            const moveFocus = order !== "held";
            const { tv, playback, violations } = await openPackage(prepare);
            let releaseStop!: () => void;
            const gate = new Promise<void>(resolve => { releaseStop = resolve; });
            const item = "/catalog/items/movie%3Am0001";
            try {
                await signIn(tv);
                assert.deepEqual(bundleReads(tv), prepare ? LEGACY : MODERN);
                await openDetails(tv);
                await play(tv);
                await tv.eventually(async () => tv.pendingReplies === 0, "player metadata delivered");
                assert.equal(playback.sessions.size, 1);
                const [id] = playback.sessions.keys();
                assert.ok(id);
                const stop = `/playback/${id}`;
                // The fake saves progress on receipt, before it holds a reply.
                await tv.page.route(`**/api/v2${stop}`, async route => {
                    await gate;
                    await route.fallback();
                }, { times: 1 });
                const first = tv.fake.requests.length;
                const stale = held ? tv.fake.hold(item, true) : undefined;
                try {
                    await leavePlayer(tv);
                    await tv.page.getByRole("button", { name: "Resume 20:00", exact: true }).waitFor();
                    await tv.eventually(async () => held ? tv.fake.heldReplies === 1
                        : tv.fake.requests.slice(first).some(r => r.path.split("?")[0] === `${item}/collections`), "return read before Stop");
                    assert.equal(playback.session(id).receipt, undefined);
                    assert.equal(await tv.focused(), "start-over");
                    if (moveFocus) await tv.page.locator('[data-focus="more"]').focus();
                    releaseStop();
                    // The legacy body-abort shim creates a URL-less Response. The new GET proves the player consumed Stop.
                    await tv.eventually(async () => tv.fake.requests.slice(first).filter(r => r.method === "GET" && r.path.split("?")[0] === item).length === 2, "post-Stop Details read");
                    assert.ok(playback.session(id).receipt);
                    await tv.page.getByRole("button", { name: "Play", exact: true }).waitFor();
                } finally { stale?.release(); }
                await tv.eventually(async () => tv.pendingReplies === 0 && tv.fake.heldReplies === 0, "late return reply delivered");
                await afterPaint(tv);
                assert.equal(await tv.focused(), moveFocus ? "more" : "play");
                assert.equal(await tv.page.locator('[data-focus="resume"], [data-focus="start-over"]').count(), 0);
                assert.deepEqual(tv.fake.requests.slice(first).filter(r => r.path === stop || r.path.split("?")[0] === item).map(r => r.method), ["GET", "DELETE", "GET"]);
                await tv.remote(BACK);
                await tv.page.locator('.browse-card:not(.skyline-continue)[data-focus="movie:m0001"]').first().click();
                await tv.page.getByRole("button", { name: "Play", exact: true }).waitFor();
                assert.deepEqual(violations, []);
                assert.deepEqual(tv.console, []);
            } finally {
                releaseStop();
                await tv.page.context().close();
            }
        });
    }

    for (const direction of ["ltr", "rtl"] as const) {
        test(`${bundle} resumes a movie with one Select after an early stop in ${direction} (#1360)`, async () => {
            const { tv, violations } = await openPackage(prepare);
            try {
                const settings = new FakeSettings(tv.fake);
                settings.revision = 33;
                if (direction === "rtl") settings.profile().set(APP_LANGUAGE_KEY, "ar");
                await signIn(tv);
                assert.deepEqual(bundleReads(tv), prepare ? LEGACY : MODERN);
                await openDetails(tv);
                await play(tv);
                await tv.page.evaluate(() => {
                    window.webapis.avplay.tick(600000);
                    window.webapis.avplay.listener?.onstreamcompleted();
                });
                const card = tv.page.locator(".player-next-up");
                await card.locator('[data-focus="keep-watching"]').waitFor();
                assert.equal(await card.evaluate(node => getComputedStyle(node).direction), direction);
                assert.equal(await tv.focused(), "keep-watching");
                const notice = tv.page.locator(".player-alert-notice");
                assert.equal(await notice.isVisible(), true);
                const language = direction === "rtl" ? "ar" : "en";
                assert.equal(await notice.locator(".player-alert-title").innerText(), translate("player.notice.connectionLostTitle", undefined, language));
                assert.equal(await notice.locator(".player-alert-detail").innerText(), translate("player.notice.connectionLostBeforeEnd", undefined, language));
                await tv.remote(ENTER);
                await tv.eventually(() => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares > 0), "resume preparation");
                const starts = tv.fake.requests.filter(request => request.path === "/playback/start");
                assert.equal(starts.length, 2);
                assert.equal(starts[1]?.body?.file_id, "42");
                assert.equal(starts[1]?.body?.start_position, 600);
                assert.equal(await notice.isHidden(), true);
                assert.deepEqual(violations, []);
                assert.deepEqual(tv.console, []);
            } finally { await tv.page.context().close(); }
        });

        test(`${bundle} profile picker centers a single row in ${direction}`, async () => {
            const { tv } = await openPackage(prepare);
            try {
                if (bundle === "legacy") {
                    await tv.page.route("**/js/main-legacy.css", route => route.fulfill({ contentType: "text/css", body: noGridCss() }));
                    await tv.page.reload();
                }
                const settings = new FakeSettings(tv.fake);
                if (direction === "rtl") settings.profile().set(APP_LANGUAGE_KEY, "ar");
                const items = fixture("list_profiles_ok").items;
                const owner = Array.isArray(items) ? items[0] : undefined;
                if (typeof owner !== "object" || owner === null) throw new Error("the fixture has no profile");
                tv.fake.profiles = {
                    ...tv.fake.profiles,
                    items: Array.from({ length: 5 }, (_, index) => ({ ...owner, id: `single-${index}`, name: `Profile ${index}`, has_pin: false, is_primary: false })),
                };
                await tv.page.fill("#signin-address", "silo.example.test");
                await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
                await approveCode(tv);
                if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
                await tv.page.locator('[data-screen="profiles"]').waitFor();
                await tv.page.evaluate(dir => { document.documentElement.dir = dir; document.body.dir = dir; }, direction);
                const layout = await tv.page.evaluate(() => {
                    const grid = document.querySelector<HTMLElement>(".profile-grid")!;
                    const tiles = [...grid.querySelectorAll<HTMLElement>(".profile-tile")].map(tile => tile.getBoundingClientRect());
                    return { className: grid.className, center: (Math.min(...tiles.map(tile => tile.left)) + Math.max(...tiles.map(tile => tile.right))) / 2 };
                });
                assert.equal(layout.className.includes("profile-grid-multirow"), false);
                assert.ok(Math.abs(layout.center - 960) < 1, `single row center is ${layout.center}`);
            } finally { await tv.page.context().close(); }
        });
    }
}

for (const older of [false, true]) test(`number buttons open a PIN Profile on the ${older ? "lowered" : "modern"} bundle`, async () => {
    const { tv } = await openPackage(older ? ageEngine : undefined);
    try {
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
        await approveCode(tv);
        if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
        await tv.page.locator('[data-focus="profile:p-kid"]').click();
        await tv.page.locator('[data-screen="pin"]').waitFor();
        for (const code of [50, 52, 54, 56]) await tv.remote(code);
        await tv.page.locator('[data-focus="ask-every-launch"]').waitFor();
        assert.deepEqual(tv.fake.requests.filter(request => request.path === "/profiles/p-kid/verify-pin").map(request => request.body), [{ pin: "2468" }]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const [mode, label] of [["ask", "Skip Intro"], ["always", "Watch Intro"]] as const) {
    test(`the lowered player clips the five-second ${label} fill to the rounded track`, async () => {
        const { tv } = await openPackage(ageEngine);
        try {
            configureIntro(tv, mode);
            await signIn(tv);
            assert.deepEqual(bundleReads(tv), LEGACY);
            await openDetails(tv);
            await play(tv);
            await reachIntro(tv, mode);
            const button = tv.page.getByRole("button", { name: label });
            const clipTrack = button.locator(".player-skip-track");
            await button.focus();
            assert.equal(await tv.focused(), "skip");
            const clip = await clipTrack.evaluate(track => {
                const fill = track.querySelector(".player-skip-fill")!;
                const animation = fill.getAnimations()[0]!;
                animation.pause();
                animation.currentTime = 2500;
                const { overflow, borderRadius, transform } = getComputedStyle(track);
                const box = track.getBoundingClientRect();
                const progress = fill.getBoundingClientRect();
                return {
                    duration: animation.effect!.getTiming().duration,
                    start: progress.left - box.left, fraction: progress.width / box.width,
                    overflow, borderRadius, transform,
                };
            });
            assert.equal(clip.duration, 5000);
            assert.equal(clip.start, 0);
            assert.ok(Math.abs(clip.fraction - 0.5) < 0.001);
            assert.equal(clip.overflow, "hidden");
            assert.equal(clip.borderRadius, "36px");
            // Chromium 56 paints the scaled fill past the rounded corners unless the track itself is transformed.
            assert.notEqual(clip.transform, "none");
            await tv.remote(40);
            assert.equal(await tv.focused(), "pause");
            assert.notEqual(await clipTrack.evaluate(node => getComputedStyle(node).transform), "none");
        } finally { await tv.page.context().close(); }
    });
}

for (const older of [false, true]) test(`positioned subtitles in the ${older ? "lowered" : "modern"} bundle keep the sign on the picture and dialogue at the Profile inset`, async () => {
    const catalog = new FakeCatalog();
    const { tv, playback, violations } = await openPackage(older ? ageEngine : undefined, catalog);
    catalog.watchOverrides.set("movie:m0001", { effective_subtitle_track_signature: playback.file("42").inventory[1] });
    const settings = new FakeSettings(tv.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.remainingRows = true;
    settings.profile().set("playback.subtitle_appearance", { fontFamily: "monospace", fontSize: "xxlarge", position: "lower-third", fontColor: "#ff8000", backgroundColor: "#0080ff" });
    settings.profile().set("playback.subtitle_brightness", { sdr: 50 });
    playback.next.push({ size: { width: 2390, height: 1000 }, subtitle: 1, subtitleArtifact: { url: `${tv.fake.origin}/api/v2/captions?token=sign`, format: "vtt", timing_origin_seconds: 0 } });
    tv.fake.script("/captions?token=sign", { status: 200, text: [
        "WEBVTT", "", "00:00.000 --> 02:00:00.000 line:10% position:25% align:start", "&lt;img src=x&gt;",
        "", "00:00.000 --> 02:00:00.000", "Dialogue",
    ].join("\n") });
    try {
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), older ? LEGACY : MODERN);
        await openDetails(tv);
        await play(tv);
        const dialogue = tv.page.locator(".player-captions");
        await tv.eventually(async () => (await dialogue.textContent())?.includes("Dialogue") === true, "sidecar loaded");
        assert.equal(await dialogue.textContent(), "Dialogue");
        const raised = (await dialogue.boundingBox())!;
        assert.equal(Math.round(raised.y + raised.height), 770);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "player");
        const box = (await dialogue.boundingBox())!;
        assert.equal(Math.round(box.y + box.height), 788);
        const sign = tv.page.locator(".player-caption-viewport").getByText("<img src=x>", { exact: true });
        assert.equal(await sign.count(), 1);
        assert.equal(await sign.locator("img").count(), 0);
        const rect = (await sign.boundingBox())!;
        assert.equal(rect.x, 480);
        assert.equal(Math.round(rect.y), 219, "10% into the 803px high picture");
        const style = await sign.evaluate(node => {
            const { fontFamily, fontSize, color, backgroundColor } = getComputedStyle(node);
            return [fontFamily, Math.round(parseFloat(fontSize)), color, backgroundColor];
        });
        assert.deepEqual(style, ["monospace, sans-serif", 65, "rgb(128, 64, 0)", "rgba(0, 64, 128, 0.75)"]);
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
async function openCaptionedMovie() {
    const catalog = new FakeCatalog();
    const { tv, playback, violations } = await openPackage(ageEngine, catalog);
    catalog.watchOverrides.set("movie:m0001", { effective_subtitle_track_signature: playback.file("42").inventory[1] });
    playback.next.push({ subtitle: 1, subtitleArtifact: { url: `${tv.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    tv.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:00:00.000 --> 02:00:00.000\nHello" });
    return { tv, violations };
}

test("the lowered bundle edits brightness on a visible cue and returns focus to the active range", async () => {
    const { tv, violations } = await openCaptionedMovie();
    const key = "playback.subtitle_brightness";
    const settings = new FakeSettings(tv.fake);
    settings.revision = 32;
    settings.subtitleBrightness = true;
    settings.profile().set(key, { sdr: 63, hdr: 30, dolbyVision: 81 });
    try {
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        await openDetails(tv);
        await play(tv);
        const caption = tv.page.locator(".player-captions span");
        const color = () => caption.evaluate(node => getComputedStyle(node).color);
        await tv.eventually(async () => await color() === "rgb(161, 161, 161)", "63% SDR cue");
        assert.equal(await caption.innerText(), "Hello");
        await tv.page.getByRole("button", { name: "Subtitles", exact: true }).click();
        const button = tv.page.locator('[data-focus="subtitle-brightness"]');
        assert.equal(await button.count(), 1);
        assert.equal(await tv.page.locator('[data-focus="subtitle-device"]').getAttribute("aria-pressed"), "false");
        assert.equal(await button.locator(".player-choice-detail").textContent(), "SDR · 63%");
        await button.focus();
        await tv.remote(13);
        assert.deepEqual(await tv.page.locator(".player-appearance-dialog .player-setting-label").allTextContents(), ["SDR Brightness", "HDR Brightness", "Only on this TV"]);
        const focus = () => tv.page.evaluate(() => document.activeElement?.getAttribute("data-focus"));
        assert.equal(await focus(), "subtitle-brightness:sdr");
        await checkPlayerMenu(tv.page, 720);
        await tv.remote(13);
        assert.equal(await focus(), "subtitle-picker:63");
        await checkPlayerMenu(tv.page, 620);
        assert.equal(await tv.page.locator(".player-appearance-dialog").isVisible(), true);
        assert.equal(await tv.page.locator(".player-appearance-dialog button:not(:disabled)").count(), 0, "covered buttons are disabled for TVs without inert");
        await tv.page.locator(".player-appearance-dialog button").first().evaluate(node => (node as HTMLElement).focus());
        assert.equal(await focus(), "subtitle-picker:63", "the covered dialog cannot take focus even without inert");
        assert.deepEqual(await tv.page.locator('[data-focus^="subtitle-picker:"]').evaluateAll(rows => rows.map(row => row.getAttribute("data-focus"))),
            [10, 20, 30, 40, 50, 60, 63, 70, 80, 90, 100].map(value => "subtitle-picker:" + value));
        await tv.remote(38);
        await tv.remote(13);
        await tv.eventually(async () => await color() === "rgb(153, 153, 153)", "60% SDR cue");
        assert.equal(await focus(), "subtitle-brightness:sdr");
        assert.deepEqual(settings.profile().get(key), { sdr: 60, hdr: 30, dolbyVision: 81 });
        await tv.remote(BACK);
        assert.equal(await focus(), "subtitle-brightness");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered player completes a style-only override and retries the same switch after a partial save", async () => {
    const { tv, violations } = await openCaptionedMovie();
    const settings = new FakeSettings(tv.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    const appearance = "playback.subtitle_appearance", timing = "player.subtitle_sync_ms", brightness = "playback.subtitle_brightness";
    settings.profile().set(appearance, { fontSize: "large" });
    settings.profile().set(timing, 0);
    settings.profile().set(brightness, { sdr: 63, hdr: 30, dolbyVision: 81 });
    try {
        await signIn(tv);
        const id = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(id);
        const device = settings.device("p-owner", id);
        device.set(appearance, { fontSize: "small" });
        await openDetails(tv);
        await play(tv);
        const cue = tv.page.locator(".player-captions span");
        const color = () => cue.evaluate(node => getComputedStyle(node).color);
        await tv.eventually(async () => await color() === "rgb(161, 161, 161)", "inherited 63% SDR cue");
        await tv.page.getByRole("button", { name: "Subtitles", exact: true }).click();
        const toggle = tv.page.locator('[data-focus="subtitle-device"]');
        assert.equal(await toggle.getAttribute("aria-pressed"), "true");
        assert.deepEqual([...device], [[appearance, { fontSize: "small" }]], "starting playback does not seed missing rows");
        await tv.page.locator('[data-focus="subtitle-brightness"]').focus();
        await tv.remote(13);
        await tv.remote(13);
        await tv.remote(38);
        await tv.remote(13);
        await tv.eventually(async () => await color() === "rgb(153, 153, 153)", "local 60% SDR cue");
        assert.deepEqual(device.get(brightness), { sdr: 60, hdr: 30, dolbyVision: 81 });
        assert.equal(device.get(timing), 0);
        assert.deepEqual(device.get(appearance), { fontSize: "small" });
        await tv.remote(BACK);
        settings.profile().set(brightness, { sdr: 40, hdr: 75, dolbyVision: 39 });
        settings.profile().set(timing, -200);
        await toggle.focus();
        await tv.remote(13);
        await tv.eventually(async () => await toggle.getAttribute("aria-pressed") === "false" && await color() === "rgb(102, 102, 102)", "latest Profile cue after turning off");
        assert.equal(await tv.focused(), "subtitle-device");
        assert.equal(device.size, 0);
        assert.match(await tv.page.locator('[data-focus="subtitle-delay"]').innerText(), /-200 ms/);
        tv.fake.script(`/settings/values/${timing}?scope=profile_device`, problem(503, "unavailable", "Unavailable"));
        await tv.remote(13);
        const message = tv.page.locator(".player-menu-status");
        await tv.eventually(async () => (await message.textContent())?.includes("Try again") === true, "partial save error");
        assert.equal(await tv.focused(), "subtitle-device");
        assert.equal(await toggle.getAttribute("aria-pressed"), "true");
        assert.equal(device.has(appearance), true);
        assert.equal(device.has(timing), false);
        assert.equal(device.has(brightness), false);
        await tv.remote(13);
        await tv.eventually(async () => device.has(brightness) && !(await message.textContent())?.includes("Try again") && !tv.pendingReplies, "retry saves the other two rows");
        assert.equal(await toggle.getAttribute("aria-pressed"), "true");
        assert.equal(await tv.focused(), "subtitle-device");
        assert.equal(device.get(timing), -200);
        assert.deepEqual(device.get(brightness), settings.profile().get(brightness));
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered Arabic subtitle pane keeps one TV switch after both brightness ranges", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    const settings = new FakeSettings(tv.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    settings.profile().set(APP_LANGUAGE_KEY, "ar");
    try {
        await signIn(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const toggle = tv.page.locator('[data-focus="subtitle-device"]');
        await tv.page.locator('[data-focus="brightness-hdr"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "subtitle-device");
        assert.equal(await toggle.evaluate(node => getComputedStyle(node).direction), "rtl");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "true", "Arabic subtitle switch on");
        assert.equal(await tv.focused(), "subtitle-device");
        await tv.remote(40);
        assert.equal(await tv.focused(), "reset-appearance");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Next episode mirrors in Arabic and cycles as one button on the lowered bundle", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.remainingRows = true;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        await signIn(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="next-episode"]');
        await row.focus();
        const labels = ["settings.playback.nextEpisodeAutoPlay", "settings.playback.nextEpisodeAsk", "settings.playback.nextEpisodeOff"] as const;
        assert.deepEqual(await row.locator(".settings-segments span").allTextContents(), labels.map(key => translate(key, undefined, "ar")));
        assert.ok(await row.evaluate(node => {
            const [title, auto, ask, off] = [...node.querySelectorAll(".settings-row-title, .settings-segments span")].map(item => item.getBoundingClientRect());
            return getComputedStyle(node).direction === "rtl" && title!.left > auto!.right && auto!.left > ask!.right && ask!.left > off!.right
                && node.scrollWidth <= node.clientWidth;
        }));
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await row.locator('[aria-current="true"]').textContent() === translate("settings.playback.nextEpisodeAsk", undefined, "ar"), "Ask selected");
        assert.equal(await tv.focused(), "next-episode");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "playback");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Not Interested mirrors the title and restore buttons in Arabic on the lowered bundle", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 28;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        tv.fake.script("/capabilities/not-interested", { status: 200, body: { state: "available", allowed: true } });
        tv.fake.script("/not-interested?limit=24&image_size=small", { status: 200, body: {
            items: [{ content_id: "movie:m0001", type: "movie", title: "10 Cloverfield Lane" }], page: { has_more: false },
        } });
        tv.fake.script("/not-interested/movie%3Am0001", { status: 204 });
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        await openSettings(tv);
        await tv.page.locator('[data-focus="not-interested"]').click();
        const title = tv.page.locator('.not-interested-row [data-focus="movie:m0001"]');
        await title.waitFor();
        const restore = tv.page.getByRole("button", { name: translate("cardMenu.showInRecommendations", undefined, "ar"), exact: false });
        assert.ok((await title.boundingBox())!.x > (await restore.boundingBox())!.x);
        assert.equal(await title.locator(".not-interested-title").evaluate(node => getComputedStyle(node).unicodeBidi), "plaintext", "an English title keeps its own direction");
        assert.equal(await tv.focused(), "movie:m0001");
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "restore:movie:m0001");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "empty", "cleared");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

const similarPath = "/recommendations/similar/movie%3Am0001";

async function openArabicReader(tv: Tv, overview = "المزيد".repeat(700)) {
    const settings = new FakeSettings(tv.fake);
    settings.revision = 28;
    settings.profile().set(APP_LANGUAGE_KEY, "ar");
    await signIn(tv);
    assert.deepEqual(bundleReads(tv), LEGACY);
    const movie = tv.fake.catalog?.route("GET", "/catalog/items/movie%3Am0001", "p-owner")?.body;
    assert.ok(movie && typeof movie === "object");
    await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", route => route.fulfill({ json: { ...movie, overview } }));
    await openDetails(tv);
    await tv.remote(38);
    assert.equal(await tv.focused(), "synopsis");
    await tv.page.keyboard.press("Enter");
    const dialog = tv.page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await dialog.getByText(overview, { exact: true }).count(), 1);
    await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "similar titles as the only pending Details reply");
    await afterPaint(tv);
    return dialog;
}

test("the lowered bundle opens a clipped right-to-left description with the poster on the right", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    const similar = tv.fake.hold(similarPath, true);
    try {
        const dialog = await openArabicReader(tv);
        await dialog.evaluate(reader => reader.setAttribute("data-before-similar-reply", ""));
        const reply = tv.page.waitForResponse(response => new URL(response.url()).pathname === `/api/v2${similarPath}`);
        similar.release();
        assert.equal(await (await reply).finished(), null, "the similar titles reply finishes");
        await afterPaint(tv);
        const geometry = await readLive(tv, () => {
            const reader = document.querySelector('.details-description[role="dialog"]:not([data-before-similar-reply])');
            const artwork = reader?.querySelector(".browse-art");
            const body = reader?.querySelector(".details-description-body:focus");
            if (!reader || !artwork || !body) return null;
            const poster = artwork.getBoundingClientRect();
            const column = body.getBoundingClientRect();
            return [getComputedStyle(reader).direction, poster.right, poster.width, poster.height, column.left, column.right, body.scrollWidth === body.clientWidth];
        }, null, () => true, "the focused replacement description reader and poster");
        assert.deepEqual(geometry, ["rtl", 1750, 240, 360, 170, 1240, true], "right-to-left reader geometry after the Details repaint");
        await tv.remote(40);
        await tv.eventually(() => tv.page.evaluate(() => document.activeElement?.scrollTop === 420), "scroll the lowered reader");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "synopsis");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally {
        similar.release();
        await tv.page.context().close();
    }
});

for (const [delay, target, overview] of [
    [80, 420],
    [300, 420],
    [80, 840, "المزيد".repeat(1200)],
    [80, "bottom", "المزيد من هذه القصة\n".repeat(34).trim()],
] as const) {
    test(`the lowered reader reaches ${target} when Similar Titles arrives ${delay} ms after Down`, async () => {
        const { tv, violations } = await openPackage(ageEngine);
        const similar = tv.fake.hold(similarPath, true);
        try {
            tv.fake.script(`${similarPath}?limit=12&image_size=small`, { status: 200, body: { items: [] } });
            const dialog = await openArabicReader(tv, overview);
            await pauseTvClock(tv);
            const position = () => tv.page.evaluate(() => document.querySelector(".details-description-body:focus")?.scrollTop);
            const bottom = await dialog.locator(":focus").evaluate(body => {
                body.setAttribute("data-before-similar-reply", "");
                return body.scrollHeight - body.clientHeight;
            });
            if (target === "bottom") assert.ok(bottom > 420 && bottom < 840, `a partial second step to ${bottom}`);
            else assert.ok(bottom >= target);

            await tv.remote(40);
            await tv.page.clock.runFor(delay);
            const before = await position();
            if (delay === 300) assert.equal(before, 420);
            else assert.ok(before !== undefined && before > 0 && before < 420, `mid-scroll at ${before}`);
            const reply = tv.page.waitForResponse(response => new URL(response.url()).pathname === `/api/v2${similarPath}`);
            similar.release();
            const response = await reply;
            assert.equal(response.status(), 200);
            assert.equal(await response.finished(), null);
            await tv.eventually(async () => {
                await tv.page.clock.runFor(16);
                return await tv.page.locator(".details-description-body:focus:not([data-before-similar-reply])").count() === 1;
            }, "the replacement reader has focus");
            const replaced = await position();
            if (delay === 300) assert.equal(replaced, 420);
            else assert.ok(replaced !== undefined && replaced > 0 && replaced < 420, `repaint during the first step at ${replaced}`);

            if (target !== 420) await tv.remote(40);
            await tv.page.clock.runFor(500);
            assert.equal(await tv.focused(), "description");
            assert.equal(await position(), target === "bottom" ? bottom : target);
            await tv.remote(BACK);
            assert.equal(await tv.focused(), "synopsis");
            await tv.page.keyboard.press("Enter");
            assert.equal(await position(), 0);
            assert.deepEqual(violations, []);
            assert.deepEqual(tv.console, []);
        } finally {
            similar.release();
            await tv.page.context().close();
        }
    });
}

class BadgeCatalog extends FakeCatalog {
    protected override card(id: string): Record<string, unknown> {
        return { ...super.card(id), rating_imdb: 8.5, rating_tmdb: 7.1, overlay_summary: { hdr: "HDR10", audio: "Atmos", video_codec: "AV1" } };
    }
}

for (const legacy of [false, true]) {
    test(`the ${legacy ? "lowered" : "modern"} Home row keeps shadowed poster badges and focus within the navigation budget`, async () => {
        const { tv, violations } = await openPackage(legacy ? ageEngine : undefined, new BadgeCatalog());
        const config = tv.fake.hold("/settings/overlay-config");
        try {
            const settings = new FakeSettings(tv.fake);
            const enabled = { enabled: true, position: "left-edge" };
            const prefs = {
                version: 2, preset: "plate", order: [], style: { background: "#ffffff40", textColor: "#f1f2f3", shadow: true },
                items: { video_codec: { enabled: true, position: "top-left" }, rating_imdb: enabled, rating_tmdb: enabled },
            };
            if (legacy) {
                settings.revision = 7; // The Server predates the two optional Profile badge keys.
                settings.overlayConfig = { enabled: true, defaults: JSON.stringify(prefs) };
            } else {
                settings.profile().set(CARD_OVERLAYS_KEY, prefs);
            }
            await signIn(tv);
            assert.deepEqual(bundleReads(tv), legacy ? LEGACY : MODERN);
            const row = tv.page.locator('[data-section="recently_added"]');
            const first = row.locator('[data-focus="movie:m0001"]');
            await first.focus();
            assert.deepEqual(await first.locator(".card-overlay").allTextContents(), ["HDR10", "Atmos"]);
            config.release();
            await first.locator(".card-overlay-mark").first().waitFor();
            assert.ok(await first.evaluate(card => card === document.activeElement), "settings arriving keep focus in Recently Added");
            assert.equal(tv.fake.requests.some(request => request.path.includes(CARD_OVERLAYS_KEY)), !legacy);
            const marks = first.locator(".card-overlay-mark");
            assert.deepEqual(await marks.allTextContents(), ["HDR10", "ATMOS", "AV1"]);
            assert.ok(await marks.evaluateAll(nodes => nodes.every(node => {
                const style = getComputedStyle(node);
                return style.textShadow !== "none" && style.color === "rgb(241, 242, 243)";
            })), "each wordmark has the chosen color and a shadow");
            assert.deepEqual(await first.locator(".card-overlay-chip").evaluateAll(nodes => nodes.map(node => [node.textContent, getComputedStyle(node).color, getComputedStyle(node).textShadow])), [
                ["IMDb", "rgb(0, 0, 0)", "none"], ["TMDB", "rgb(0, 0, 0)", "none"],
            ]);

            await afterPaint(tv);
            await pauseTvClock(tv);
            const cdp = await tv.page.context().newCDPSession(tv.page);
            await cdp.send("Performance.enable");
            const metrics = async () => new Map((await cdp.send("Performance.getMetrics")).metrics.map(metric => [metric.name, metric.value]));
            const settingsReads = () => tv.fake.requests.filter(request => request.path.startsWith("/settings/")).length;
            const reads = settingsReads();
            const before = await metrics();
            // Same 14 moves and layout limits as the Home sweep in perfBudget.test.ts.
            let index = 1;
            for (const key of [...Array<number>(10).fill(RIGHT), ...Array<number>(4).fill(LEFT)]) {
                await tv.remote(key);
                await tv.jump(16);
                index += key === RIGHT ? 1 : -1;
                assert.equal(await tv.focused(), `movie:m${String(index).padStart(4, "0")}`);
            }
            const after = await metrics();
            const layouts = after.get("LayoutCount")! - before.get("LayoutCount")!;
            const recalcs = after.get("RecalcStyleCount")! - before.get("RecalcStyleCount")!;
            const taskMs = Math.round((after.get("TaskDuration")! - before.get("TaskDuration")!) * 1000);
            console.log("[poster badges]", { legacy, layouts, recalcs, taskMs });
            assert.ok(layouts <= 65, `${layouts} layouts during 14 moves`);
            assert.ok(recalcs <= 120, `${recalcs} style recalculations during 14 moves`);
            assert.equal(settingsReads(), reads, "moving focus does not reload badge settings");
            assert.deepEqual(await row.locator(":focus .card-overlay-mark").allTextContents(), ["HDR10", "ATMOS", "AV1"]);
            assert.deepEqual(violations, []);
        } finally {
            config.release();
            await tv.page.context().close();
        }
    });
}

test("an older TV keeps a right-to-left row's focused card where Tizen 8.0 puts it", async () => {
    const walk = async (prepare?: (page: Page) => Promise<void>): Promise<unknown[]> => {
        const { tv } = await openPackage(prepare);
        try {
            const settings = new FakeSettings(tv.fake);
            settings.revision = 28;
            settings.profile().set(APP_LANGUAGE_KEY, "ar");
            await tv.page.emulateMedia({ reducedMotion: "reduce" });
            await signIn(tv);
            const row = tv.page.locator(".browse-row", { has: tv.page.locator(".browse-card:nth-child(10)") }).first();
            await row.locator(".browse-card").first().focus();
            const seen: unknown[] = [];
            for (const key of [...Array<number>(9).fill(LEFT), ...Array<number>(8).fill(RIGHT)]) {
                await tv.remote(key);
                await afterPaint(tv);
                seen.push(await tv.page.evaluate(() => {
                    const card = document.activeElement!, box = card.getBoundingClientRect();
                    return [card.getAttribute("data-focus"), getComputedStyle(card).direction, Math.round(box.left), box.left >= 0 && box.right <= innerWidth];
                }));
            }
            return seen;
        } finally { await tv.page.context().close(); }
    };
    const modern = await walk(), older = await walk(ageEngine);
    assert.ok(modern.every(seen => Array.isArray(seen) && seen[1] === "rtl" && seen[3] === true), "the walk stays on screen");
    assert.deepEqual(older, modern);
});

for (const language of ["de", "ar"]) {
    const rtl = language === "ar";
    const longTitle = rtl ? "رحلة عبر الجبال إلى المدينة البعيدة على الجانب الآخر من البحر" : "Die lange Reise durch die Berge bis ans andere Ende der Welt";
    for (const legacy of [false, true]) test(`Calendar captions and the last focused poster in ${language} on the ${legacy ? "lowered" : "modern"} bundle`, async () => {
        const { tv } = await openPackage(legacy ? ageEngine : undefined);
        try {
            const catalog = new FakeCalendar();
            catalog.events = catalog.events.slice(0, 12).map((movie, index) => {
                if (index === 2 || index === 3) return {
                    ...movie, type: "episode", content_id: `episode:s1e${index}`, series_id: "series:s1",
                    title: index === 2 ? "10 West" : longTitle,
                };
                catalog.favoriteIds.add(movie.content_id);
                return index === 1 ? { ...movie, title: longTitle } : movie;
            });
            tv.fake.catalog = catalog;
            const settings = new FakeSettings(tv.fake);
            settings.revision = 28;
            settings.profile().set(APP_LANGUAGE_KEY, language);
            await signIn(tv);
            await tv.page.locator('[data-focus="calendar"]').click();
            const cards = tv.page.locator(".calendar-event");
            await cards.first().waitFor();
            assert.equal(await cards.count(), 12);
            await tv.page.evaluate(() => document.fonts.ready);
            assert.deepEqual(bundleReads(tv), legacy ? LEGACY : MODERN);
            const layout = await cards.evaluateAll(nodes => nodes.map(node => {
                const art = node.querySelector(".browse-art")!.getBoundingClientRect();
                const title = node.querySelector(".browse-card-title")!;
                const line = title.getBoundingClientRect();
                const details = node.querySelector(".browse-card-subtitle");
                const subtitle = details?.getBoundingClientRect();
                return {
                    top: art.top, height: Math.round(line.height),
                    gap: subtitle ? subtitle.top - line.bottom : null,
                    trailing: node.getBoundingClientRect().bottom - (subtitle ?? line).bottom,
                    text: [title, details].filter(el => el !== null).map(el => {
                        const style = getComputedStyle(el);
                        return [style.unicodeBidi, style.textAlign];
                    }),
                };
            }));
            assert.equal(new Set(layout.map(card => card.top)).size, 1, "all posters start at the same height");
            assert.deepEqual(layout.slice(0, 4).map(card => [card.height, card.gap]), [[33, 2], [66, 2], [33, null], [66, null]]);
            assert.ok(layout.every(card => card.trailing === 0), "cards end at their last caption line");
            if (rtl) assert.ok(layout.every(card => card.text.every(([bidi, align]) => bidi === "plaintext" && align === "right")));

            await tv.page.locator('[data-focus="day:2025-12-29"]').focus();
            await tv.remote(40);
            assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "movie:m0001");
            for (let i = 0; i < 11; i++) await tv.remote(rtl ? LEFT : RIGHT);
            await tv.page.clock.runFor(500);
            assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "movie:m0012");
            const last = await cards.last().boundingBox();
            assert.equal(last?.x, rtl ? 80 : 1580, "the last card scrolls to the trailing inset");
            const poster = await cards.last().locator(".browse-art").boundingBox();
            assert.ok(poster && poster.x >= 0 && poster.x + poster.width <= 1920 && poster.y >= 0 && poster.y + poster.height <= 1080, "the lifted final poster stays on screen");
            assert.equal(tv.fake.requests.filter(request => request.path.startsWith("/calendar?")).length, 1);
        } finally { await tv.page.context().close(); }
    });
}

test("a held button gives way on an older TV as it does on Tizen 8.0", async () => {
    const page = await browser.newPage();
    try {
        const sizes = async (bundle: string): Promise<Record<string, number[]>> => {
            await page.setContent(`<style>${readFileSync(new URL(`js/${bundle}.css`, PACKAGE), "utf8")}\n* { transition: none !important } button:not(.details-play) { width: 400px !important }</style><div class="browse"><div class="details-editorial"><button class="browse-button details-action details-play">Play</button><button class="browse-button details-action details-play">Resume</button></div><div class="requests-detail-actions"><button class="browse-button">Request</button></div></div><div class="player-error-wall"><div class="player-error-actions"><button class="player-button">Retry</button></div></div>`);
            return page.evaluate(() => Object.fromEntries([...document.querySelectorAll("button")].map(button => {
                const size = (): number[] => {
                    const { width, height } = button.getBoundingClientRect();
                    return button.classList.contains("details-play")
                        ? [Number(width.toFixed(2)), Number(height.toFixed(2))]
                        : [Math.round(width / button.offsetWidth * 1e4) / 1e4];
                };
                button.focus();
                const focused = size();
                button.dataset.pressed = "";
                const held = size();
                return [button.textContent, [...focused, ...held]];
            })));
        };
        const pill = [340, 76, 333.2, 74.48];
        for (const reduced of [false, true]) {
            await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
            const modern = await sizes("main");
            assert.deepEqual(modern, { Play: pill, Resume: pill, Request: [1.025, 1.0045], Retry: reduced ? [1, 0.98] : [1.06, 1.0388] });
            assert.deepEqual(await sizes("main-legacy"), modern, `Reduce Motion: ${reduced}`);
        }
    } finally { await page.close(); }
});

for (const [size, height, diameter, inset, legacy] of [
    ["compact", 172, 24, 8, false], ["standard", 200, 25, 9, false], ["large", 240, 30, 11, false],
    ["standard", 200, 25, 9, true],
] as const) test(`Home wide cards keep the watched check and full focus ring at ${size} size on ${legacy ? "older TVs" : "Tizen 8.0"}`, async () => {
    const catalog = new class extends FakeCatalog {
        protected override card(id: string) {
            return { ...super.card(id), duration_seconds: 3600, user_state: { played: id === "movie:m0001", watched_count: 1, unplayed_count: 3 } };
        }
    }();
    const { tv } = await openPackage(legacy ? ageEngine : undefined, catalog);
    try {
        if (legacy) {
            const css = readFileSync(new URL("js/main-legacy.css", PACKAGE), "utf8").replace("@supports not (scrollbar-gutter: stable)", "@supports (scrollbar-gutter: stable)");
            await tv.page.route("**/js/main-legacy.css", route => route.fulfill({ contentType: "text/css", body: css }));
            await tv.page.reload();
        }
        const settings = new FakeSettings(tv.fake);
        settings.revision = 28;
        settings.profile().set(CARD_PRESENTATION_KEY, { poster_size: size, caption: "title_metadata" });
        const rtl = legacy || size === "large";
        if (rtl) settings.profile().set(APP_LANGUAGE_KEY, "ar");
        await signIn(tv);
        const row = tv.page.locator('[data-section="continue_watching"]');
        const card = row.locator('[data-focus="movie:m0001"]');
        const art = card.locator(".browse-art");
        await tv.eventually(() => art.evaluate((node, expected) => node.clientHeight === expected, height), "poster size applied");
        assert.equal(await row.evaluate(node => getComputedStyle(node).direction), rtl ? "rtl" : "ltr");
        const unwatched = row.locator('[data-focus="episode:s1e12"] .browse-art');
        assert.equal(await unwatched.getByText("3", { exact: true }).count(), 0, "no episodes-left count on a still");
        assert.equal(await unwatched.locator(".browse-watched, .card-watch-status").count(), 0);
        assert.equal(await art.locator(".silo-sr-only").textContent(), "Watched");
        const tick = await art.evaluate(node => {
            const badge = node.querySelector(".browse-watched")!, style = getComputedStyle(badge);
            const progress = node.querySelector(".skyline-progress")!.getBoundingClientRect();
            return {
                size: [style.width, style.height], corner: [style.top, style.right], fill: style.backgroundColor,
                stroke: getComputedStyle(badge.querySelector("polyline")!).stroke,
                clear: badge.getBoundingClientRect().bottom < progress.top && progress.bottom < node.getBoundingClientRect().bottom - 2,
            };
        });
        assert.deepEqual(tick, {
            size: [`${diameter}px`, `${diameter}px`], corner: [`${inset}px`, `${inset}px`],
            fill: "rgb(0, 188, 125)", stroke: "rgb(0, 0, 0)", clear: true,
        });
        await card.focus();
        for (const mode of ["normal", "performance", "reduced"]) {
            await tv.page.emulateMedia({ reducedMotion: mode === "reduced" ? "reduce" : "no-preference" });
            await tv.page.evaluate(on => {
                if (on) document.documentElement.setAttribute("data-performance-mode", "");
                else document.documentElement.removeAttribute("data-performance-mode");
            }, mode === "performance");
            const ring = await art.evaluate(node => {
                for (const animation of node.getAnimations({ subtree: true })) animation.finish();
                const edge = getComputedStyle(node, "::after"), box = node.getBoundingClientRect(), row = node.closest(".browse-row")!.getBoundingClientRect();
                return {
                    border: edge.border, radius: edge.borderRadius, offsets: [edge.top, edge.right, edge.bottom, edge.left],
                    visible: edge.content !== "none" && getComputedStyle(node).overflow === "visible"
                        && box.left - 3 >= row.left && box.right + 3 <= row.right && box.top - 3 >= row.top && box.bottom + 3 <= row.bottom,
                };
            });
            assert.deepEqual(ring, {
                border: "4px solid rgba(255, 255, 255, 0.7)", radius: "14px", offsets: ["-2px", "-2px", "-2px", "-2px"], visible: true,
            }, mode);
        }
    } finally { await tv.page.context().close(); }
});

test("an older TV draws the focus ring on the same cards as Tizen 8.0", async () => {
    const page = await browser.newPage();
    try {
        const rings = async (bundle: string): Promise<Record<string, string>> => {
            const css = readFileSync(new URL(`js/${bundle}.css`, PACKAGE), "utf8").replace("@supports not (scrollbar-gutter: stable)", "@supports (scrollbar-gutter: stable)");
            const card = (id: string, rest = ""): string => `<button id="${id}" class="browse-card ${rest}><div class="browse-art"></div></button>`;
            await page.setContent(`<style>${css}\n* { transition: none !important }</style><div class="browse">${card("poster", '"')}${card("current", '" aria-current="true"')}${card("lifted", 'card-menu-lifted" aria-current="true"')}<button id="collection" class="discovery-collection"></button></div>`);
            return page.evaluate(older => Object.fromEntries([...document.querySelectorAll("button")].flatMap(button => {
                const ring = (): string => {
                    const node = button.querySelector(".browse-art") ?? button, outline = getComputedStyle(node), inside = getComputedStyle(node, "::after");
                    const drawn = [...outline.outlineStyle === "none" ? [] : [`${outline.outlineWidth} ${outline.outlineColor}`], ...older && inside.content !== "none" ? [`inside ${inside.borderTopWidth} ${inside.borderTopColor}`] : []];
                    return drawn.filter(each => !each.endsWith("rgba(0, 0, 0, 0)")).join(", ");
                };
                const resting = ring();
                button.focus();
                return [[button.id, resting], [`${button.id} focused`, ring()]];
            })), bundle !== "main");
        };
        const RING = "4px rgba(255, 255, 255, 0.7)", modern = await rings("main");
        assert.deepEqual(modern, { poster: "", "poster focused": RING, current: RING, "current focused": RING, lifted: "", "lifted focused": "", collection: "", "collection focused": RING });
        assert.deepEqual(await rings("main-legacy"), Object.fromEntries(Object.entries(modern).map(([card, ring]) => [card, ring && `inside ${ring}`])));
    } finally { await page.close(); }
});

test("a word Customize Rows hides leaves no gap before the eye on an older TV", async () => {
    const page = await browser.newPage();
    try {
        const start = async (bundle: string): Promise<number> => {
            const css = readFileSync(new URL(`js/${bundle}.css`, PACKAGE), "utf8").replace("@supports not (appearance: none)", "@supports (appearance: none)");
            await page.setContent(`<style>${css}\n${bundle === "main" ? "" : "* { gap: 0px !important }"}</style><div class="browse rows-editor"><button class="rows-editor-row"><span class="rows-editor-cue"><span class="rows-editor-show">Show</span><i class="rows-editor-eye"></i></span></button></div>`);
            return page.evaluate(() => document.querySelector(".rows-editor-eye")!.getBoundingClientRect().left - document.querySelector(".rows-editor-cue")!.getBoundingClientRect().left);
        };
        assert.equal(await start("main"), 0);
        assert.equal(await start("main-legacy"), 0);
    } finally { await page.close(); }
});

/** A page with the lowered `css` and its script, as below Chromium 84. */
async function openLowered(css: string, body: string): Promise<Page> {
    const lowered = lowerCssSource(css), page = await browser.newPage();
    await page.setContent(`<style>${lowered.css.replace("@supports not (appearance: none)", "@supports (appearance: none)")} * { gap: 0px !important }</style>${body}`);
    await page.evaluate(lowered.domScript);
    return page;
}

function noGridCss(): string {
    return readFileSync(new URL("js/main-legacy.css", PACKAGE), "utf8")
        .replaceAll("@supports not (display: grid)", "@supports (display: grid)")
        .replace("@supports not (appearance: none)", "@supports (appearance: none)")
        + "* { gap: 0 !important; transition: none !important }";
}

for (const size of ["standard", "compact"]) for (const direction of ["ltr", "rtl"]) {
    test(`without CSS Grid, ${size} Search rows keep their starting edge and focus column in ${direction}`, async () => {
        const { tv } = await openPackage(ageEngine);
        try {
            await tv.page.route("**/js/main-legacy.css", route => route.fulfill({ contentType: "text/css", body: noGridCss() }));
            await tv.page.reload();
            const settings = new FakeSettings(tv.fake);
            settings.revision = 28;
            settings.profile().set(CARD_PRESENTATION_KEY, { poster_size: size, caption: "title_metadata" });
            if (direction === "rtl") settings.profile().set(APP_LANGUAGE_KEY, "ar");
            await signIn(tv);
            await tv.page.locator('[data-focus="search"]').click();
            assert.equal(await tv.page.locator(".search-scene").evaluate(node => getComputedStyle(node).direction), direction);
            const search = async (query: string, last: string) => {
                await tv.page.fill("#browse-search", query);
                await tv.remote(KEYBOARD_DONE);
                await tv.page.locator(`.browse-grid [data-focus="${last}"]`).waitFor();
                return tv.page.locator(".browse-grid .browse-card").evaluateAll((cards, dir) => cards.map(card => {
                    const box = card.getBoundingClientRect();
                    return Math.round(dir === "rtl" ? innerWidth - box.right : box.left);
                }), direction);
            };
            const short = await search("Movie 0001", "movie:m0001");
            const rows = await search("Movie 000", "movie:m0009");
            assert.equal(await tv.focused(), "search-filter:all");
            await tv.remote(40);
            const edges = size === "standard" ? [200, 460, 720, 980, 1240, 1500, 238, 498, 758] : [238, 467, 696, 926, 1155, 1384, 238, 467, 696];
            assert.deepEqual({ short, rows, focus: await tv.focused() }, { short: [238], rows: edges, focus: "movie:m0003" });
        } finally { await tv.page.context().close(); }
    });
}

test("without CSS Grid, profile tiles keep six columns and the gaps between tiles", async () => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    try {
        await page.setContent(`<style>${noGridCss()}</style><main class="signin profiles-flow profile-picker"><section class="signin-screen" data-screen="profiles">`
            + '<div class="profile-picker-main"><div class="profile-grid profile-grid-multirow">'
            + '<button class="profile-tile"><span class="profile-face"></span></button>'.repeat(7) + '</div></div></section></main>');
        for (const dir of ["ltr", "rtl"]) {
            const layout = await page.locator(".profile-grid").evaluate((grid, direction) => {
                document.documentElement.dir = direction;
                const bounds = grid.getBoundingClientRect();
                const tiles = [...grid.children].map(tile => tile.getBoundingClientRect());
                const faces = [...grid.querySelectorAll(".profile-face")].map(face => face.getBoundingClientRect());
                const first = tiles[0]!;
                return {
                    width: bounds.width,
                    columns: tiles.filter(tile => tile.top === first.top).length,
                    columnGap: Math.abs(tiles[1]!.left - first.left) - first.width,
                    rowGap: faces[6]!.top - faces[0]!.bottom,
                    bottomPadding: bounds.bottom - faces[6]!.bottom,
                };
            }, dir);
            assert.deepEqual(layout, { width: 1744, columns: 6, columnGap: 44, rowGap: 60, bottomPadding: 30 }, dir);
        }
    } finally { await page.close(); }
});

for (const [bundle, profiles] of [["modern", 6], ["legacy", 6], ["legacy", 12], ["legacy", 18]] as const) {
    for (const direction of ["ltr", "rtl"] as const) {
        test(`${bundle} profile picker keeps Add at the leading column in ${direction} with ${profiles} profiles`, async () => {
            const tv = await openTv(browser, {
                packaged: true,
                locale: direction === "rtl" ? "ar" : "en-US",
                ...(bundle === "legacy" ? { prepare: ageEngine } : {}),
            });
            try {
                if (bundle === "legacy") {
                    await tv.page.route("**/js/main-legacy.css", route => route.fulfill({ contentType: "text/css", body: noGridCss() }));
                    await tv.page.reload();
                }
                const items = fixture("list_profiles_ok").items;
                const owner = Array.isArray(items) ? items[0] : undefined;
                if (typeof owner !== "object" || owner === null) throw new Error("the fixture has no profile");
                tv.fake.profiles = {
                    ...tv.fake.profiles,
                    items: Array.from({ length: profiles }, (_, index) => ({ ...owner, id: `layout-${index}`, name: `Profile ${index}`, has_pin: false, is_primary: false })),
                };
                await tv.page.fill("#signin-address", "silo.example.test");
                await tv.page.locator('[data-focus="connect"]').click();
                await approveCode(tv);
                if (await tv.screen() === "notice") await tv.page.locator('[data-focus="continue"]').click();
                await tv.page.locator('[data-screen="profiles"]').waitFor();

                const geometry = await tv.page.evaluate(() => {
                    const first = document.querySelector<HTMLElement>('[data-focus="profile:layout-0"]')!;
                    const add = document.querySelector<HTMLElement>('[data-focus="add-profile"]')!;
                    const grid = document.querySelector<HTMLElement>(".profile-grid")!;
                    const firstRow = [...grid.children].filter(node => Math.abs((node as HTMLElement).getBoundingClientRect().top - first.getBoundingClientRect().top) < 1);
                    return {
                        first: first.getBoundingClientRect().toJSON(),
                        add: add.getBoundingClientRect().toJSON(),
                        firstRow: firstRow.length,
                        direction: getComputedStyle(grid).direction,
                        grid: grid.getBoundingClientRect().toJSON(),
                        footerTop: document.querySelector(".profile-footer")!.getBoundingClientRect().top,
                    };
                });
                assert.equal(geometry.direction, direction);
                assert.equal(geometry.firstRow, 6);
                const leadingEdge = direction === "ltr" ? "left" : "right";
                assert.ok(Math.abs(geometry.add[leadingEdge] - geometry.first[leadingEdge]) < 1,
                    `Add is not under the ${direction} leading tile: ${JSON.stringify(geometry)}`);
                if (bundle === "legacy" && profiles === 6) {
                    assert.ok(geometry.add.bottom <= geometry.grid.bottom, JSON.stringify(geometry));
                }

                for (let index = 6; index < profiles; index += 6) {
                    await tv.page.keyboard.press("ArrowDown");
                    assert.equal(await tv.focused(), `profile:layout-${index}`);
                }
                await tv.page.keyboard.press("ArrowDown");
                assert.equal(await tv.focused(), "add-profile");
                const focused = await tv.page.evaluate(() => {
                    const grid = document.querySelector<HTMLElement>(".profile-grid")!;
                    const add = document.querySelector<HTMLElement>('[data-focus="add-profile"] .profile-name')!;
                    const bounds = grid.getBoundingClientRect();
                    const caption = add.getBoundingClientRect();
                    return {
                        scrollTop: grid.scrollTop,
                        scrollHeight: grid.scrollHeight,
                        clientHeight: grid.clientHeight,
                        visible: caption.top >= bounds.top && caption.bottom <= bounds.bottom,
                    };
                });
                if (profiles === 6) {
                    assert.equal(focused.scrollTop, 0);
                    assert.equal(focused.scrollHeight, focused.clientHeight);
                } else {
                    assert.ok(focused.scrollHeight > focused.clientHeight, JSON.stringify(focused));
                    assert.ok(focused.scrollTop > 0, JSON.stringify(focused));
                }
                assert.equal(focused.visible, true);
                assert.ok(geometry.grid.bottom <= geometry.footerTop, JSON.stringify(geometry));
                for (let index = profiles - 6; index >= 0; index -= 6) {
                    await tv.page.keyboard.press("ArrowUp");
                    assert.equal(await tv.focused(), `profile:layout-${index}`);
                }
                assert.equal(await tv.page.locator(".profile-grid").evaluate(node => node.scrollTop), 0);
            } finally { await tv.page.context().close(); }
        });
    }
}

test("without CSS Grid, PIN keys keep three columns and field focus follows the input", async () => {
    const page = await browser.newPage();
    try {
        await page.setContent(`<style>${noGridCss()}</style>`
            + '<div class="pin-pad">' + '<button class="pin-key"></button>'.repeat(12) + '</div>'
            + '<div class="marquee-field"><input class="marquee-input"></div>');
        await page.evaluate(readFileSync(new URL("js/legacy-dom.js", PACKAGE), "utf8"));
        const pad = page.locator(".pin-pad");
        assert.equal(await pad.evaluate(node => getComputedStyle(node).display), "flex");
        assert.equal(await pad.evaluate(node => node.getBoundingClientRect().height), 460);
        for (const direction of ["ltr", "rtl"]) {
            await pad.evaluate((node, dir) => node.setAttribute("dir", dir), direction);
            const keys = await pad.locator("button").evaluateAll(nodes => nodes.map(n => { const r = n.getBoundingClientRect(); return [r.left, r.top] as const; }));
            const start = direction === "ltr" ? 0 : 248;
            assert.deepEqual(keys.map(([x, y]) => [x - keys[0]![0] + start, y - keys[0]![1]]),
                Array.from({ length: 12 }, (_, i) => [direction === "ltr" ? (i % 3) * 124 : 248 - (i % 3) * 124, Math.floor(i / 3) * 120]));
        }
        const input = page.locator("input");
        const ink = () => input.evaluate(node => getComputedStyle(node).color);
        const resting = await ink();
        await input.focus();
        assert.notEqual(await ink(), resting);
        await pad.locator("button").first().focus();
        assert.equal(await ink(), resting);
    } finally { await page.close(); }
});

test("an auto margin takes its gap from the last element that shows", async () => {
    const page = await openLowered(".row { display: flex; gap: 20px } .end { margin-inline-start: auto } .off { display: none }",
        '<div class="row"><i>1</i><i class="off">2</i><i class="end">3</i></div><div class="row"><i>4</i><i class="end off">5</i></div>');
    try {
        assert.deepEqual(await page.locator(".tz-ba").allTextContents(), ["1"]);
        await page.evaluate(() => { document.querySelector(".off")!.className = ""; });
        await afterFrames(page);
        assert.deepEqual(await page.locator(".tz-ba").allTextContents(), ["2"], "and follows it");
        await page.evaluate(() => { document.querySelectorAll("i")[1]!.hidden = true; });
        await afterFrames(page);
        assert.deepEqual(await page.locator(".tz-ba").allTextContents(), ["1"], "back again");
    } finally { await page.close(); }
});

test("an auto margin across the line leaves the gap as it is", async () => {
    const page = await openLowered(".col { display: flex; flex-direction: column; gap: 24px } .mid { margin: 0 auto }", '<div class="col"><i>1</i><i class="mid">2</i></div>');
    try {
        assert.equal(await page.evaluate(() => {
            const [first, second] = [...document.querySelectorAll("i")].map(each => each.getBoundingClientRect());
            return second!.top - first!.bottom;
        }), 24);
    } finally { await page.close(); }
});

test("text keeps its gap in a box that only later becomes a row", async () => {
    const page = await openLowered(".row, .box:has(b) { display: flex; gap: 20px }", '<div class="box">Label<b>1</b></div><div class="late">Label<i>2</i></div>');
    try {
        assert.deepEqual(await page.locator(".tz-at").allTextContents(), ["1"]);
        await page.evaluate(() => { document.querySelector(".late")!.className = "row"; });
        await afterFrames(page);
        assert.deepEqual(await page.locator(".tz-at").allTextContents(), ["1", "2"]);
    } finally { await page.close(); }
});

test("a square cover is as tall as it is wide without aspect-ratio (below Chromium 88)", async () => {
    const page = await openLowered(".cover { aspect-ratio: 1; width: 120px } .wide { width: 200px }", '<style>* { aspect-ratio: auto !important }</style><div class="cover"></div>');
    const height = (): Promise<number> => page.evaluate(() => document.querySelector(".cover")!.getBoundingClientRect().height);
    try {
        assert.equal(await height(), 120);
        await page.evaluate(() => { document.querySelector(".cover")!.classList.add("wide"); });
        await afterFrames(page);
        assert.equal(await height(), 200, "and follows its width");
    } finally { await page.close(); }
});

test("moving focus on a full page looks again only at what changed", async () => {
    const page = await openLowered(".row { display: flex; gap: 20px } .end { margin-inline-start: auto } .bar:has(:focus) + .row .end { margin: 0 }",
        `<div><div class="bar"><button>1</button></div><div class="row"><i>3</i><i class="end">4</i></div></div>${'<div class="row"><button>1</button><i class="end">2</i></div>'.repeat(200)}`);
    try {
        await page.evaluate(() => {
            const native = window.getComputedStyle.bind(window), seen = window as unknown as { looks: number };
            seen.looks = 0;
            window.getComputedStyle = (...of) => { seen.looks++; return native(...of); };
        });
        const looks = async (act: () => void): Promise<number> => {
            await page.waitForTimeout(60);
            await page.evaluate(() => { (window as unknown as { looks: number }).looks = 0; });
            await page.evaluate(act);
            await afterFrames(page);
            return page.evaluate(() => (window as unknown as { looks: number }).looks);
        };
        assert.equal(await looks(() => { document.querySelectorAll("button")[9]!.focus(); }), 0);
        assert.equal(await page.locator("div > div > .tz-ba").textContent(), "3");
        const asked = await looks(() => { document.querySelector("button")!.focus(); });
        assert.ok(asked > 0 && asked < 10, `${asked} looks where a rule asks about focus`);
        assert.equal(await page.locator("div > div > .tz-ba").count(), 0, "and that rule holds at once");
        const changed = await looks(() => { document.querySelectorAll("button")[9]!.className = "on"; });
        assert.ok(changed > 0 && changed < 10, `${changed} looks for one changed row`);
    } finally { await page.close(); }
});

test("text on an older TV is as wide as on Tizen 8.0 at every size", async () => {
    const sizes = [13, 16, 20, 24, 30, 36, 64], weights = [400, 700], page = await browser.newPage();
    const face = (file: string): string => `url(data:font/woff2;base64,${readFileSync(new URL(`fonts/${file}.woff2`, PACKAGE)).toString("base64")})`;
    const styles = `@font-face { font-family: "Inter"; src: url(InterVariable.woff2); font-weight: 100 900 } ${sizes.map(size => `.s${size} { font-size: ${size}px }`).join(" ")}`;
    const widths = async (css: string): Promise<number[]> => {
        await page.setContent(`<style>${css} i { position: absolute; font-family: Inter; white-space: nowrap }</style>${sizes.flatMap(size => weights.map(weight => `<b class="s${size}"><i style="font-weight: ${weight}">The Return of the King</i></b>`)).join("")}`);
        await page.evaluate(() => document.fonts.ready);
        return page.evaluate(() => [...document.querySelectorAll("i")].map(each => each.getBoundingClientRect().width));
    };
    try {
        const expected = await widths(styles.replace("url(InterVariable.woff2)", face("InterVariable")));
        const actual = await widths(lowerCssSource(styles).css.replace("url(InterVariable-legacy.woff2)", face("InterVariable-legacy")));
        expected.forEach((width, index) => { assert.ok(Math.abs(width - (actual[index] ?? 0)) < width * 0.003, `${sizes[index >> 1]}px: ${width} became ${actual[index]}`); });
    } finally { await page.close(); }
});

/**
 * Elements that do not sit where the Tizen 8.0 stylesheet puts them once the lowered one is on, in both directions.
 * Flex gap is taken away, as below Chromium 84, so the lowered sheet's margins do the spacing. So is the smallest height
 * of a flex box inside a flex column, which is nothing below Chromium 72 unless the stylesheet names one.
 */
async function moved(tv: Tv, screen: string): Promise<string[]> {
    await afterPaint(tv);
    return tv.page.evaluate(async screen => {
        const load = (node: HTMLLinkElement | HTMLScriptElement): Promise<void> => new Promise((done, failed) => {
            node.onload = () => done();
            node.onerror = () => failed(new Error("not loaded"));
            document.head.append(node);
        });
        if (document.querySelector('link[href="js/main-legacy.css"]') === null) {
            await load(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "js/main-legacy.css" }));
            await load(Object.assign(document.createElement("script"), { src: "js/legacy-dom.js" }));
        }
        const [modern, lowered] = ["js/main.css", "js/main-legacy.css"].map(href => document.querySelector<HTMLLinkElement>(`link[href="${href}"]`)?.sheet);
        if (modern === null || modern === undefined || lowered === null || lowered === undefined) throw new Error("missing a stylesheet");
        lowered.disabled = true;
        const painted = (): Promise<void> => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        await painted();
        const elements = () => [...document.body.querySelectorAll<HTMLElement>("*")].filter(node => !node.matches("svg *"));
        const all = elements(), content = document.body.textContent;
        const waitForFonts = async (dir: string): Promise<void> => {
            await document.fonts.ready;
            const current = elements();
            if (current.length !== all.length || current.some((node, index) => node !== all[index]) || document.body.textContent !== content) {
                throw new Error(`${screen} changed while waiting for ${dir} fonts`);
            }
        };
        const scrolled = all.filter(node => node.scrollLeft !== 0 || node.scrollTop !== 0).map(node => [node, node.scrollLeft, node.scrollTop] as const);
        const places = (): number[][] => {
            for (const [node, left, top] of scrolled) { node.scrollLeft = left; node.scrollTop = top; }
            return all.map(node => { const box = node.getBoundingClientRect(); return [box.left, box.top, box.width, box.height]; });
        };
        // A box nothing is drawn in may differ: a wrapping row is its gap larger than its items, which are compared themselves.
        const draws = (node: Element): boolean => {
            const style = getComputedStyle(node);
            return node.matches("svg, img, canvas, input") || [...node.childNodes].some(each => each.nodeType === Node.TEXT_NODE && (each.textContent ?? "").trim() !== "")
                || style.backgroundImage !== "none" || !/^rgba\(.*, 0\)$/.test(style.backgroundColor) || style.boxShadow !== "none" || Number.parseFloat(style.borderTopWidth) > 0;
        };
        const name = (node: Element): string => `${node.tagName.toLowerCase()}${[...node.classList].filter(each => !each.startsWith("tz-")).map(each => `.${each}`).join("")}`;
        const direction = document.documentElement.getAttribute("dir"), found: string[] = [];
        for (const dir of ["ltr", "rtl"]) {
            document.documentElement.setAttribute("dir", dir);
            await waitForFonts(dir);
            const expected = places();
            lowered.disabled = false;
            modern.disabled = true;
            places();
            await waitForFonts(dir);
            const gapped = all.filter(node => getComputedStyle(node).display.endsWith("flex"));
            const squashed = gapped.filter(node => node.parentElement !== null && getComputedStyle(node.parentElement).display.endsWith("flex")
                && getComputedStyle(node.parentElement).flexDirection.startsWith("column") && getComputedStyle(node).minHeight === "auto");
            for (const node of gapped) node.style.setProperty("gap", "0px", "important");
            for (const node of squashed) node.style.minHeight = "0px";
            const actual = places();
            all.forEach((node, index) => {
                // An avatar's letters are sized by a variable, so they keep their parent's shape of Inter and differ by a pixel or two.
                if (!draws(node) || node.matches(".navigation-avatar-fallback")) return;
                const was = expected[index] ?? [], now = actual[index] ?? [];
                if (was.some((value, at) => Math.abs(value - (now[at] ?? NaN)) > 1)) found.push(`${dir} ${node.parentElement === null ? "" : name(node.parentElement)} > ${name(node)}: ${was.map(Math.round)} became ${now.map(Math.round)}`);
            });
            for (const node of gapped) node.style.removeProperty("gap");
            for (const node of squashed) node.style.removeProperty("min-height");
            modern.disabled = false;
            lowered.disabled = true;
        }
        if (direction === null) document.documentElement.removeAttribute("dir"); else document.documentElement.setAttribute("dir", direction);
        return found;
    }, screen);
}

test("the lowered stylesheet puts everything where Tizen 8.0's does", async () => {
    const STILL = "\n*, *::before, *::after { transition: none !important; animation: none !important; }";
    const { tv } = await openPackage();
    try {
        for (const name of ["main", "main-legacy"]) {
            const css = readFileSync(new URL(`js/${name}.css`, PACKAGE), "utf8").replace("@supports not (appearance: none)", "@supports (appearance: none)") + STILL;
            await tv.page.route(`**/js/${name}.css`, route => route.fulfill({ contentType: "text/css", body: css }));
        }
        await tv.page.reload();
        // Compact posters make Search's rows narrower than their column.
        new FakeSettings(tv.fake).profile().set(CARD_PRESENTATION_KEY, { poster_size: "compact", caption: "title_metadata" });
        const wrong: Record<string, string[]> = {};
        const look = async (screen: string, ready: () => Promise<boolean>): Promise<void> => {
            await tv.eventually(async () => {
                if (tv.pendingReplies !== 0 || !await ready()) return false;
                return tv.page.evaluate(() => Array.from(document.images).every(image => image.complete
                    && (!image.matches(".navigation-avatar img") || image.naturalWidth > 0 || image.hidden)));
            }, `${screen} content and artwork before comparing stylesheets`);
            const found = await moved(tv, screen);
            if (found.length > 0) wrong[screen] = found.slice(0, 6);
        };
        await look("sign-in", () => tv.page.locator("#signin-address").isVisible());

        const startup = /^\/(settings\/values\/effective|catalog\/items\/[^/]+)$/;
        const homeBodies = await trackReplyBodies(tv, startup, 200);
        await signIn(tv);
        await look("Home", async () => tv.fake.paths().includes("GET /settings/values/effective?keys=ui.title_art")
            && await homeBodies() === tv.fake.requests.filter(request => startup.test(request.path.split("?")[0]!)).length
            && await tv.page.locator('.skyline-marquee-art:not(.skyline-outgoing) [data-art="loaded"]').isVisible()
            && await tv.page.locator(".skyline-detail-line").getByText("Al Pacino").isVisible()
            && await tv.page.locator('.skyline-continue[data-focus="episode:s1e12"]').getByText("4K", { exact: true }).isVisible());

        // Opening Settings checks capabilities again for App Language once the General rows load.
        const settingsChecks = await trackReplyBodies(tv, "/settings/contract/capabilities", 200);
        await openSettings(tv);
        await look("Settings", async () => await settingsChecks() >= 2
            && await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').isVisible());

        await tv.remote(BACK);
        const people = await trackReplyBodies(tv, "/catalog/people", 404);
        await tv.page.locator('[data-focus="search"]').click();
        await tv.page.fill("#browse-search", "Movie 000");
        await tv.remote(KEYBOARD_DONE);
        await look("Search", async () => await people() > 0
            && await tv.page.locator('.browse-grid[data-full-row="false"] [data-focus="movie:m0002"]').isVisible()
            && await tv.page.locator(".search-progress").count() === 0);

        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        const collections = await trackReplyBodies(tv, /^\/catalog\/items\/[^/]+\/collections$/, 404);
        await openDetails(tv);
        await look("Details", async () => await collections() > 0
            && await tv.page.locator('.details-editorial [data-focus="resume"]').isVisible()
            && await tv.page.locator('.details-related-placeholder, [data-focus="watchlist"]').count() === 0);

        const onDeck = await trackReplyBodies(tv, "/watch/episode%3As1e12", 200);
        await play(tv);
        await look("player", async () => await onDeck() > 0
            && await tv.page.locator('.player-overlay [data-focus="audio"]').isVisible()
            && await tv.page.locator(".player-spinner").isHidden());

        await tv.page.evaluate(() => window.webapis.avplay.listener?.onstreamcompleted());
        const finished = tv.page.locator(".player-next-up");
        await look("finished", async () => await finished.getByText(translate("upNext.finishedTitle", { title: "Movie 0001" }), { exact: true }).isVisible()
            && await finished.locator('[data-focus="deck:episode:s1e12"]').isVisible()
            && await finished.locator(".player-next-spinner").isHidden());
        assert.deepEqual(wrong, {});
    } finally { await tv.page.context().close(); }
});

for (const legacy of [false, true]) test(`The Live TV diagnostic stays private to Support & About and releases on ${legacy ? "suspension in the lowered bundle" : "Back in the modern bundle"}`, async () => {
    const { tv, violations } = await openPackage(legacy ? ageEngine : undefined);
    try {
        await signIn(tv);
        await openSettings(tv);
        for (const key of [40, 40, 40, 40, 40, RIGHT]) await tv.remote(key);
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.deepEqual(tv.fake.requests.filter(r => r.path.startsWith("/tv/")).map(r => r.path), ["/tv/capabilities"], "only the tab probe, no diagnostic reads");
        assert.equal(await tv.page.locator(".live-test").count(), 0);
        await pauseTvClock(tv);
        const session = { ...fixture("tv_live_session_ready"), channel_id: "ch-000" };
        const address = String(fixture("tv_live_session_ready").master_url);
        const path = "/tv/sessions/session-7";
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"] } });
        tv.fake.script("/tv/channels?mode=live", { status: 200, body: fixture("tv_channels_live_only") });
        tv.fake.script("/tv/channels/ch-000/session", { status: 201, body: { ...session, state: "starting", master_url: "" } });
        tv.fake.script(path, { status: 200, body: session }, { status: 204 });
        tv.fake.script(path + "/heartbeat", { status: 200, body: session }, { status: 200, body: session });
        tv.fake.script(address.slice("/api/v2".length), { status: 200, text: "#EXTM3U\n#EXTINF:5,\ns.ts" });
        await tv.remote(10252);
        const panel = tv.page.locator(".live-test");
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/tv/channels/ch-000/session") && !tv.pendingReplies, "live start");
        assert.match(await panel.innerText(), /Tuning/);
        await jumpUntil(tv, 1000, () => tv.page.evaluate(() => window.webapis.avplay.pendingPrepares === 1), "preflight and AVPlay preparation");
        await tv.page.evaluate(() => {
            const av = window.webapis.avplay;
            av.finishPrepare();
            av.tick(0);
            av.tick(500);
            av.listener!.onbufferingstart();
            av.listener!.onbufferingcomplete();
        });
        await tv.jump(3000);
        const overlay = panel.locator(".player-overlay");
        assert.equal(await overlay.isVisible(), false);
        await tv.remote(40);
        assert.equal(await overlay.isVisible(), true);
        assert.match(await overlay.innerText(), /Rebuffering 1/);
        await tv.remote(40);
        assert.equal(await overlay.isVisible(), false);
        await tv.remote(10252);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PAUSED");
        await tv.remote(10252);
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "PLAYING");
        assert.equal(await tv.page.locator(".settings:visible").count(), 0);
        if (legacy) await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        else await tv.remote(BACK);
        await tv.eventually(async () => tv.fake.requests.some(r => r.path === path && r.method === "DELETE"), "release the session");
        assert.equal(await tv.page.evaluate(() => window.webapis.avplay.state), "NONE");
        const stats = await panel.innerText();
        assert.ok(!stats.includes(address) && !tv.console.some(line => line.includes(address)));
        for (const value of ["h264", "1920×1080", "aac", "0:03", "Rebuffering 1", "It was stopped."]) assert.ok(stats.includes(value), value);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.equal(await panel.count(), 0);
        assert.equal(violations.length, 0);
        assert.equal(tv.console.length, 0);
    } finally { await tv.page.context().close(); }
});

test("the lowered bundle requests Arabic Profile pictures once and moves left through the server's choices", async () => {
    const tv = await openTv(browser, { packaged: true, locale: "ar", prepare: ageEngine });
    try {
        const path = "/profiles/avatar-catalog?locale=ar";
        tv.fake.script(path, { status: 200, body: { categories: [
            { id: "animals", label: "حيوانات", presets: [
                { id: "farm-hen", label: "دجاجة", url: "/profile-avatars/farm-hen.png" },
                { id: "farm-cow", label: "بقرة", url: "/profile-avatars/farm-cow.png" },
            ] },
        ] } });
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.locator('[data-focus="connect"]').click();
        await approveCode(tv);
        if (await tv.screen() === "notice") await tv.page.locator('[data-focus="continue"]').click();
        await tv.page.locator('[data-focus="add-profile"]').click();
        await tv.page.locator(".profile-preset").first().waitFor();
        assert.deepEqual(bundleReads(tv), [...LEGACY].sort());
        assert.equal(await tv.page.locator(".profile-style-row").innerText(), "حيوانات");
        assert.equal(await tv.focused(), "category:animals");
        await tv.page.fill("#create-profile-name", "سارة");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "preset:0");
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "preset:1");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("button", { name: "بقرة" }).getAttribute("aria-pressed"), "true");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "create-name");
        await tv.remote(KEYBOARD_DONE);
        await tv.remote(KEYBOARD_DONE);
        assert.equal(await tv.focused(), "create-submit");
        tv.fake.script("/profiles", { status: 409 });
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("alertdialog").waitFor();
        assert.deepEqual(tv.fake.paths().filter(p => p.includes("avatar-catalog")), ["GET " + path]);
        assert.deepEqual(tv.fake.requests.filter(r => r.method === "POST" && r.path === "/profiles").map(r => r.body),
            [{ name: "سارة", avatar: "preset:farm-cow", is_child: false }]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("lowered RTL gap cards keep unwatched images and descriptions out of the rail and preview", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const settings = new FakeSettings(tv.fake);
        settings.revision = 28;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        settings.profile().set(SPOILER_IMAGE_KEY, true);
        settings.profile().set(SPOILER_OVERVIEW_KEY, true);
        tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { state: "available", allowed: true, revision: "1" } });
        const missing = { content_id: "gap:4", title: "Gap four", season_number: 1, episode_number: 4, runtime: 45, air_date: "2018-10-16", still_url: "/art/spoiler.svg", still_is_episode_still: true, overview: "Spoiler description" };
        const run = [12, 13, 14, 15].map(n => ({ ...missing, content_id: "gap:" + n, episode_number: n }));
        tv.fake.script("/catalog/items/series%3As1-S1/unavailable-episodes", { status: 200, body: { items: [
            missing, { ...missing, content_id: "gap:5", title: "Gap five", episode_number: 5, air_date: "2099-10-16" }, ...run,
        ] } });
        tv.fake.script("/catalog/items/series%3As1-S1/request-state", { status: 503 });
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        await tv.page.locator('[data-section="recently_added"] [data-focus="series:s1"]').first().click();
        await tv.page.locator('[data-focus="gap:4"]').focus();
        for (const [id, title, tag] of [["gap:4", "Gap four", "مفقودة"], ["gap:5", "Gap five", "قادمة"]]) {
            await tv.eventually(async () => await tv.focused() === id && (await tv.page.locator(".details-hero .browse-overview").textContent()) === title, "RTL gap preview");
            assert.equal(await tv.page.locator(":focus").evaluate(node => getComputedStyle(node).direction), "rtl");
            assert.ok((await tv.page.locator(":focus").textContent())?.includes(tag!));
            assert.doesNotMatch(await tv.page.locator(".details-series-scene").innerHTML(), /spoiler\.svg|Spoiler description/);
            assert.equal(await tv.page.locator('[data-focus="request-season"], [data-focus="next-episode"]').count(), 0);
            await tv.page.keyboard.press("Enter");
            assert.equal(await tv.focused(), id);
            if (id === "gap:4") await tv.remote(LEFT);
        }
        assert.match(await tv.page.locator(":focus .details-gap-note").innerText(), /خلال/);
        assert.equal(await tv.page.locator('[data-focus="airs"]').isDisabled(), true);
        const start = "gap-run:gap:12";
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), start);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator('[data-gap="fold"]').count() === 2, "both Fold controls");
        assert.equal(await tv.focused(), start);
        assert.equal(await tv.page.locator(":focus .details-gap-fold-label").innerText(), "طيّ");
        assert.equal(await tv.page.locator(".details-hero .details-source").last().innerText(), "م01ح12–ح15");
        for (const key of ["gap:12", "gap:13", "gap:14", "gap:15", "gap-run-end:" + start]) {
            await tv.remote(LEFT);
            assert.equal(await tv.focused(), key);
        }
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === start, "the stack regains focus");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "gap:5");
        assert.doesNotMatch(await tv.page.locator(".details-series-scene").innerHTML(), /spoiler\.svg|Spoiler description/);
        assert.equal(tv.fake.requests.filter(r => r.path === "/requests").length, 0);
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const rtl of [true, false]) test("Live search mirrors Clear, Cancel and the On Now button in " + (rtl ? "Arabic" : "English"), async () => {
    const { tv, violations } = await openPackage(rtl ? ageEngine : undefined);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        if (rtl) settings.profile().set(APP_LANGUAGE_KEY, "ar");
        const button = (name: string) => tv.page.locator('[data-focus="' + name + '"]');
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live", "scheduled"] } });
        tv.fake.extraRoutes.push((_, path) => path.startsWith("/tv/on-now?") ? { status: 200, body: fixture("tv_on_now") } : undefined);
        await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
        await signIn(tv);
        await pauseTvClock(tv);
        await button("live").focus();
        await tv.page.keyboard.press("Enter");
        await button("channel:ch-000").waitFor();
        const grid = await button("onNow").locator("svg path").getAttribute("d");
        await button("search-live").click();
        await button("live-query").fill("news");
        await tv.jump(260);
        await tv.eventually(async () => await tv.page.locator(".live-search-card:enabled").count() > 0, "matching channels");
        const clear = button("clear-query"), cancel = button("cancel"), apply = button("apply-search");
        const a = (await clear.boundingBox())!, b = (await cancel.boundingBox())!;
        assert.equal(rtl ? a.x - b.x - b.width : b.x - a.x - a.width, 20);
        assert.equal(await clear.locator("svg").count(), 1);
        assert.equal(await apply.locator("svg").count(), 2);
        assert.equal(await apply.locator("svg path").first().getAttribute("d"), grid);
        assert.equal(await apply.locator("svg").last().evaluate(icon => getComputedStyle(icon).transform !== "none"), rtl);
        await tv.remote(40);
        assert.equal(await tv.focused(), "clear-query");
        await tv.remote(rtl ? LEFT : RIGHT);
        assert.equal(await tv.focused(), "cancel");
        await tv.remote(rtl ? RIGHT : LEFT);
        assert.equal(await tv.focused(), "clear-query");
        await tv.page.keyboard.press("Enter");
        assert.equal(await button("live-query").inputValue(), "");
        assert.equal(await tv.focused(), "live-query");
        assert.deepEqual(violations, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered Arabic player skips in physical directions without focusing the timeline", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        await signIn(tv);
        await tv.page.locator('html[dir="rtl"]').waitFor();
        await openDetails(tv);
        await play(tv);
        await pauseTvClock(tv);
        await tv.remote(BACK);
        const seeks = () => tv.page.evaluate(() => window.webapis.avplay.calls.filter(call => call.startsWith("seekTo")));
        const before = await seeks();
        await tv.remote(RIGHT);
        assert.deepEqual(await seeks(), [...before, "seekTo 30000"]);
        await tv.page.evaluate(() => window.webapis.avplay.finishSeek());
        await tv.remote(LEFT);
        await tv.jump(350);
        assert.deepEqual(await seeks(), [...before, "seekTo 30000", "seekTo 20000"]);
        assert.equal(await tv.focused(), "player");
        assert.equal(await tv.page.locator(".player-bar").evaluate(bar => getComputedStyle(bar).direction), "ltr");
        assert.equal(await tv.page.locator(".player-transport:visible, .player-footer:visible").count(), 0);
        await tv.remote(38);
        assert.equal(await tv.focused(), "pause");
        const row = tv.page.locator(".player-transport");
        assert.equal(await row.evaluate(node => getComputedStyle(node).direction), "ltr");
        assert.deepEqual(await row.locator("button:visible").evaluateAll(nodes => nodes.map(node => node.getAttribute('data-focus'))), ["pause", "subtitles", "audio", "playback"]);
        assert.equal(await tv.page.locator(".player-footer").evaluate(node => node.getBoundingClientRect().right), 1840);
        assert.equal(await tv.page.locator(".player-clock").evaluate(node => node.getBoundingClientRect().left), 80);
        if (process.env.PLAYER_CAPTURE_DIR) await tv.page.screenshot({ path: process.env.PLAYER_CAPTURE_DIR + "/arabic-legacy.png", animations: "disabled", omitBackground: true });
        assert.deepEqual(bundleReads(tv), LEGACY);
        assert.deepEqual(violations, []);
    } finally { await tv.page.context().close(); }
});

for (const rtl of [true, false]) test("Live search mirrors Clear, Cancel and the On Now button in " + (rtl ? "Arabic" : "English"), async () => {
    const { tv, violations } = await openPackage(rtl ? ageEngine : undefined);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        if (rtl) settings.profile().set(APP_LANGUAGE_KEY, "ar");
        const button = (name: string) => tv.page.locator('[data-focus="' + name + '"]');
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live", "scheduled"] } });
        tv.fake.extraRoutes.push((_, path) => path.startsWith("/tv/on-now?") ? { status: 200, body: fixture("tv_on_now") } : undefined);
        await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
        await signIn(tv);
        await pauseTvClock(tv);
        await button("live").focus();
        await tv.page.keyboard.press("Enter");
        await button("channel:ch-000").waitFor();
        const grid = await button("onNow").locator("svg path").getAttribute("d");
        await button("search-live").click();
        await button("live-query").fill("news");
        await tv.jump(260);
        await tv.eventually(async () => await tv.page.locator(".live-search-card:enabled").count() > 0, "matching channels");
        const clear = button("clear-query"), cancel = button("cancel"), apply = button("apply-search");
        const a = (await clear.boundingBox())!, b = (await cancel.boundingBox())!;
        assert.equal(rtl ? a.x - b.x - b.width : b.x - a.x - a.width, 20);
        assert.equal(await clear.locator("svg").count(), 1);
        assert.equal(await apply.locator("svg").count(), 2);
        assert.equal(await apply.locator("svg path").first().getAttribute("d"), grid);
        assert.equal(await apply.locator("svg").last().evaluate(icon => getComputedStyle(icon).transform !== "none"), rtl);
        await tv.remote(40);
        assert.equal(await tv.focused(), "clear-query");
        await tv.remote(rtl ? LEFT : RIGHT);
        assert.equal(await tv.focused(), "cancel");
        await tv.remote(rtl ? RIGHT : LEFT);
        assert.equal(await tv.focused(), "clear-query");
        await tv.page.keyboard.press("Enter");
        assert.equal(await button("live-query").inputValue(), "");
        assert.equal(await tv.focused(), "live-query");
        assert.deepEqual(violations, []);
    } finally { await tv.page.context().close(); }
});

for (const legacy of [true, false]) test(`the ${legacy ? "lowered" : "modern"} Arabic Live grid and channel controls mirror and return to the selected channel`, async () => {
    const { tv, violations } = await openPackage(legacy ? ageEngine : undefined);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        const onNow = { status: 200, body: fixture("tv_on_now") };
        tv.fake.script("/tv/capabilities", { status: 200, body: fixture("tv_capabilities_available") });
        tv.fake.script("/tv/on-now?limit=100", onNow, onNow);
        tv.fake.script("/tv/channels", { status: 200, body: fixture("tv_channels_list") });
        tv.fake.script("/tv/channels/ch-001/tune", { status: 200, body: fixture("tv_tune_unavailable") });
        await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
        await signIn(tv);
        await tv.page.locator('html[dir="rtl"]').waitFor();
        await tv.page.locator('[data-focus="live"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "channel:ch-000", "Arabic channel row");
        const tiles = tv.page.locator(".browse .live-tv-card");
        const bounds = await tiles.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
        assert.ok(bounds[0]!.left > bounds[1]!.left);
        assert.deepEqual(await tiles.evaluateAll(nodes => nodes.slice(0, 2).map(node => (node as HTMLElement).offsetTop)), [12, 12]);
        assert.ok(bounds[0]!.bottom <= 1080);
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "channel:ch-001");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "guide" && !tv.pendingReplies, "long wait on channel row");
        await pauseTvClock(tv);
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "channels");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "guide");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "next-channel");
        await tv.down(40);
        await tv.jump(500);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.down(40);
        assert.equal(await tv.focused(), "station:ch-001");
        await tv.up(40);
        await tv.remote(38);
        assert.equal(await tv.focused(), "station:ch-000");
        const drawer = tv.page.locator(".channel-drawer");
        assert.equal(await drawer.evaluate(node => getComputedStyle(node).direction), "rtl");
        assert.equal(await drawer.evaluate(node => node.getBoundingClientRect().right), 780);
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "browser:all");
        assert.equal(await tv.page.locator(".channel-menu").evaluate(node => node.getBoundingClientRect().right), 780);
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "station:ch-000");
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "schedule:now");
        await tv.eventually(async () => !tv.pendingReplies, "Arabic programme schedule");
        await tv.page.clock.runFor(32); // The legacy selector marks settle on the next animation frame.
        for (const selector of [".channel-preview-title", ".channel-preview-detail", ".channel-drawer > h1 span:first-of-type", ".channel-schedule h1"]) {
            assert.deepEqual(await tv.page.locator(selector).evaluate(node => {
                const style = getComputedStyle(node);
                return [style.textAlign, style.unicodeBidi];
            }), ["right", "plaintext"], selector);
        }
        assert.equal(await tv.page.locator(".channel-schedule button").count(), 2);
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "station:ch-000");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "next-channel");
        await tv.remote(BACK);
        await tv.eventually(async () => await tv.focused() === "channel:ch-001", "selected channel");
        assert.deepEqual(bundleReads(tv), legacy ? LEGACY : MODERN);
        assert.deepEqual(violations, []);
    } finally { await tv.page.context().close(); }
});

for (const legacy of [true, false]) for (const rtl of [true, false]) test(
    `the ${legacy ? "lowered" : "modern"} ${rtl ? "Arabic" : "English"} Guide restores focus after scrolling and shows pictures only in the preview`, async () => {
    const { tv, violations } = await openPackage(legacy ? ageEngine : undefined);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        if (rtl) settings.profile().set(APP_LANGUAGE_KEY, "ar");
        const forward = rtl ? LEFT : RIGHT, back = rtl ? RIGHT : LEFT;
        let revision = 1;
        tv.fake.extraRoutes.push((_method, path) => {
            if (path === "/tv/capabilities") return { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"] } };
            if (!path.startsWith("/tv/guide?")) return undefined;
            const query = new URLSearchParams(path.split("?")[1]);
            const start = query.get("start")!, end = query.get("end")!;
            const later = new Date(Date.parse(start) + 3 * 3600000).toISOString();
            const channel = { id: "abc", name: "News", mode: "live", favorite: true, listed: true };
            const summary = { media_item_id: "episode:news", type: "episode", title: "Bulletin " + revision,
                genres: [], overview: "Headlines", backdrop_url: "/art/bulletin" };
            const program = { ...fixture("tv_program_read"), channel_id: "abc", start_at: later, end_at: end,
                title: summary.title, media_item_id: summary.media_item_id };
            return { status: 200, body: { ...fixture("tv_guide_page"), start, end, server_time: start, lineup_revision: String(revision),
                summaries: { [summary.media_item_id]: summary }, page: { has_more: false }, items: [
                    { channel, cells: [{ start_at: start, end_at: later, status: "unavailable" },
                        { start_at: later, end_at: end, status: "program", program }] },
                    { channel: { ...channel, id: "xyz" }, cells: [{ start_at: start, end_at: end, status: "unavailable" }] },
                ] } };
        });
        await signIn(tv);
        await pauseTvClock(tv);
        assert.deepEqual(bundleReads(tv), legacy ? LEGACY : MODERN);
        if (rtl) await tv.page.locator('html[dir="rtl"]').waitFor();
        await tv.page.locator('[data-focus="live"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "channel:abc", "Guide station");
        const bounds = await tv.page.locator(".guide-row button").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
        const left = bounds[rtl ? 1 : 0]!, right = bounds[rtl ? 0 : 1]!;
        assert.ok(right.left > left.right);
        assert.ok(right.right <= 1920 && left.left >= 0);
        await tv.remote(forward);
        assert.match((await tv.focused())!, /^program:abc:/);
        await tv.remote(forward);
        const focused = await tv.focused();
        assert.equal(await tv.page.locator(":focus .guide-program").textContent(), "Bulletin 1");
        await tv.remote(40);
        assert.match((await tv.focused())!, /^program:xyz:/);
        await tv.remote(38);
        assert.equal(await tv.focused(), focused);
        revision++;
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.eventually(async () => await tv.page.locator(":focus .guide-program").textContent() === "Bulletin 2", "refreshed programme");
        assert.equal(await tv.focused(), focused);
        await tv.jump(180);
        await tv.eventually(() => tv.page.locator(".guide-art img").evaluate(img => (img as HTMLImageElement).naturalWidth > 0), "focused picture");
        assert.equal(await tv.page.locator(".guide-cell img, .guide-cell .guide-thumb").count(), 0);
        assert.equal(await tv.page.locator(":focus .guide-label").evaluate(node => node.clientWidth), 1116);
        await tv.remote(back);
        await tv.remote(back);
        assert.equal(await tv.focused(), "channel:abc");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "guide");
        tv.fake.extraRoutes.unshift((_, path) => {
            if (path === "/tv/groups") return { status: 200, body: { ...fixture("tv_groups_list"), lineup_revision: String(revision) } };
            if (path === "/tv/collections?include_hidden=true") return { status: 200, body: { ...fixture("tv_collections_list_with_hidden"), lineup_revision: String(revision) } };
            if (!path.startsWith("/tv/guide?") || !path.includes("program_kind=movie")) return;
            const q = new URLSearchParams(path.split("?")[1]);
            const start = q.get("start")!, end = q.get("end")!;
            const channel = { id: "film", name: "Movies", mode: "live", favorite: false, listed: true };
            const program = { ...fixture("tv_program_read"), channel_id: "film", kind: "movie", start_at: start, end_at: end };
            return { status: 200, body: { ...fixture("tv_guide_page"), start, end, server_time: start, search_revision: "movie",
                page: { has_more: false }, position: { offset: 0, total: 1 }, items: [
                    { channel, cells: [{ start_at: start, end_at: end, status: "program", program }] },
                ] } };
        });
        await tv.remote(forward);
        await tv.remote(forward);
        assert.equal(await tv.focused(), "scope");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "all");
        await tv.remote(38);
        assert.equal(await tv.focused(), "guide-color");
        await tv.remote(38);
        assert.equal(await tv.focused(), "program-kind");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "kind:all");
        await tv.remote(40);
        assert.equal(await tv.focused(), "kind:movie");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.focused() === "channel:film", "first movie");
        const movie = rtl ? "فيلم" : "Movie";
        assert.equal(await tv.page.locator('[data-focus="scope"] bdi').innerText(), movie);
        assert.ok((await tv.page.locator(".browse .guide-cell").getAttribute("aria-label"))?.includes(movie));
        assert.equal(tv.fake.requests.filter(r => r.path.includes("program_kind=")).length, 1);
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered Arabic channel failure card reaches every action with mirrored arrows", async () => {
    const { tv } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"] } });
        const items = ["a", "b"].map(id => ({ id, name: id, mode: "live", listed: true, favorite: false }));
        tv.fake.script("/tv/on-now?limit=100", { status: 200, body: { ...fixture("tv_on_now"), items: items.map(channel => ({ channel })) } });
        tv.fake.script("/tv/channels", { status: 200, body: { ...fixture("tv_channels_list"), items } });
        tv.fake.script("/tv/channels/a/tune", problem(409, "tv_stream_limit_reached", "private"));
        await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
        await signIn(tv);
        await tv.page.locator('[data-focus="live"]').click();
        await tv.page.locator('[data-focus="channel:a"]').click();
        await tv.eventually(async () => await tv.focused() === "retry", "Try again");
        assert.deepEqual(bundleReads(tv), LEGACY);
        assert.equal(await tv.page.locator(".channel-player").getAttribute("dir"), "rtl");
        for (const target of ["previous-channel", "next-channel", "guide", "channels"]) {
            await tv.remote(LEFT);
            assert.equal(await tv.focused(), target);
        }
        for (const target of ["guide", "next-channel", "previous-channel", "retry"]) {
            await tv.remote(RIGHT);
            assert.equal(await tv.focused(), target);
        }
        assert.equal(tv.fake.requests.filter(r => r.path.endsWith("/tune")).length, 1);
    } finally { await tv.page.context().close(); }
});

for (const legacy of [false, true]) test(`Always on saves the whole pair on retry and restores Behavior on the ${legacy ? "lowered" : "modern"} bundle`, async () => {
    const { tv, violations } = await openPackage(legacy ? ageEngine : undefined);
    const settings = new FakeSettings(tv.fake);
    settings.revision = 32;
    settings.profileSubtitles = true;
    settings.subtitleLanguages = ["ar", "en"];
    settings.profile().set(APP_LANGUAGE_KEY, "ar");
    const path = "/profiles/p-owner";
    const hold = tv.fake.hold(path, true);
    try {
        await signIn(tv);
        await openSettings(tv);
        assert.equal(tv.packageReads.includes("js/main-legacy.js"), legacy);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await tv.page.locator('[data-focus="subtitle-mode"]').focus();
        const start = tv.fake.requests.length;
        tv.fake.script(path, problem(503, "unavailable", "Unavailable"));
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("dialog", { name: "اختيار لغة الترجمة" }).waitFor();
        assert.equal(await tv.focused(), "subtitle-language:ar");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "paired save");
        await tv.page.keyboard.press("Enter");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "subtitle-language:ar");
        hold.release();
        await tv.page.getByRole("alert").waitFor();
        assert.equal(settings.profile().has("playback.subtitle_mode"), false);
        assert.equal(settings.profile().has("playback.subtitle_language"), false);
        const read = tv.fake.hold("/settings/values?scope=profile&keys=playback.subtitle_language&keys=playback.subtitle_mode");
        assert.equal(await tv.focused(), "retry", "the remote can retry without passing disabled languages");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "both Profile values");
        assert.equal(await tv.focused(), "retry");
        read.release();
        await tv.page.locator('[data-focus="subtitle-mode"]').waitFor();
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.equal(await tv.page.locator('[data-focus="subtitle-mode"] [aria-current]').textContent(), translate("diagnostics.crashReports.always", undefined, "ar"));
        assert.equal(await tv.page.locator('[data-focus="subtitle-language"] .settings-row-value').textContent(), "ar");
        assert.deepEqual(tv.fake.requests.slice(start).filter(r => r.method !== "GET").map(r => [r.method, r.path, r.body]), Array(2).fill(["PATCH", path, { subtitle_language: "ar", subtitle_mode: "always" }]));
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { hold.release(); await tv.page.context().close(); }
});

for (const rtl of [false, true]) test(`the lowered player opens Chapters below Pause and gives Back to the buttons in ${rtl ? "Arabic" : "English"}`, async () => {
    const catalog = new FakeCatalog();
    const { tv, violations } = await openPackage(ageEngine, catalog);
    try {
        if (rtl) {
            const settings = new FakeSettings(tv.fake);
            settings.revision = 33;
            settings.profile().set(APP_LANGUAGE_KEY, "ar");
        }
        await signIn(tv);
        if (rtl) await tv.page.locator('html[dir="rtl"]').waitFor();
        await openDetails(tv);
        catalog.watchOverrides.set("movie:m0001", { versions: [{ file_id: "42", chapters: Array.from({ length: 14 }, (_, index) => ({
            index, start_seconds: 60 * index, end_seconds: 60 * (index + 1), title: "Chapter " + (index + 1),
        })) }] });
        await play(tv);
        await tv.page.locator(".player-bar-tick").first().waitFor();
        await tv.page.evaluate(() => {
            // Chromium 56 treats an options object as true instead of centring the card.
            const scroll = Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView = function () { scroll.call(this, true); };
        });
        await tv.page.locator(".shelf-text").first().waitFor();
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-chapter:0");
        const time = (await tv.page.locator(".shelf-card:focus .shelf-time").boundingBox())!;
        const caption = (await tv.page.locator(".shelf-card:focus .shelf-caption").boundingBox())!;
        assert.ok(rtl ? time.x >= caption.x + caption.width : caption.x >= time.x + time.width);
        await tv.remote(39);
        assert.equal(await tv.focused(), "shelf-chapter:1");
        for (let index = 2; index < 14; index++) {
            await tv.remote(39);
            assert.equal(await tv.focused(), "shelf-chapter:" + index);
            const box = (await tv.page.locator(".shelf-card:focus").boundingBox())!;
            assert.ok(box.x >= 12 && box.x + box.width <= 1908, "whole chapter " + (index + 1) + " stays visible");
        }
        await tv.remote(10009);
        assert.equal(await tv.focused(), "pause");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the lowered Arabic player moves left into the following season and Back restores Pause", async () => {
    const catalog = new FakeCatalog();
    catalog.fileIds.set("episode:s1e12", "42");
    const { tv, playback, violations } = await openPackage(ageEngine, catalog);
    try {
        playback.items.set("episode:s1e12", ["42"]);
        const settings = configureIntro(tv, "ask");
        settings.revision = 28;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        await signIn(tv);
        await tv.page.locator('.skyline-continue[data-focus="episode:s1e12"]').focus();
        await tv.remote(415);
        await finishPrepare(tv);
        const first = tv.page.locator('[data-focus="shelf-episode:0"]');
        await first.waitFor({ state: "attached", timeout: 5000 });
        await tv.remote(40);
        if (await tv.focused() === "shelf-chapter:0") await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-episode:0");
        const second = tv.page.locator('[data-focus="shelf-episode:1"]');
        await second.waitFor({ timeout: 5000 });
        assert.ok((await first.boundingBox())!.x > (await second.boundingBox())!.x);
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "shelf-episode:1");
        await tv.remote(40);
        assert.equal(await tv.focused(), "shelf-info");
        assert.equal(await tv.page.locator(".shelf-info").evaluate(node => getComputedStyle(node).direction), "rtl");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "shelf-details");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "shelf-info");
        await tv.remote(38);
        assert.equal(await tv.focused(), "shelf-episode:1");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "pause");
        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("lowered Arabic channel cards mirror around the playing channel and a hold returns to its card", async () => {
    const { tv, violations } = await openPackage(ageEngine);
    try {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 33;
        settings.profile().set(APP_LANGUAGE_KEY, "ar");
        const onNow = { status: 200, body: fixture("tv_on_now") };
        tv.fake.script("/tv/capabilities", { status: 200, body: fixture("tv_capabilities_available") });
        tv.fake.script("/tv/on-now?limit=100", onNow);
        tv.fake.script("/tv/channels", { status: 200, body: fixture("tv_channels_list") });
        tv.fake.script("/tv/channels/ch-000/tune", { status: 200, body: { ...fixture("tv_tune_on_air"),
            file_id: "42", media_item_id: "movie:m0001", start_position_seconds: 0 } });
        tv.fake.script("/tv/on-now?channel_id=ch-000&upcoming=5", { status: 200, body: fixture("tv_on_now_channel") });
        tv.fake.script("/tv/collections", { status: 200, body: fixture("tv_collections_list_with_hidden") });
        tv.fake.script("/tv/on-now?limit=40&around=ch-000&collection_id=col-1", onNow);
        tv.fake.script("/tv/on-now?channel_id=ch-001&upcoming=5", onNow);
        await tv.page.evaluate(() => localStorage.setItem("auger.liveView", "onNow"));
        await signIn(tv);
        await pauseTvClock(tv);
        await tv.page.locator('[data-focus="live"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="channel:ch-000"]').click();
        await finishPrepare(tv);
        await tv.remote(40);
        const first = tv.page.locator('[data-focus="more:ch-000"]');
        await first.waitFor({ timeout: 5000 });
        await tv.remote(40);
        assert.equal(await tv.focused(), "more:ch-000");
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "more:ch-001");
        assert.ok((await first.boundingBox())!.x > (await tv.page.locator(".shelf-channel:focus").boundingBox())!.x);
        await tv.page.keyboard.down("Enter");
        await tv.jump(500);
        await tv.page.keyboard.up("Enter");
        assert.equal(await tv.focused(), "channel-panel:watch");
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "channel-panel:favorite");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "more:ch-001");
        assert.deepEqual(violations, []);
        assert.deepEqual(bundleReads(tv), LEGACY);
    } finally { await tv.page.context().close(); }
});

test("the lowered bundle exits multi-library and single-library pickers downward from both columns", async () => {
    const catalog = new FakeCatalog();
    const owner = catalog.households.get("p-owner");
    assert.ok(owner);
    owner.hidden = [];
    owner.libraries.splice(
        0,
        owner.libraries.length,
        { id: "12", name: "Movies", type: "movies", sort_order: 1 },
        { id: "13", name: "TV Shows", type: "series", sort_order: 2 },
        { id: "14", name: "Anime", type: "series", sort_order: 3 },
    );
    const { tv, violations } = await openPackage(ageEngine, catalog);
    try {
        await signIn(tv);
        assert.deepEqual(bundleReads(tv), LEGACY);
        const selector = tv.page.locator(".skyline-selector:not(.skyline-flyout)");
        const flyout = tv.page.locator(".skyline-flyout");

        // Multi-library Series: verify Apple TV picker look + flyout alignment, then Down past last library exits cleanly.
        await tv.page.locator('[data-focus="series"]').focus();
        await tv.jump(250);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "library:13");
        await tv.jump(160);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "library:14");
        await tv.jump(160);
        const legacyLook = await tv.page.evaluate(() => {
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            // Finish the wall-clock open scale(0.96 -> 1) transition so settled geometry is verified even when the flyout opened mid-animation.
            for (const animation of panel.getAnimations()) animation.finish();
            const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
            const row0 = panel.querySelector<HTMLElement>('[data-focus="library:13"]')!;
            const row1 = panel.querySelector<HTMLElement>('[data-focus="library:14"]')!;
            const firstSec = fl.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
            const t0 = row0.querySelector<SVGElement>(".skyline-menu-trailing");
            const t1 = row1.querySelector<SVGElement>(".skyline-menu-trailing");
            const r1 = row1.getBoundingClientRect();
            const s0 = firstSec.getBoundingClientRect();
            return {
                headers: panel.querySelectorAll(".skyline-menu-header").length,
                row0Bg: getComputedStyle(row0).backgroundColor,
                row1Shadow: getComputedStyle(row1).boxShadow,
                t0Icon: t0?.getAttribute("data-icon"),
                t0Opacity: t0 ? getComputedStyle(t0).opacity : null,
                t1Icon: t1?.getAttribute("data-icon"),
                t1Opacity: t1 ? getComputedStyle(t1).opacity : null,
                flPadding: getComputedStyle(fl).padding,
                centerDelta: Math.abs((r1.top + r1.height / 2) - (s0.top + s0.height / 2)),
            };
        });
        assert.equal(legacyLook.headers, 0, "lowered bundle omits library picker heading");
        assert.equal(legacyLook.row0Bg, "rgba(0, 0, 0, 0)", "lowered bundle drops grey shading on unfocused active row");
        assert.equal(legacyLook.row1Shadow, "none", "lowered bundle removes outer focus glow");
        assert.equal(legacyLook.t0Icon, "checkmark");
        assert.equal(legacyLook.t0Opacity, "0.5");
        assert.equal(legacyLook.t1Icon, "chevron");
        assert.equal(legacyLook.t1Opacity, "1");
        assert.equal(legacyLook.flPadding, "10px");
        assert.ok(legacyLook.centerDelta <= 1.5, `lowered bundle flyout center delta ${legacyLook.centerDelta}px`);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await selector.isVisible(), false);
        assert.equal(await flyout.isVisible(), false);

        // Multi-library Series: Right into flyout then Down past Collections closes both panels.
        await tv.page.locator('[data-focus="series"]').focus();
        await tv.jump(250);
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "section:Recommended");
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "section:Collections");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await selector.isVisible(), false);
        assert.equal(await flyout.isVisible(), false);

        // Single-library Movies: no header, flat focus, and Down past Collections exits cleanly.
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await selector.locator(".skyline-menu-header").count(), 0);
        assert.equal(await selector.locator('[data-focus="section:Recommended"]').evaluate(n => getComputedStyle(n).boxShadow), "none");
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "section:Collections");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await selector.isVisible(), false);

        // Batch 04 lowered-bundle checks: 120 ms dwell + immediate flyout preview, Up past row 0 preview return,
        // 0 ms sideways switch to headerless For You and 52 px Profile header, and Back on non-Home keeping Home tab focus.
        await tv.page.locator('[data-focus="series"]').focus();
        await tv.jump(120);
        assert.equal(await selector.isVisible(), true, "lowered bundle opens dwell at 120ms");
        assert.equal(await flyout.isVisible(), true, "lowered bundle previews flyout immediately");
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "series", "lowered bundle Up past row 0 returns to tab");
        assert.equal(await selector.isVisible(), true, "lowered bundle keeps preview open after Up");
        await tv.page.locator('[data-focus="for_you"]').focus();
        assert.equal(await selector.isVisible(), true, "lowered bundle switches sideways to For You at 0ms");
        assert.equal(await selector.locator(".skyline-menu-header").count(), 0, "lowered bundle For You has no visible header");
        await tv.page.locator('[data-focus="profiles"]').focus();
        assert.equal(await selector.isVisible(), true, "lowered bundle switches sideways to Profile at 0ms");
        await tv.page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => undefined))));
        const legacyProfile = await selector.locator(".skyline-profile-header").evaluate(node => ({
            avatar: Math.round(node.querySelector<HTMLElement>(".navigation-avatar")!.getBoundingClientRect().width),
            serverColor: getComputedStyle(node.querySelector<HTMLElement>(".skyline-profile-server")!).color,
        }));
        assert.deepEqual(legacyProfile, { avatar: 52, serverColor: "rgba(255, 255, 255, 0.75)" });
        await tv.remote(BACK);
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('.browse[data-view="library:12"]').waitFor();
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(BACK);
        await tv.page.locator('.browse[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "home", "lowered bundle Back on non-Home tab focuses Home tab");

        assert.deepEqual(violations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
