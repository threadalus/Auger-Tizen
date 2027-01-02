import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { problem, type Reply } from "../native/support/fakeSilo.ts";
import { afterPaint, homeDetailsRead, jumpUntil, suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const PROGRESS_STAMP = "2026-11-01T09:30:00Z";

/** Home rows carry `user_state` and Continue Watching's progress stamp; dismissals hide cards as the server does. */
class HomeMenuFake extends FakeDetails {
    readonly dismissals: { surface: string; id: string; body: Record<string, unknown> | undefined }[] = [];
    dismissalFailure: Reply | undefined;
    private readonly dismissed = new Set<string>();

    constructor() {
        super();
        this.add({ id: "audiobook:tide", type: "audiobook", title: "Tide Tables", libraryId: "14" });
        const home = this.households.get("p-owner");
        assert.ok(home);
        home.sections = [
            { id: "continue_watching", title: "Continue Watching", items: ["movie:m0001", "episode:s1e12"] },
            { id: "next_up", title: "Next Up", items: ["episode:s2e11"] },
            { id: "recently_added", title: "Recently Added", items: ["movie:m0002", "movie:m0004", "series:s2", ...Array.from({ length: 8 }, (_, index) => `movie:m${String(index + 5).padStart(4, "0")}`)] },
            { id: "audiobooks", sectionType: "recently_added_audiobooks", title: "Recently Added Audiobooks", items: ["audiobook:tide"] },
        ];
    }

    override route(method: string, path: string, profileId: string | undefined, body?: Record<string, unknown>): Reply | undefined {
        const url = new URL(path, "https://example.test");
        const dismissal = /^\/home\/dismissals\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (dismissal !== null && method === "PUT") {
            const id = decodeURIComponent(dismissal[2] ?? "");
            this.dismissals.push({ surface: dismissal[1] ?? "", id, body });
            if (this.dismissalFailure !== undefined) { const failure = this.dismissalFailure; this.dismissalFailure = undefined; return failure; }
            this.dismissed.add(id);
            return { status: 204 };
        }
        const reply = super.route(method, path, profileId, body);
        if (method !== "GET" || url.pathname !== "/home/sections" || reply?.status !== 200) return reply;
        const response = reply.body as { sections: { section_type: string; items: Record<string, unknown>[] }[] };
        const hidden = (card: Record<string, unknown>): boolean => this.dismissed.has(String(card.content_id)) || this.dismissed.has(String(card.series_id));
        // Only the card menu's own writes count; the base fake marks season 1 as watched for Details.
        const watched = (id: string): boolean => this.personalMembers(profileId, "watched").has(id);
        return { status: 200, body: { ...response, sections: response.sections.map(section => ({ ...section, items: section.items
            .filter(card => !hidden(card) && !(section.section_type === "continue_watching" && watched(String(card.content_id))))
            .map(card => ({ ...card,
                ...(section.section_type === "continue_watching" && card.position_seconds !== undefined ? { progress_updated_at: PROGRESS_STAMP } : {}),
                user_state: { played: watched(String(card.content_id)), is_favorite: this.personalMembers(profileId, "favorites").has(String(card.content_id)), in_watchlist: this.personalMembers(profileId, "watchlist").has(String(card.content_id)) } })) }))
            .filter(section => section.items.length > 0) } };
    }
}

async function start(tv: Tv, catalog = new HomeMenuFake()): Promise<HomeMenuFake> {
    tv.fake.catalog = catalog;
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    // The menus cover the audiobook card too, which only an opted-in Browse shows.
    await tv.page.evaluate(() => { window.browseHarness.allowAudiobooks = true; window.browseHarness.mount(); });
    await tv.page.locator('[data-section="continue_watching"] .browse-card').first().waitFor();
    await homeDetailsRead(tv);
    // A late Home answer repaints the rows and swaps the card the test is about to hold; no test holds a reply before this returns.
    await tv.eventually(async () => tv.pendingReplies === 0, "Home reads answered");
    await afterPaint(tv);
    return catalog;
}

const card = (tv: Tv, section: string, id: string) => tv.page.locator(`[data-section="${section}"] [data-focus="${id}"]`);
const menu = (tv: Tv) => tv.page.getByRole("menu");
const rows = (tv: Tv) => menu(tv).getByRole("menuitem").evaluateAll(nodes => nodes.map(node => node.textContent ?? ""));

async function hold(tv: Tv, section: string, id: string): Promise<void> {
    await card(tv, section, id).focus();
    await tv.down(13);
    await tv.jump(500);
    await tv.up(13);
    await menu(tv).waitFor();
}

test("Home card menus list Apple's rows, labels, icons and order for each card type, with no title or loading rows", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const reads = tv.fake.requests.length;
        await hold(tv, "continue_watching", "movie:m0001");
        assert.deepEqual(await rows(tv), [
            "Mark as Watched", "Add to Favorites", "Add to Watchlist", "Remove from Continue Watching",
        ]);
        assert.equal(await menu(tv).getAttribute("aria-label"), "Movie 0001");
        assert.equal(await menu(tv).locator("h1, h2").count(), 0, "the menu has no title");
        assert.equal(await menu(tv).locator(".card-menu-icon svg").count(), 4, "every action has its symbol");
        assert.equal(await menu(tv).locator('[data-focus="remove"]').getAttribute("class").then(value => value?.includes("card-menu-destructive")), true);
        assert.equal(tv.fake.requests.slice(reads).filter(request => request.path.startsWith("/catalog/items/")).length, 0, "the menu opens from the row's data");
        await tv.remote(10009);
        // A Continue Watching card without a progress stamp is a merged Next Up card (HomeDismissal).
        await hold(tv, "continue_watching", "episode:s1e12");
        assert.deepEqual(await rows(tv), ["Mark as Watched", "Add to Favorites", "Add to Watchlist", "Remove from Next Up"]);
        await tv.remote(10009);
        await hold(tv, "next_up", "episode:s2e11");
        assert.deepEqual(await rows(tv), ["Mark as Watched", "Add to Favorites", "Add to Watchlist", "Remove from Next Up"]);
        await tv.remote(10009);
        await hold(tv, "recently_added", "movie:m0002");
        assert.deepEqual(await rows(tv), ["Mark as Watched", "Add to Favorites", "Add to Watchlist"]);
        await tv.remote(10009);
        await hold(tv, "audiobooks", "audiobook:tide");
        assert.deepEqual(await rows(tv), ["Mark as Watched", "Add to Favorites", "Add to Watchlist"], "square audiobook cards keep Home's watched row");
        await tv.remote(10009);
        assert.equal(await tv.page.getByText(/Loading card actions|Try again|Close|Episode information/).count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Home card menu opens beside its card, moves only vertically, and Back returns focus to the card", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await hold(tv, "recently_added", "movie:m0002");
        assert.equal(await tv.page.locator(".card-menu-scrim").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)", "the menu does not dim Home");
        await menu(tv).evaluate(node => { for (const animation of node.getAnimations()) animation.finish(); });
        const origin = await card(tv, "recently_added", "movie:m0002").boundingBox();
        const panel = await menu(tv).boundingBox();
        assert.ok(origin !== null && panel !== null);
        assert.ok(panel.x >= origin.x + origin.width, "the menu sits to the right of the card");
        assert.equal(Math.round(panel.width), 560, "560px TVActionPopoverMenu panel");
        assert.equal(await card(tv, "recently_added", "movie:m0002").evaluate(node => node.classList.contains("card-menu-open")), true);
        assert.equal(await tv.focused(), "watched");
        await tv.remote(40);
        assert.equal(await tv.focused(), "favorites");
        await tv.remote(39);
        assert.equal(await tv.focused(), "favorites", "Right does nothing");
        await tv.remote(37);
        assert.equal(await tv.focused(), "favorites", "Left does nothing");
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "watchlist", "Down stops at the last row");
        await tv.remote(38);
        assert.equal(await tv.focused(), "favorites");
        await tv.remote(10009);
        assert.equal(await menu(tv).count(), 0);
        assert.equal(await tv.focused(), "movie:m0002");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("choosing a row closes the menu, and the next menu shows the changed favorite and watchlist state", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        await hold(tv, "recently_added", "movie:m0002");
        const homeReads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length;
        const before = homeReads();
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        assert.equal(await menu(tv).count(), 0, "a chosen row closes the menu");
        await jumpUntil(tv, 250, async () => catalog.mutations.includes("PUT /favorites/movie%3Am0002") && homeReads() > before, "favorite write and Home read");
        await card(tv, "recently_added", "movie:m0002").waitFor();
        // The reread's answer unlocks the card's rows; a row pressed before it lands does nothing.
        await tv.eventually(async () => tv.pendingReplies === 0, "Home reread answered");
        assert.equal(await tv.focused(), "movie:m0002");
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Remove from Favorites" }).waitFor();
        const watchlistBefore = homeReads();
        await menu(tv).getByRole("menuitem", { name: "Add to Watchlist" }).click();
        await jumpUntil(tv, 250, async () => catalog.mutations.includes("PUT /watchlist/movie%3Am0002") && homeReads() > watchlistBefore, "watchlist write and Home read");
        await card(tv, "recently_added", "movie:m0002").waitFor();
        await tv.eventually(async () => tv.pendingReplies === 0, "Home reread answered");
        await hold(tv, "recently_added", "movie:m0002");
        assert.deepEqual(await rows(tv), ["Mark as Watched", "Remove from Favorites", "Remove from Watchlist"]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Mark as Watched and Remove take the card out of the playback rows and read Home again", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        const homeReads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length;
        let before = homeReads();
        await hold(tv, "continue_watching", "movie:m0001");
        await menu(tv).getByRole("menuitem", { name: "Mark as Watched" }).click();
        await tv.eventually(async () => await card(tv, "continue_watching", "movie:m0001").count() === 0, "watched card leaves Continue Watching");
        assert.deepEqual(catalog.mutations, ["POST /watched/movie%3Am0001"]);
        await jumpUntil(tv, 250, async () => homeReads() > before, "Home read again");
        await card(tv, "continue_watching", "episode:s1e12").waitFor();
        assert.notEqual(await tv.focused(), null, "focus stays on the page");
        before = homeReads();
        await hold(tv, "continue_watching", "episode:s1e12");
        await menu(tv).getByRole("menuitem", { name: "Remove from Next Up" }).click();
        await tv.eventually(async () => await tv.page.locator('[data-section="continue_watching"]').count() === 0, "the emptied row goes");
        assert.deepEqual(catalog.dismissals, [{ surface: "next_up", id: "episode:s1e12", body: { series_id: "series:s1" } }]);
        await jumpUntil(tv, 250, async () => homeReads() > before, "Home read again");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Remove from Continue Watching sends the card's progress stamp", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        await hold(tv, "continue_watching", "movie:m0001");
        await menu(tv).getByRole("menuitem", { name: "Remove from Continue Watching" }).click();
        await tv.eventually(async () => await card(tv, "continue_watching", "movie:m0001").count() === 0, "dismissed card leaves the row");
        assert.deepEqual(catalog.dismissals, [{ surface: "continue_watching", id: "movie:m0001", body: { progress_updated_at: PROGRESS_STAMP } }]);
        assert.deepEqual(catalog.mutations, []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const failure of ["watched", "remove", "favorites", "watchlist"] as const) test(`a failed ${failure} change shows Apple's Couldn't Update Item alert, and OK or Back returns to the card`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        const label = { watched: "Mark as Watched", remove: "Remove from Continue Watching", favorites: "Add to Favorites", watchlist: "Add to Watchlist" }[failure];
        for (const close of ["enter", "back"] as const) {
            if (failure === "remove") catalog.dismissalFailure = problem(500, "internal_error", "Failed to save dismissal");
            else catalog.mutationFailure = problem(500, "internal_error", "Failed");
            await hold(tv, "continue_watching", "movie:m0001");
            const reads = tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length;
            await menu(tv).getByRole("menuitem", { name: label }).click();
            const alert = tv.page.getByRole("alertdialog");
            await alert.waitFor();
            assert.equal(await alert.locator("h2").innerText(), "Couldn’t Update Item");
            assert.equal(await alert.locator("p").innerText(), "The item could not be updated. Try again.");
            assert.deepEqual(await alert.getByRole("button").allInnerTexts(), ["OK"]);
            assert.equal(await tv.focused(), "card-alert-ok");
            assert.equal(await tv.page.locator(".signin-alert").count(), 1, "the shared centred alert");
            await tv.remote(40);
            assert.equal(await tv.focused(), "card-alert-ok", "the alert keeps focus");
            if (close === "enter") await tv.page.keyboard.press("Enter");
            else await tv.remote(10009);
            assert.equal(await alert.count(), 0);
            // The change may have landed before its answer was lost, so Home reads again by the time the alert closes.
            await jumpUntil(tv, 250, async () => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length > reads, "Home read after an unconfirmed change");
            assert.equal(await tv.focused(), "movie:m0001");
            assert.equal(await card(tv, "continue_watching", "movie:m0001").count(), 1, "a failed change keeps the card");
        }
        await hold(tv, "continue_watching", "movie:m0001");
        assert.ok((await rows(tv)).includes(label), "the row shows the unchanged state");
        assert.deepEqual(await tv.page.evaluate(() => window.browseHarness.plays), []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a failure during a Home refresh keeps Apple's alert, its focus and its keys when the rows redraw", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        const homeReads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length;
        // A confirmed change leaves Home stale, so the next menu's close starts a read.
        let before = homeReads();
        await hold(tv, "recently_added", "movie:m0004");
        await menu(tv).getByRole("menuitem", { name: "Add to Watchlist" }).click();
        await jumpUntil(tv, 250, async () => homeReads() > before, "Home read after the change");
        await card(tv, "recently_added", "movie:m0004").waitFor();
        await hold(tv, "recently_added", "movie:m0002");
        const held = tv.fake.hold("/home/sections", true);
        catalog.mutationFailure = problem(500, "internal_error", "Failed");
        before = homeReads();
        await menu(tv).getByRole("menuitem", { name: "Mark as Watched" }).click();
        const alert = tv.page.getByRole("alertdialog");
        await alert.waitFor();
        held.release();
        await jumpUntil(tv, 250, async () => homeReads() >= before, "Home read");
        await tv.jump(1000);
        assert.equal(await alert.count(), 1, "the redrawn rows leave the alert in place");
        await tv.remote(40);
        assert.equal(await tv.focused(), "card-alert-ok");
        await tv.page.keyboard.press("Enter");
        assert.equal(await alert.count(), 0);
        assert.equal(await tv.focused(), "movie:m0002");
        assert.equal(await tv.page.locator(".browse").evaluate(node => (node as HTMLElement).inert), false);
        await tv.remote(39);
        assert.equal(await tv.focused(), "movie:m0004", "the remote moves again after OK");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a second Select on Continue Watching marks the movie watched without starting playback", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        await hold(tv, "continue_watching", "movie:m0001");
        await tv.page.keyboard.press("Enter");
        assert.equal(await menu(tv).count(), 0);
        await tv.eventually(async () => catalog.mutations.length > 0 || await tv.page.evaluate(() => window.browseHarness.plays.length > 0), "second Select ran the first action");
        assert.deepEqual(await tv.page.evaluate(() => window.browseHarness.plays), []);
        assert.deepEqual(catalog.mutations, ["POST /watched/movie%3Am0001"]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const reducedMotion of ["no-preference", "reduce"] as const) test(`closing the menu in ${reducedMotion} restores the shelf scroll, and a late Home answer cannot reclaim focus`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion });
        await start(tv);
        const far = card(tv, "recently_added", "movie:m0011");
        await far.focus(); await tv.jump(300);
        const position = () => tv.page.locator(".browse").evaluate(node => ({ top: node.querySelector(".skyline-content")?.scrollTop, left: node.querySelector('[data-section="recently_added"] .browse-row')?.scrollLeft }));
        const saved = await position();
        assert.ok((saved.left ?? 0) > 0, "the shelf is scrolled");
        const held = tv.fake.hold("/home/sections", true);
        await hold(tv, "recently_added", "movie:m0011");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await tv.jump(300);
        assert.equal(await tv.focused(), "movie:m0011");
        assert.deepEqual(await position(), saved);
        await tv.page.locator('[data-focus="search"]').focus();
        held.release();
        await jumpUntil(tv, 250, async () => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length > 1, "Home read again");
        await tv.jump(300);
        assert.equal(await tv.focused(), "search", "the late Home answer cannot reclaim card focus");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an open menu re-enables its state rows when the card's change finishes", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const answer = tv.fake.hold("/favorites/movie%3Am0002");
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await hold(tv, "recently_added", "movie:m0002");
        const rowStates = () => menu(tv).getByRole("menuitem").evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-disabled")));
        assert.deepEqual(await rowStates(), ["true", "true", "true"], "MediaStateMenuItems.isUpdating disables the state rows");
        answer.release();
        await jumpUntil(tv, 100, async () => (await rowStates()).every(value => value === null), "rows enabled again");
        assert.equal(await menu(tv).count(), 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a menu reopened while its card's change is out shows the real state when that change fails", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        catalog.mutationFailure = problem(500, "internal_error", "Failed");
        const answer = tv.fake.hold("/favorites/movie%3Am0002");
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await hold(tv, "recently_added", "movie:m0002");
        assert.equal(await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).getAttribute("aria-disabled"), "true", "a pending change keeps the server state until confirmed");
        answer.release();
        const disabledRows = (): Promise<(string | null)[]> => menu(tv).getByRole("menuitem").evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-disabled")));
        await jumpUntil(tv, 100, async () => (await disabledRows()).every(state => state === null) && await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).count() === 1, "the open menu shows the failed change rolled back");
        assert.deepEqual(await disabledRows(), [null, null, null]);
        assert.equal(await tv.focused(), "watched");
        await tv.remote(10009);
        await tv.page.getByRole("alertdialog").waitFor();
        assert.deepEqual(catalog.mutations, ["PUT /favorites/movie%3Am0002"]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the Select that chooses a row, held until it repeats, does not open the card underneath", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        await hold(tv, "recently_added", "movie:m0002");
        await tv.remote(40);
        assert.equal(await tv.focused(), "favorites");
        await tv.down(13);
        assert.equal(await menu(tv).count(), 1, "the row waits for Select release");
        for (let repeat = 0; repeat < 4; repeat++) { await tv.down(13, true); await tv.jump(200); }
        assert.deepEqual(catalog.mutations, [], "holding Select does not run the row");
        await tv.up(13);
        assert.equal(await menu(tv).count(), 0, "the row runs once on release");
        await tv.jump(500);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home", "no Details from the held press");
        assert.equal(await menu(tv).count(), 0, "no second menu from the held press");
        assert.equal(await tv.focused(), "movie:m0002");
        await tv.eventually(async () => catalog.mutations.includes("PUT /favorites/movie%3Am0002"), "favorite write");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator(".browse").getAttribute("data-view") === "item:movie:m0002", "a fresh Select still opens Details");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a change that fails after Settings opens waits for Home before showing its alert", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        catalog.mutationFailure = problem(500, "internal_error", "Failed");
        const answer = tv.fake.hold("/favorites/movie%3Am0002");
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.eventually(async () => await tv.page.locator('.browse[data-view="home"]').evaluate(node => (node as HTMLElement).hidden === true), "Settings covers browse");
        answer.release();
        await jumpUntil(tv, 100, async () => catalog.mutations.includes("PUT /favorites/movie%3Am0002"), "favorite write");
        await tv.jump(500);
        assert.equal(await tv.page.getByRole("alertdialog").count(), 0, "no alert over Settings");
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator('.browse[data-view="home"]').evaluate(node => (node as HTMLElement).hidden === false), "back on Home");
        await tv.page.getByRole("alertdialog").waitFor();
        assert.equal(await tv.focused(), "card-alert-ok");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("choosing a Continue Watching action after a failed save shows the waiting alert on Home", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        catalog.mutationFailure = problem(500, "internal_error", "Failed");
        const answer = tv.fake.hold("/favorites/movie%3Am0001");
        await hold(tv, "continue_watching", "movie:m0001");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await hold(tv, "continue_watching", "movie:m0001");
        answer.release();
        const watchlist = menu(tv).getByRole("menuitem", { name: "Add to Watchlist" });
        await tv.eventually(async () => await watchlist.getAttribute("aria-disabled") === null, "the failed save re-enables the menu");
        assert.equal(await tv.page.getByRole("alertdialog").count(), 0);
        await watchlist.click();
        await tv.page.getByRole("alertdialog").waitFor();
        await tv.eventually(async () => catalog.mutations.length === 2, "Watchlist change sent");
        assert.deepEqual(catalog.mutations, ["PUT /favorites/movie%3Am0001", "PUT /watchlist/movie%3Am0001"]);
        assert.equal(await tv.page.locator('.browse[data-view="home"]').evaluate(node => (node as HTMLElement).hidden), false);
        assert.equal(await tv.focused(), "card-alert-ok");
        assert.deepEqual(await tv.page.evaluate(() => window.browseHarness.plays), []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a pointer click outside the menu closes it without opening what lies behind", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await hold(tv, "recently_added", "movie:m0002");
        const panel = await menu(tv).boundingBox();
        assert.ok(panel !== null);
        // Far from the menu: a Home card or the bar would take this click without the shield.
        await tv.page.mouse.click(panel.x + panel.width + 400 > 1900 ? 40 : 1880, 1060);
        assert.equal(await menu(tv).count(), 0);
        await tv.jump(300);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home");
        assert.equal(await tv.focused(), "movie:m0002");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a Home refresh shows only the rows, with no status line or Try again, while it runs or after it fails", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        const homeReads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/home/sections?")).length;
        const held = tv.fake.hold("/home/sections", true);
        let before = homeReads();
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Add to Watchlist" }).click();
        await jumpUntil(tv, 250, async () => homeReads() > before, "Home refresh starts");
        assert.equal(await tv.page.getByText(/Refreshing titles/).count(), 0);
        assert.equal(await tv.page.locator('.browse [data-focus="retry"]').count(), 0);
        held.release();
        await tv.jump(500);
        catalog.failNext("/home/sections", problem(500, "internal_error", "Unavailable"));
        before = homeReads();
        await hold(tv, "recently_added", "movie:m0002");
        await menu(tv).getByRole("menuitem", { name: "Add to Favorites" }).click();
        await jumpUntil(tv, 250, async () => homeReads() > before, "Home refresh runs");
        await tv.jump(1000);
        assert.equal(await card(tv, "recently_added", "movie:m0002").count(), 1, "the rows stay");
        assert.equal(await tv.page.locator('.browse [data-focus="retry"]').count(), 0, "a failed refresh with rows on screen shows only the rows");
        assert.equal(await tv.page.getByText("Unavailable").count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("an empty Home shows Apple's EmptyStateView under a page focus owner whose Up reaches the top bar", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new HomeMenuFake();
        const home = catalog.households.get("p-owner");
        assert.ok(home);
        home.sections = [];
        tv.fake.catalog = catalog;
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => window.browseHarness.mount());
        const empty = tv.page.locator(".home-empty");
        await empty.waitFor();
        assert.equal(await empty.locator(".search-state-title").innerText(), "Nothing to watch yet");
        assert.equal(await empty.locator(".search-state-description").innerText(), "Add media to your libraries or start watching to see it here.");
        assert.equal(await empty.locator(".search-state-icon svg").count(), 1);
        const styles = await empty.evaluate(node => {
            const read = (selector: string) => getComputedStyle(node.querySelector(selector) ?? node);
            const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale"));
            return { scale, icon: [read(".search-state-icon").width, read(".search-state-icon").color], title: [read(".search-state-title").fontSize, read(".search-state-title").fontWeight], line: [read(".search-state-description").fontSize, read(".search-state-description").color] };
        });
        assert.deepEqual(styles.icon, ["54px", "rgba(237, 237, 237, 0.3)"]);
        assert.ok(Math.abs(parseFloat(styles.title[0] ?? "") - 28 * styles.scale) < 0.01, "28 pt title times the cap scale");
        assert.equal(styles.title[1], "600");
        assert.ok(Math.abs(parseFloat(styles.line[0] ?? "") - 22 * styles.scale) < 0.01, "22 pt line times the cap scale");
        assert.equal(styles.line[1], "rgba(237, 237, 237, 0.6)");
        assert.equal(await tv.page.getByText("There is nothing to watch on this profile yet.").count(), 0);
        assert.equal(await tv.focused(), "home-empty");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "home");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "home-empty");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
