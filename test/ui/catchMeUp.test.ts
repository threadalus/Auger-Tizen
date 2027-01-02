// Catch Me Up on the title page (silo-apple ba1fe4df, TVCatchMeUpPanel.swift): where it is offered, what it asks for, the remote and the layout.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser: Browser = suiteBrowser();
after(async () => { await browser.close(); });

const LEFT = 37, UP = 38, RIGHT = 39, DOWN = 40, BACK = 10009;
type Section = Record<string, unknown>;
interface Companion {
    capability: { status: number; recaps: boolean; state?: string };
    suggested: boolean;
    /** The file the answer is about, when it is not the one asked for. */
    fileId?: string;
    previously: Section;
    lastSeason: Section;
    soFar: Section | undefined;
    original?: { previously?: Section; soFar?: Section; earlier?: unknown };
    earlier: unknown;
    recap: { status: number; body: Section };
    readonly reads: string[];
    readonly posts: Record<string, unknown>[];
    /** Set to hold every answer until released. */
    held: (() => void)[] | undefined;
}

const episode = (number: number, title = "") => ({ id: `e${number}`, season: 1, number, title });
const said = (text: string, number: number) => ({ text, episode: episode(number), line: { text: "Leave the light on.", start_seconds: 766 } });
const soFar = (texts: readonly string[], extra: Section = {}): Section => ({ state: "ready", language: "en", up_to_seconds: 1200, exact: true, events: texts.map(text => ({ text, line: { text: "Run.", start_seconds: 95 } })), ...extra });
const NOT_EPISODE: Section = { state: "empty", reason: "not_an_episode" };
const MISSING: Section = { state: "not_started", language: "en" };

function catchTest(name: string, body: (tv: Tv, companion: Companion, details: FakeDetails) => Promise<void>, setup?: (companion: Companion, details: FakeDetails) => void, language?: string): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "browse" });
        const details = new FakeDetails();
        tv.fake.catalog = details;
        const companion: Companion = {
            capability: { status: 200, recaps: true }, suggested: true, previously: NOT_EPISODE, lastSeason: NOT_EPISODE, soFar: soFar(["They ran for the boat."]),
            earlier: { items: [] }, recap: { status: 202, body: { state: "preparing", language: "en" } }, reads: [], posts: [], held: undefined,
        };
        setup?.(companion, details);
        if (language !== undefined) {
            const settings = new FakeSettings(tv.fake);
            settings.revision = 28;
            settings.profile().set(APP_LANGUAGE_KEY, language);
        }
        await tv.page.route("**/api/v2/capabilities/watch-companion", route => route.fulfill({ status: companion.capability.status, json: { state: companion.capability.state ?? "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: companion.capability.recaps } }));
        await tv.page.route(/\/api\/v2\/watch\/[^/]+\/companion/, async route => {
            const request = route.request(), url = new URL(request.url());
            if (companion.held !== undefined) await new Promise<void>(resolve => companion.held?.push(resolve));
            if (request.method() === "POST") {
                companion.posts.push({ id: decodeURIComponent(url.pathname.split("/")[4]!), ...request.postDataJSON() as object });
                return route.fulfill({ status: companion.recap.status, json: companion.recap.body }).catch(() => undefined);
            }
            companion.reads.push(url.pathname.replace("/api/v2", "") + url.search);
            const original = url.searchParams.get("original") === "true" ? companion.original : undefined;
            if (url.pathname.endsWith("/earlier")) return route.fulfill({ json: original?.earlier ?? companion.earlier }).catch(() => undefined);
            const soFarNow = original?.soFar ?? companion.soFar;
            return route.fulfill({ json: {
                target: { content_id: decodeURIComponent(url.pathname.split("/")[4]!), file_id: companion.fileId ?? url.searchParams.get("file_id"), resume_seconds: 1200, catch_up_suggested: companion.suggested },
                chip_hidden: false, earlier_available: false, previously: original?.previously ?? companion.previously, last_season: companion.lastSeason, ...(soFarNow === undefined ? {} : { so_far: soFarNow }),
            } }).catch(() => undefined);
        });
        try {
            await tv.page.evaluate(() => window.browseHarness.connect());
            await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
            tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
            await tv.jump(5000);
            await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
            await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
            await tv.page.evaluate(() => window.browseHarness.mount());
            if (language === "ar") await tv.eventually(() => tv.page.evaluate(() => document.documentElement.dir === "rtl"), "Arabic");
            await body(tv, companion, details);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}

const ROW = '[data-focus="catch-me-up"]', PANEL = ".catch-me-up";

async function openMovie(tv: Tv): Promise<void> {
    await tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').first().click();
    await tv.page.locator('[data-focus="watchlist"][aria-pressed]').waitFor();
}

/** The one free read answers, some time after the page settled. */
async function offered(tv: Tv, companion: Companion): Promise<void> {
    await tv.eventually(async () => { if (companion.reads.length > 0) return true; await tv.jump(400); return false; }, "the offer's read");
    await tv.page.locator('[data-focus="more"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(ROW).waitFor();
}

async function openPanel(tv: Tv, companion: Companion): Promise<void> {
    await offered(tv, companion);
    companion.reads.length = 0;
    await tv.page.locator(ROW).focus();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => { if (await tv.page.locator(PANEL).count() > 0) return true; await tv.jump(30); return false; }, "the panel");
}

/** Once the panel has faded in. */
async function capture(tv: Tv, name: string): Promise<void> {
    if (process.env.PLAYER_CAPTURE_DIR === undefined) return;
    await tv.page.evaluate(() => Promise.all(document.querySelector(".catch-me-up-scrim")!.getAnimations({ subtree: true }).filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished)));
    await tv.page.screenshot({ path: `${process.env.PLAYER_CAPTURE_DIR}/${name}.png` });
}

const menuRows = (tv: Tv): Promise<(string | null)[]> => tv.page.locator(".details-more-popover [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));

catchTest("A movie's More menu offers Catch Me Up, and only opening it asks for the recap", async (tv, companion) => {
    companion.soFar = MISSING;
    await openMovie(tv);
    await offered(tv, companion);
    assert.deepEqual(companion.reads, ["/watch/movie%3Am0001/companion?file_id=42&title_page=true&app_language=en"]);
    assert.deepEqual(await menuRows(tv), ["watched", "favorites", "add-to-collection-submenu", "catch-me-up", "find-trailers"]);
    const icon = await tv.page.locator(`${ROW} .details-more-icon svg g`).boundingBox();
    assert.ok(icon!.height > 17 && icon!.height <= 24, `the sparkles are as tall as the other rows' symbols, not ${icon!.height}`);
    assert.deepEqual(companion.posts, []);
    await tv.page.locator(ROW).focus();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => { if (await tv.page.locator(PANEL).count() > 0) return true; await tv.jump(30); return false; }, "the panel");
    await tv.eventually(async () => companion.posts.length > 0, "the request");
    assert.deepEqual(companion.posts, [{ id: "movie:m0001", kind: "so_far", file_id: "42", app_language: "en" }]);
    assert.equal(await tv.focused(), "catch-me-up-play", "nothing to read yet");
    assert.equal(await tv.page.locator(".companion-wait-title").textContent(), "Writing recap…");
    await capture(tv, "movie-waiting");
    companion.soFar = soFar(["They ran for the boat."]);
    await tv.jump(3000);
    await tv.page.getByText("They ran for the boat.").waitFor();
    assert.equal(await tv.focused(), "catch-me-up-play", "later text does not move focus");
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "stop:current");
    await tv.remote(LEFT);
    await tv.remote(BACK);
    await tv.page.locator(PANEL).waitFor({ state: "detached" });
    assert.equal(await tv.focused(), "more");
    assert.equal(companion.posts.length, 1);
});

catchTest("Play in the panel is the page's own, for the episode and file of the recap", async (tv, companion) => {
    await openMovie(tv);
    await openPanel(tv, companion);
    assert.equal(await tv.focused(), "stop:current", "stored text takes focus as the panel opens");
    assert.equal(await tv.page.locator(".catch-me-up-before").textContent(), "Before you resume at 20:00");
    assert.equal(await tv.page.locator(".catch-me-up-play").textContent(), "Resume");
    assert.equal(await tv.page.locator(".catch-me-up-heading").textContent(), "So far · Up to 20:00");
    await tv.remote(LEFT);
    assert.equal(await tv.focused(), "catch-me-up-play");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.plays.length) > 0, "Play");
    const [play] = await tv.page.evaluate(() => window.browseHarness.plays);
    assert.deepEqual([play?.contentId, play?.fileId], ["movie:m0001", "42"]);
    assert.deepEqual(companion.reads.filter(path => !path.endsWith("/earlier")), ["/watch/movie%3Am0001/companion?file_id=42&title_page=true&app_language=en"]);
    assert.deepEqual(companion.posts, []);
});

catchTest("Another version is another question, and a late answer for the first never shows", async (tv, companion) => {
    companion.held = [];
    await openMovie(tv);
    await tv.eventually(async () => { if ((companion.held?.length ?? 0) > 0) return true; await tv.jump(400); return false; }, "the first read");
    await tv.page.locator('[data-focus="version"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="version:43"]').focus();
    await tv.page.keyboard.press("Enter");
    companion.suggested = false;
    const release = companion.held.splice(0);
    companion.held = undefined;
    for (const answer of release) answer();
    await tv.eventually(async () => { if (companion.reads.some(path => path.includes("file_id=43"))) return true; await tv.jump(400); return false; }, "the second read");
    await tv.page.locator('[data-focus="more"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(".details-more-popover").waitFor();
    assert.deepEqual(await menuRows(tv), ["watched", "favorites", "add-to-collection-submenu", "find-trailers"]);
    assert.deepEqual(companion.posts, []);
});

for (const [name, change] of [
    ["an old server", { capability: { status: 404, recaps: true } }], ["a refused capability", { capability: { status: 403, recaps: true } }], ["a disabled feature", { capability: { status: 200, recaps: true, state: "disabled" } }],
    ["no recaps", { capability: { status: 200, recaps: false } }], ["no suggestion", { suggested: false }], ["another file", { fileId: "43" }],
] as const) catchTest(`The page is unchanged with ${name}`, async (tv, companion) => {
    Object.assign(companion, change);
    await openMovie(tv);
    for (let step = 0; step < 4; step++) { await tv.jump(400); await tv.page.evaluate(() => undefined); }
    await tv.page.locator('[data-focus="more"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(".details-more-popover").waitFor();
    assert.deepEqual(await menuRows(tv), ["watched", "favorites", "add-to-collection-submenu", "find-trailers"]);
    assert.deepEqual(companion.posts, []);
});

const SEASON = (companion: Companion): void => {
    companion.previously = { state: "ready", language: "en", bullets: [said("They met at the light.", 1), said("The boat was gone.", 2)] };
    companion.lastSeason = { state: "empty", reason: "not_a_premiere" };
    companion.earlier = { items: [{ episode: episode(2, "Low Water"), events: [said("The boat was gone by noon.", 2)] }, { episode: episode(1, "First Light"), events: [said("They met at dawn.", 1), { text: "They spoke.", episode: episode(1) }] }] };
};

async function openSeries(tv: Tv): Promise<void> {
    await tv.page.locator('[data-section="recently_added"] [data-focus="series:s1"]').first().click();
    await tv.page.locator('[data-focus="next-episode"]:not([aria-disabled="true"])').waitFor();
}

catchTest("A series recaps the episode its Play starts, and the remote reads the season", async (tv, companion) => {
    await openSeries(tv);
    await openPanel(tv, companion);
    const id = decodeURIComponent(companion.reads[0]!.split("/")[2]!), file = new URLSearchParams(companion.reads[0]!.split("?")[1]).get("file_id");
    assert.match(companion.reads[0]!, /&title_page=true&open=last_season&app_language=en$/);
    assert.deepEqual(await tv.page.locator(".catch-me-up-heading").allTextContents(), ["Episode 1: First Light", "Episode 2: Low Water", "Episode 1, up to 20:00"]);
    assert.equal(await tv.focused(), "stop:e1");
    await tv.remote(UP);
    assert.equal(await tv.focused(), "stop:e1", "Up from the first stop stays");
    await tv.remote(DOWN);
    await tv.remote(LEFT);
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "stop:e2", "Right goes back to the stop the viewer left");
    await tv.remote(UP);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "sentence:0");
    assert.equal(await tv.page.locator(".catch-me-up-title").textContent(), "Episode 1: First Light");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.locator(".catch-me-up-cited").textContent(), "Subtitle line · S01E01 · 12:46“Leave the light on.”");
    await capture(tv, "episode-line");
    assert.equal(await tv.page.locator(".catch-me-up-cited").evaluate(node => getComputedStyle(node).borderInlineStartWidth), "0px");
    await tv.remote(BACK);
    assert.equal(await tv.page.locator(".catch-me-up-cited").count(), 0);
    assert.equal(await tv.focused(), "sentence:0");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "stop:e1", "and then to the stop it was opened from");
    await tv.remote(LEFT);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.plays.length) > 0, "Play");
    const [play] = await tv.page.evaluate(() => window.browseHarness.plays);
    assert.deepEqual([play?.contentId, play?.fileId], [id, file]);
    assert.deepEqual(companion.posts, []);
}, SEASON);

catchTest("Back from an opened stop leaves by the timeline to More", async (tv, companion) => {
    await openMovie(tv);
    await openPanel(tv, companion);
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "sentence:0");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "stop:current");
    await tv.remote(BACK);
    await tv.page.locator(PANEL).waitFor({ state: "detached" });
    await tv.jump(200);
    assert.equal(await tv.focused(), "more");
});

const LONG = Array.from({ length: 4 }, (_, index) => `${index + 1}. ${"The tide kept rising over the harbour wall. ".repeat(7).trim()}`);
catchTest("A long summary is read in rows that each fit, and every one opens its episode", async (tv, companion) => {
    await openSeries(tv);
    await openPanel(tv, companion);
    const rows = tv.page.locator('[data-focus="stop:e1"] .companion-text, [data-focus^="part:e1:"] .companion-text');
    // Two sentences of 300 letters fit in 700, and three short ones are the most a row takes.
    assert.deepEqual(await rows.allTextContents(), [LONG.slice(0, 2).join(" "), LONG.slice(2).join(" ")]);
    assert.equal(await tv.page.locator('[data-focus="stop:e2"] .companion-text').textContent(), "One. Two. Three.");
    assert.equal(await tv.page.locator('[data-focus="part:e2:1"]').textContent(), "Four.");
    await tv.remote(DOWN);
    assert.equal(await tv.focused(), "part:e1:1");
    await tv.jump(300);
    const inside = await tv.page.locator('[data-focus="part:e1:1"]').evaluate(node => { const row = node.getBoundingClientRect(), list = node.closest(".catch-me-up-rows")!.getBoundingClientRect(); return row.height <= list.height && row.top >= list.top - 1 && row.bottom <= list.bottom + 1; });
    assert.ok(inside, "the whole row is on screen");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.locator(".catch-me-up-title").textContent(), "Episode 1: First Light");
}, companion => {
    SEASON(companion);
    companion.previously = { state: "ready", language: "en", bullets: [...LONG.map(text => said(text, 1)), ...["One.", "Two.", "Three.", "Four."].map(text => said(text, 2))] };
});

catchTest("Try Again asks once more, and a recap with nothing left returns to Play", async (tv, companion) => {
    companion.soFar = MISSING;
    companion.recap = { status: 500, body: {} };
    await openMovie(tv);
    await openPanel(tv, companion);
    const retry = tv.page.locator('[data-focus="retry:so_far"]');
    await retry.waitFor();
    assert.equal(companion.posts.length, 1);
    await capture(tv, "movie-retry");
    await tv.remote(RIGHT);
    await tv.remote(DOWN);
    assert.equal(await tv.focused(), "retry:so_far");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "catch-me-up-play", "the button goes as the recap is asked for again");
    await tv.eventually(async () => companion.posts.length === 2, "the second request");
    await retry.waitFor();
    companion.soFar = { state: "empty", reason: "no_subtitles" };
    await tv.remote(RIGHT);
    await tv.remote(DOWN);
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("No text subtitles for this video.").waitFor();
    assert.equal(companion.posts.length, 2, "an answer without a recap to write asks for none");
    await tv.remote(BACK);
    await tv.page.locator(PANEL).waitFor({ state: "detached" });
    assert.equal(await tv.focused(), "resume");
});

catchTest("Show original switches the timeline both ways and keeps focus", async (tv, companion) => {
    const translation = { state: "ready", language: "en" };
    companion.soFar = soFar(["They ran for the boat."], { language: "fr", translation });
    companion.original = { soFar: soFar(["Ils ont couru vers le bateau."], { language: "fr" }) };
    await openMovie(tv);
    await openPanel(tv, companion);
    await tv.remote(DOWN);
    assert.equal(await tv.focused(), "original");
    assert.equal(await tv.page.locator('[data-focus="original"]').textContent(), "Translated from FrenchShow original");
    await capture(tv, "movie-translated");
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("Ils ont couru vers le bateau.").waitFor();
    assert.equal(await tv.focused(), "original");
    assert.equal(await tv.page.locator('[data-focus="original"]').textContent(), "Show translation");
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("They ran for the boat.").waitFor();
    assert.equal(await tv.focused(), "original");
    assert.deepEqual(companion.posts, []);
});

catchTest("Leaving the page ends the recap", async (tv, companion) => {
    companion.soFar = { state: "preparing", language: "en" };
    await openMovie(tv);
    await openPanel(tv, companion);
    await tv.page.evaluate(() => window.browseHarness.clearProfile());
    const reads = companion.reads.length;
    for (let step = 0; step < 4; step++) await tv.jump(4000);
    assert.equal(await tv.page.locator(PANEL).count(), 0);
    assert.equal(companion.reads.length, reads);
});

catchTest("The panel has Apple TV's measures", async (tv, companion) => {
    await openSeries(tv);
    await openPanel(tv, companion);
    await capture(tv, "catch-me-up");
    const box = await tv.page.evaluate(() => {
        const at = (selector: string) => { const { left, top, width, height } = document.querySelector(selector)!.getBoundingClientRect(); return [left, top, width, height].map(Math.round); };
        return { panel: at(".catch-me-up"), side: at(".catch-me-up-side"), rows: at(".catch-me-up-rows"), play: at(".catch-me-up-play").slice(3), row: at(".catch-me-up-row").slice(2, 3) };
    });
    assert.deepEqual(box, { panel: [232, 200, 1456, 680], side: [280, 248, 350, 584], rows: [678, 248, 962, 584], play: [76], row: [918] });
}, SEASON);

catchTest("Arabic mirrors the panel and the remote", async (tv, companion) => {
    await openSeries(tv);
    await openPanel(tv, companion);
    await capture(tv, "catch-me-up-ar");
    const side = await tv.page.locator(".catch-me-up-side").boundingBox(), rows = await tv.page.locator(".catch-me-up-rows").boundingBox();
    assert.ok(side!.x > rows!.x + rows!.width - 1);
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "catch-me-up-play");
    await tv.remote(LEFT);
    assert.equal(await tv.focused(), "stop:e1");
}, SEASON, "ar");
