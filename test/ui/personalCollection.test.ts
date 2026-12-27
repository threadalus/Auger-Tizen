import assert from "node:assert/strict";
import { after, test } from "node:test";
import { APP_LANGUAGE_KEY, CARD_PRESENTATION_KEY, SPOILER_IMAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { signIn } from "./support/accounts.ts";
import { selectLibraryMode } from "./support/library.ts";
import { afterPaint, openTv, suiteBrowser, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const BACK = 10009;
const OPEN = '[data-focus="collection:user:u1"]';
const GRID = ".collection-detail-grid .browse-card";
const COUNT = ".collection-detail-actions .browse-text";
const cursors = (tv: Tv) => tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor);
const scroll = (tv: Tv) => tv.page.locator(".browse").evaluate(node => node.scrollTop);
const id = (i: number) => "movie:m" + String(i).padStart(4, "0");
const batch = (ids: number[], next?: string) => ({ status: 200, body: {
    window_cursor: "weekend", items: ids.map(i => ({ content_id: id(i), type: "movie", title: "Title " + i })),
    total: 120, total_exact: false, page: next ? { has_more: true, next_cursor: next } : { has_more: false },
} });

function journey(name: string, body: (tv: Tv, catalog: FakeCatalog) => Promise<void>): void {
    for (const legacy of [false, true]) test(`personal Collection (${legacy ? "lowered" : "modern"}) ${name}`, async () => {
        const tv = await openTv(browser, { packaged: true, async prepare(page) {
            if (legacy) await page.addInitScript(() => { Reflect.deleteProperty(Object, "hasOwn"); });
        } });
        try {
            const catalog = new FakeCatalog(120);
            catalog.households.get("p-owner")!.sections.push({ id: "mine", sectionType: "collection_posters", title: "My picks", items: [],
                collections: [{ id: "u1", source: "user", title: "Weekend", poster_url: "", item_count: 120, creator_profile_id: "p-owner" }] });
            tv.fake.catalog = catalog;
            await tv.page.emulateMedia({ reducedMotion: "reduce" });
            await body(tv, catalog);
            assert.deepEqual(tv.packageReads.filter(path => path.startsWith("js/main") && path.endsWith(".js")), [legacy ? "js/main-legacy.js" : "js/main.js"]);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}

journey("appends once at the edge and restores the later poster and scroll on Back", async tv => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    assert.equal(await tv.page.locator(COUNT).innerText(), "60+ items");
    assert.equal(await tv.page.locator('[data-focus="previous"], [data-focus="next"], .browse-page-status').count(), 0);
    await tv.eventually(async () => tv.pendingReplies === 0, "first page settled");
    const originals = await tv.page.evaluateHandle(selector => Array.from(document.querySelectorAll(selector)), GRID);
    const before = tv.fake.requests.length;
    await cards.nth(24).focus();
    await tv.remote(39);
    await tv.remote(40);
    await afterPaint(tv);
    assert.equal(await tv.focused(), id(32));
    assert.equal(tv.fake.requests.length, before, "mid-grid moves perform no reads");
    assert.deepEqual(cursors(tv), [undefined]);
    const held = tv.fake.hold("/catalog/query", true);
    try {
        await cards.nth(48).focus();
        await tv.remote(40);
        await tv.page.locator('[aria-label="Loading more titles"]').waitFor({ timeout: 5000 });
        await tv.remote(39);
        await afterPaint(tv);
        assert.equal(await tv.focused(), id(56));
        assert.equal(await cards.count(), 60);
        assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    } finally { held.release(); }
    await cards.nth(119).waitFor();
    assert.equal(await tv.focused(), id(56));
    assert.equal(await originals.evaluate((nodes, selector) => {
        const shown = document.querySelectorAll(selector);
        return nodes.filter((node, index) => node === shown[index]).length;
    }, GRID), 60);
    assert.equal(await tv.page.locator(COUNT).innerText(), "120 items");
    await cards.nth(77).focus();
    await afterPaint(tv);
    const y = await scroll(tv);
    assert.ok(y > 0);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-view="item:movie:m0078"]').waitFor();
    await tv.remote(BACK);
    await cards.nth(119).waitFor();
    await afterPaint(tv);
    assert.equal(await tv.focused(), id(78));
    assert.equal(await scroll(tv), y);
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
});

journey("keeps a short first page and retries a failed continuation in place", async (tv, catalog) => {
    await signIn(tv);
    catalog.failNext("/catalog/query", batch([1, 2, 2], "more"), problem(422, "invalid_request", "private failure"),
        batch([2, 3, 3, 4]));
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await tv.page.locator('[data-focus="retry"]').waitFor({ timeout: 5000 });
    assert.equal(await cards.count(), 2);
    assert.equal(await tv.focused(), id(1));
    assert.equal(await tv.page.locator(COUNT).innerText(), "2+ items");
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private failure/);
    await tv.jump(35000);
    await afterPaint(tv);
    assert.deepEqual(cursors(tv), [undefined, "more"]);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    await tv.remote(BACK);
    await tv.page.locator('[data-focus="retry"]').waitFor();
    await afterPaint(tv);
    assert.equal(await tv.focused(), id(1));
    assert.deepEqual(cursors(tv), [undefined, "more"]);
    await tv.remote(40);
    assert.equal(await tv.focused(), "retry");
    await tv.page.keyboard.press("Enter");
    await cards.nth(3).waitFor({ timeout: 5000 });
    assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), [id(1), id(2), id(3), id(4)]);
    assert.equal(await tv.page.locator(COUNT).innerText(), "4 items");
    assert.deepEqual(cursors(tv), [undefined, "more", "more"]);
});

journey("distinguishes empty, first-read failure, and a reply without a continuation", async (tv, catalog) => {
    await signIn(tv);
    catalog.failNext("/catalog/query", batch([]), problem(404, "not_found", "private server title"), problem(422, "validation_failed", "private server detail"),
        { status: 200, body: { window_cursor: "end", total: 1, total_exact: true, items: [{ content_id: id(1), type: "movie", title: "Only" }] } });
    await tv.page.locator(OPEN).click();
    await tv.page.getByText("Collection is empty", { exact: true }).waitFor();
    assert.equal(await tv.focused(), "back");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
    await tv.page.locator(OPEN).click();
    await tv.page.locator('[data-focus="go-back"]').waitFor();
    assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 1);
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private server title|Collection is empty/);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
    await tv.page.locator(OPEN).click();
    await tv.page.locator('[data-focus="retry"]').waitFor();
    assert.equal(await tv.focused(), "retry");
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private server detail|Collection is empty/);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(GRID).waitFor();
    assert.equal(await tv.page.locator(COUNT).innerText(), "1 item");
    assert.equal(await tv.page.locator('[data-focus="previous"], [data-focus="next"], .browse-page-status').count(), 0);
    assert.deepEqual(cursors(tv), [undefined, undefined, undefined, undefined]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
});

journey("keeps the old grid through an expired cursor and restores the nearest surviving poster", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    const newOrder = Array.from({ length: 60 }, (_, i) => i + 2).filter(n => n !== 56);
    catalog.failNext("/catalog/query", problem(400, "invalid_cursor", "expired"), batch(newOrder, "new"), batch([61, 62, 63, 64, 65, 66, 67, 68]));
    const expired = tv.fake.hold("/catalog/query", true);
    const restart = tv.fake.hold("/catalog/query", true);
    const end = tv.fake.hold("/catalog/query", true);
    try {
        await cards.nth(55).focus();
        await tv.eventually(async () => cursors(tv).length === 2, "expired cursor");
        expired.release();
        await tv.eventually(async () => cursors(tv).length === 3, "single restart");
        restart.release();
        await tv.eventually(async () => cursors(tv).length === 4, "refill prior range");
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), id(56));
    } finally { expired.release(); restart.release(); end.release(); }
    await cards.nth(65).waitFor({ timeout: 5000 });
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", undefined, "new"]);
    assert.equal(await tv.focused(), id(58));
    assert.equal(await tv.page.locator(COUNT).innerText(), "66 items");
});

journey("cancels a covered continuation and ignores its late reply after Back and pop", async tv => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    const first = tv.fake.hold("/catalog/query", true);
    const resumed = tv.fake.hold("/catalog/query", true);
    const cancelled = () => tv.page.waitForEvent("requestfailed", { predicate: req => new URL(req.url()).pathname === "/api/v2/catalog/query", timeout: 5000 });
    try {
        await cards.nth(55).focus();
        await tv.eventually(async () => cursors(tv).length === 2, "continuation");
        const covered = cancelled();
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0056"]').waitFor();
        await covered;
        assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
        await tv.remote(BACK);
        await tv.eventually(async () => cursors(tv).length === 3, "rearmed on return");
        first.release();
        await afterPaint(tv);
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), id(56));
        const popped = cancelled();
        await tv.remote(BACK);
        await popped;
    } finally { first.release(); resumed.release(); }
    await afterPaint(tv);
    assert.equal(await tv.focused(), "collection:user:u1");
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", "cursor-60"]);
    assert.equal(await cards.count(), 0);
});

journey("rejects a repeated cursor and recovers the same poster at its new position on Retry", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    catalog.failNext("/catalog/query", batch([61], "cursor-60"), problem(400, "invalid_cursor", "expired"), batch([60, 1, 2]));
    await cards.last().focus();
    await tv.page.locator('[data-focus="retry"]').waitFor();
    await tv.jump(35000);
    assert.equal(await cards.count(), 60);
    assert.equal(await tv.focused(), id(60));
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    await tv.remote(40);
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("3 items", { exact: true }).waitFor();
    assert.equal(await tv.focused(), id(60));
    assert.equal(await cards.first().getAttribute("data-focus"), id(60));
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", "cursor-60", undefined]);
});

journey("preserves a mixed library's Movies scope on every Collections tab read", async (tv, catalog) => {
    const movies = catalog.households.get("p-owner")?.libraries.find(library => library.id === "12");
    assert.ok(movies);
    movies.type = "mixed";
    await signIn(tv);
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"]').waitFor();
    catalog.failNext("/library/12/collections", { status: 200, body: fixture("get_library_collections_ok") });
    await selectLibraryMode(tv, "Collections");
    await tv.page.locator('[data-focus="collection:u1"]').click();
    const cards = tv.page.locator(GRID);
    await cards.nth(48).focus();
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });
    await tv.remote(40);
    await cards.nth(119).waitFor();
    await tv.jump(500);
    assert.equal(await tv.focused(), id(55));
    assert.equal(await cards.nth(54).evaluate(node => {
        const card = node.getBoundingClientRect();
        const viewport = node.closest(".browse")!.getBoundingClientRect();
        return card.top >= viewport.top && card.bottom <= viewport.bottom;
    }), true);
    const query = { source: "user_collection", collection_id: "u1", match: "all", limit: 60, type: "movie", library_id: "12" };
    assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body), [query, { ...query, cursor: "cursor-60" }]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:u1");
});

journey("mirrors a resized grid and restores Shuffle and protected artwork in Performance Mode", async (tv, catalog) => {
    const settings = new FakeSettings(tv.fake);
    settings.revision = 28;
    settings.profile().set(APP_LANGUAGE_KEY, "ar");
    settings.profile().set(CARD_PRESENTATION_KEY, { poster_size: "large", caption: "title_metadata" });
    settings.profile().set(SPOILER_IMAGE_KEY, true);
    settings.overlayConfig = { enabled: false };
    const size = tv.fake.hold("/settings/values/effective?keys=ui.card_presentation", true);
    const badges = tv.fake.hold("/settings/overlay-config", true);
    let showArabic = () => {};
    const language = new Promise<void>(resolve => { showArabic = resolve; });
    await tv.page.route("**/tv/catalog/ar.js", async route => { await language; await route.fallback(); });
    try {
        await signIn(tv);
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        await tv.page.evaluate(() => document.documentElement.setAttribute("data-performance-mode", ""));
        tv.fake.script("/shuffles/capabilities", { status: 200, body: { allowed: true, state: "available", scope_kinds: ["user_collection"] } });
        tv.fake.script("/shuffles", problem(422, "invalid_request", "private shuffle problem"));
        const first = batch(Array.from({ length: 60 }, (_, index) => index + 1), "cursor-60");
        const episode = { content_id: "episode:s1e12", type: "episode", title: "Chapter 2", series_id: "series:s1", season_number: 1,
            episode_number: 2, poster_url: "/art/still.svg", poster_is_episode_still: true, user_state: { played: false } };
        const items = first.body.items.map((card, index) => index === 2 ? episode : { ...card, overlay_summary: { resolution: "2160p" } });
        catalog.failNext("/catalog/query", { ...first, body: { ...first.body, items } });
        await tv.page.locator(OPEN).click();
        const cards = tv.page.locator(GRID);
        const grid = tv.page.locator(".collection-detail-grid");
        const columns = () => grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(" ").length);
        await tv.page.locator('[data-focus="shuffle"]').waitFor();
        await cards.first().locator(".card-overlay").first().waitFor();
        await cards.nth(2).locator(".episode-spoiler-blur").waitFor();
        assert.equal(await columns(), 6);
        assert.equal(await tv.page.locator(COUNT).innerText(), "60+ items");
        showArabic();
        await tv.eventually(async () => (await tv.page.locator(COUNT).innerText()).includes("٦٠+"), "Arabic count");
        await tv.page.locator('[data-focus="shuffle"]').click();
        await tv.page.getByRole("alertdialog").waitFor();
        assert.deepEqual(tv.fake.requests.filter(r => r.path === "/shuffles").map(r => r.body), [{ scope: { kind: "user_collection", id: "u1" } }]);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "shuffle");
        await tv.remote(40);
        assert.equal(await tv.focused(), id(1));
        await tv.remote(37);
        assert.equal(await tv.focused(), id(2));
        size.release();
        badges.release();
        await tv.eventually(async () => await columns() === 5 && await grid.locator(".card-overlay").count() === 0, "large posters without badges");
        assert.equal(await tv.focused(), id(2));
        assert.equal(await cards.nth(2).locator(".episode-spoiler-blur").count(), 1);
        assert.equal(await cards.evaluateAll(nodes => nodes[0]!.getBoundingClientRect().left > nodes[1]!.getBoundingClientRect().left), true);
        assert.match(await tv.page.locator(COUNT).innerText(), /٦٠\+/);
        assert.deepEqual(cursors(tv), [undefined]);
        await cards.nth(50).focus();
        await tv.remote(40);
        await cards.nth(119).waitFor();
        assert.equal(await tv.focused(), id(56));
        assert.match(await tv.page.locator(COUNT).innerText(), /^١٢٠ /);
        assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    } finally { showArabic(); size.release(); badges.release(); }
});
