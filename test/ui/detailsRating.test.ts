// The title page's star rating against silo-apple c4cbdeb4 (TVRatingActionButton.swift, TVDetailActions.swift, TVDetailHero.swift):
// a star button between Watchlist and More on movies and series, edited with the remote, saved with PUT and removed with DELETE.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

registerSourceCatalogs();

const BACK = 10009;
const LEFT = 37;
const UP = 38;
const RIGHT = 39;
const DOWN = 40;
const PLAY_PAUSE = 10252;
const STAR = '[data-focus="rating"]';

const browser = suiteBrowser();
after(async () => { await browser.close(); });

interface Options {
    readonly title?: string;
    readonly language?: string;
    readonly setup?: (catalog: FakeDetails) => void;
}

async function openTitle(options: Options, body: (tv: Tv, catalog: FakeDetails) => Promise<void>): Promise<void> {
    const tv = await openTv(browser, { app: "browse", locale: "en-AU" });
    const catalog = new FakeDetails();
    options.setup?.(catalog);
    tv.fake.catalog = catalog;
    if (options.language !== undefined) {
        const settings = new FakeSettings(tv.fake);
        settings.revision = 28;
        settings.profile().set(APP_LANGUAGE_KEY, options.language);
    }
    const title = options.title ?? "movie:m0001";
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => window.browseHarness.mount());
        if (options.language === "ar") await tv.eventually(async () => await tv.page.evaluate(() => document.documentElement.getAttribute("dir")) === "rtl", "Arabic layout");
        await tv.page.evaluate(id => window.browseHarness.openItem(id), title);
        await tv.page.locator(`[data-view="item:${title}"]`).waitFor();
        await tv.page.locator('[data-focus="more"]').waitFor();
        const hasWatchlist = !title.endsWith("-S1");
        if (hasWatchlist) await tv.page.locator('[data-focus="watchlist"][aria-pressed]').waitFor();
        await body(tv, catalog);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

const rowKeys = (tv: Tv): Promise<string[]> => tv.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".details-editorial .browse-actions > [data-focus]")].map(node => node.dataset.focus ?? ""));
const hint = (tv: Tv): Promise<string | null> => tv.page.evaluate(() => document.querySelector(".details-rating-hint")?.textContent ?? null);
const draft = (tv: Tv): Promise<string | null> => tv.page.locator(STAR).getAttribute("aria-valuenow");
const editing = (tv: Tv): Promise<boolean> => tv.page.locator(STAR).evaluate(node => node.classList.contains("is-editing"));
const ratingWrites = (catalog: FakeDetails): string[] => catalog.mutations.filter(mutation => mutation.includes("/ratings/"));

/** Select as the harness takes it: Chromium clicks the focused button on a real Enter. */
const select = (tv: Tv): Promise<void> => tv.page.keyboard.press("Enter");

async function focusStar(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="watchlist"]').focus();
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "rating");
}

test("a movie's star sits between Watchlist and More, and moving onto it reads and writes nothing", () => openTitle({ setup: catalog => catalog.progress.delete("movie:m0001") }, async (tv, catalog) => {
    assert.deepEqual(await rowKeys(tv), ["play", "version", "audio", "subtitles", "watchlist", "rating", "more"]);
    await tv.eventually(async () => tv.pendingReplies === 0, "page settled");
    const requests = tv.fake.requests.length;
    await focusStar(tv);
    assert.equal(await tv.page.locator(`${STAR} .details-action-label`).innerText(), "Rate");
    assert.equal(await tv.page.locator(STAR).getAttribute("aria-label"), "Rate");
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "more");
    await tv.remote(LEFT);
    assert.equal(await tv.focused(), "rating");
    assert.equal(tv.fake.requests.length, requests, "focus alone sends nothing");
    assert.deepEqual(ratingWrites(catalog), []);
}));

test("a series rates the series: the star sits between Watchlist and More and reads Rate Series", () => openTitle({ title: "series:s1" }, async tv => {
    const keys = await rowKeys(tv);
    assert.deepEqual(keys.slice(-3), ["watchlist", "rating", "more"]);
    await focusStar(tv);
    assert.equal(await tv.page.locator(`${STAR} .details-action-label`).innerText(), "Rate Series");
    await select(tv);
    assert.equal(await tv.page.locator(".details-rating-caption").innerText(), "SERIES");
    assert.equal(await hint(tv), "Rating the whole series, not this episode · Left and right to change · Select to save");
}));

for (const [title, label] of [["series:s1-S1", "a season"], ["episode:s1e11", "an episode"]] as const) {
    test(`${label} page has no star`, () => openTitle({ title }, async tv => {
        const keys = await rowKeys(tv);
        assert.equal(keys.includes("rating"), false, keys.join(","));
        assert.equal(keys.at(-1), "more");
    }));
}

test("Select opens the pill at three stars with the hint, Left and Right step half a star, and Up, Down and Play/Pause stay on it", () => openTitle({}, async (tv, catalog) => {
    await focusStar(tv);
    assert.equal(await hint(tv), null, "the idle button carries no hint");
    const rowBottom = await tv.page.locator(".details-editorial .browse-actions").evaluate(node => node.getBoundingClientRect().bottom);
    const hero = await tv.page.locator(".details-editorial").evaluate(node => node.getBoundingClientRect().height);
    await select(tv);
    assert.equal(await editing(tv), true);
    assert.equal(await tv.page.locator(STAR).getAttribute("role"), "slider");
    assert.equal(await draft(tv), "3");
    assert.equal(await tv.page.locator(".details-rating-value").innerText(), "3");
    assert.deepEqual(await tv.page.locator(".details-rating-cell").evaluateAll(cells => cells.map(cell => (cell as HTMLElement).dataset.fill)), ["full", "full", "full", "empty", "empty"]);
    assert.equal(await hint(tv), "Left and right change it by half a star · Select to save · Back to cancel");
    const line = await tv.page.locator(".details-rating-hint").evaluate(node => node.getBoundingClientRect().top);
    assert.equal(line, rowBottom + 12, "the hint hangs 12px under the row");
    assert.equal(await tv.page.locator(".details-editorial").evaluate(node => node.getBoundingClientRect().height), hero, "nothing moves");
    await tv.remote(RIGHT);
    assert.equal(await draft(tv), "3.5");
    assert.deepEqual(await tv.page.locator(".details-rating-cell").evaluateAll(cells => cells.map(cell => (cell as HTMLElement).dataset.fill)), ["full", "full", "full", "half", "empty"]);
    await tv.remote(LEFT);
    await tv.remote(LEFT);
    assert.equal(await draft(tv), "2.5");
    for (const key of [UP, DOWN, PLAY_PAUSE]) {
        await tv.remote(key);
        assert.equal(await tv.focused(), "rating");
        assert.equal(await editing(tv), true);
    }
    assert.equal(tv.fake.requests.some(request => request.path.startsWith("/ratings/")), false, "nothing is sent while editing");
    assert.deepEqual(ratingWrites(catalog), []);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 0, "Play/Pause does not play while editing");
}));

test("in Arabic Left steps toward five stars and Right back, as the mirrored pill reads", () => openTitle({ language: "ar" }, async tv => {
    await tv.page.locator('[data-focus="watchlist"]').focus();
    await tv.remote(LEFT);
    assert.equal(await tv.focused(), "rating");
    await select(tv);
    assert.equal(await draft(tv), "3");
    await tv.remote(LEFT);
    assert.equal(await draft(tv), "3.5");
    await tv.remote(RIGHT);
    await tv.remote(RIGHT);
    assert.equal(await draft(tv), "2.5");
    assert.equal(await tv.page.locator(".details-rating-value").innerText(), "٢٫٥");
    const [first, last] = await tv.page.locator(".details-rating-cell").evaluateAll(cells => [cells[0]?.getBoundingClientRect().left ?? 0, cells[4]?.getBoundingClientRect().left ?? 0]);
    assert.ok((first ?? 0) > (last ?? 0), "the first star is on the right");
}));

test("Enter saves 3.5 stars as one PUT of 7, shows Saved for three seconds and puts You ★ 3.5 on the hero line", () => openTitle({}, async (tv, catalog) => {
    await focusStar(tv);
    await select(tv);
    await tv.remote(RIGHT);
    await select(tv);
    await tv.eventually(async () => catalog.rating("movie:m0001") === 7, "rating saved");
    assert.deepEqual(ratingWrites(catalog), ['PUT /ratings/movie%3Am0001 {"rating":7}']);
    assert.equal(await editing(tv), false);
    assert.equal(await tv.focused(), "rating");
    assert.equal(await tv.page.locator(STAR).evaluate(node => node.classList.contains("is-rated")), true);
    assert.equal(await tv.page.locator(STAR).getAttribute("aria-label"), "Your rating, 3.5 of 5");
    assert.equal(await hint(tv), "Saved");
    const entry = tv.page.locator(".details-editorial .browse-meta .details-personal-rating");
    assert.equal(await entry.locator(".details-personal-rating-label").innerText(), "You");
    assert.equal(await entry.locator(".details-rating-score").innerText(), "3.5");
    await tv.jump(3000);
    await tv.eventually(async () => await hint(tv) === null, "Saved clears");
}));

test("no stars over a saved rating removes it with DELETE and the button returns to unrated", () => openTitle({ setup: catalog => catalog.setRating("movie:m0001", 2) }, async (tv, catalog) => {
    await focusStar(tv);
    assert.equal(await tv.page.locator(STAR).evaluate(node => node.classList.contains("is-rated")), true, "the profile's rating shows when the page opens");
    assert.equal(await tv.page.locator(".details-personal-rating .details-rating-score").innerText(), "1");
    await select(tv);
    assert.equal(await draft(tv), "1");
    await tv.remote(LEFT);
    await tv.remote(LEFT);
    assert.equal(await draft(tv), "0");
    assert.equal(await tv.page.locator(".details-rating-value").innerText(), "–");
    assert.equal(await hint(tv), "No rating · Select to remove it · Back to cancel");
    await select(tv);
    await tv.eventually(async () => catalog.rating("movie:m0001") === undefined, "rating removed");
    assert.deepEqual(ratingWrites(catalog), ["DELETE /ratings/movie%3Am0001"]);
    assert.equal(await tv.page.locator(STAR).evaluate(node => node.classList.contains("is-rated")), false);
    assert.equal(await tv.page.locator(".details-personal-rating").count(), 0);
    assert.equal(await hint(tv), "Rating removed");
}));

test("Back cancels the edit without leaving Details or sending anything, and the next Back leaves", () => openTitle({}, async (tv, catalog) => {
    await focusStar(tv);
    await select(tv);
    await tv.remote(RIGHT);
    await tv.remote(BACK);
    assert.equal(await tv.page.locator('[data-view="item:movie:m0001"]').count(), 1);
    assert.equal(await tv.focused(), "rating");
    assert.equal(await editing(tv), false);
    assert.equal(await hint(tv), null);
    assert.deepEqual(ratingWrites(catalog), []);
    await tv.remote(BACK);
    await tv.eventually(async () => await tv.page.locator('[data-view="item:movie:m0001"]').count() === 0, "Back leaves Details");
}));

test("a refused save shows Couldn't Update Item and the button returns to the confirmed rating", () => openTitle({ setup: catalog => { catalog.mutationFailure = problem(422, "validation_failed", "Refused"); } }, async (tv, catalog) => {
    await focusStar(tv);
    await select(tv);
    await tv.remote(RIGHT);
    await select(tv);
    await tv.page.getByText("Couldn't Update Item").waitFor();
    assert.deepEqual(ratingWrites(catalog), ['PUT /ratings/movie%3Am0001 {"rating":7}']);
    assert.equal(await tv.page.locator(STAR).evaluate(node => node.classList.contains("is-rated")), false);
    assert.equal(await tv.page.locator(".details-personal-rating").count(), 0);
    assert.equal(await hint(tv), null, "Saved goes with the refused value");
    await select(tv);
    await tv.eventually(async () => await tv.page.getByText("Couldn't Update Item").count() === 0, "alert dismissed");
}));

test("a title reopened after playback cleared the cache joins the rating write still out, so the last pick is saved", () => openTitle({}, async (tv, catalog) => {
    const answer = tv.fake.hold("/ratings/movie%3Am0001");
    await focusStar(tv);
    await select(tv);
    await tv.remote(RIGHT);
    await select(tv);
    await tv.eventually(async () => ratingWrites(catalog).length === 1, "the first write is out");
    await select(tv);
    await tv.remote(RIGHT);
    await select(tv);
    await tv.page.evaluate(() => window.browseHarness.openItem("movie:m0004"));
    const play = tv.page.locator('[data-view="item:movie:m0004"] [data-focus="play"]');
    await play.waitFor();
    await play.focus();
    await select(tv);
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length > 0), "playback starts");
    await tv.page.evaluate(() => window.browseHarness.resume());
    await tv.jump(500);
    await tv.page.evaluate(() => window.browseHarness.openItem("movie:m0001"));
    const reopened = tv.page.locator('[data-view="item:movie:m0001"]').last();
    await reopened.locator('[data-focus="watchlist"][aria-pressed]').waitFor();
    await tv.jump(200);
    assert.equal(await reopened.locator(STAR).getAttribute("aria-label"), "Your rating, 4 of 5", "the reopened page shows the value queued on the first page");
    await reopened.locator('[data-focus="watchlist"]').focus();
    await tv.remote(RIGHT);
    await select(tv);
    await tv.remote(RIGHT);
    await select(tv);
    await tv.jump(200);
    assert.deepEqual(ratingWrites(catalog), ['PUT /ratings/movie%3Am0001 {"rating":7}'], "nothing more is sent while the first write is out");
    answer.release();
    await tv.eventually(async () => ratingWrites(catalog).length === 2, "the newest pick is sent");
    await tv.jump(500);
    assert.deepEqual(ratingWrites(catalog), ['PUT /ratings/movie%3Am0001 {"rating":7}', 'PUT /ratings/movie%3Am0001 {"rating":9}']);
    assert.equal(catalog.rating("movie:m0001"), 9);
}));

test("a series reopened after playback cleared the cache still offers its next episode, not the one last highlighted", () => openTitle({ title: "series:s1" }, async tv => {
    const view = () => tv.page.locator('[data-view="item:series:s1"]').last();
    const next = async () => (await view().locator('[data-focus="next-episode"]').innerText()).replace(/\s+/g, " ");
    await view().locator('[data-focus="episode:s1e11"]').waitFor();
    await tv.eventually(async () => !(await next()).includes("Loading"), "the next episode");
    const first = await next();
    await view().locator('[data-focus="next-episode"]').focus();
    await tv.remote(DOWN);
    await tv.remote(DOWN);
    await tv.jump(300);
    await tv.remote(RIGHT);
    await tv.jump(300);
    await tv.remote(RIGHT);
    await tv.jump(2000);
    assert.notEqual(await next(), first, "highlighting an episode moves Play to it");
    await tv.remote(BACK);
    await tv.jump(500);
    await tv.page.evaluate(() => window.browseHarness.openItem("movie:m0004"));
    const play = tv.page.locator('[data-view="item:movie:m0004"] [data-focus="play"]');
    await play.waitFor();
    await play.focus();
    await select(tv);
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length > 0), "playback starts");
    await tv.page.evaluate(() => window.browseHarness.resume());
    await tv.jump(500);
    await tv.remote(BACK);
    await tv.jump(500);
    await tv.page.evaluate(() => window.browseHarness.openItem("series:s1"));
    await view().locator('[data-focus="episode:s1e11"]').waitFor();
    await tv.jump(2000);
    await tv.eventually(async () => !(await next()).includes("Loading"), "the next episode again");
    assert.equal(await next(), first);
}));
