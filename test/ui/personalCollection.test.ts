import assert from "node:assert/strict";
import { after, test } from "node:test";
import { APP_LANGUAGE_KEY, CARD_PRESENTATION_KEY, SPOILER_IMAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { addAlex, openChangeAccount, signIn } from "./support/accounts.ts";
import { selectLibraryMode } from "./support/library.ts";
import { afterPaint, openTv, pauseTvClock, suiteBrowser, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const BACK = 10009;
const OPEN = '[data-focus="collection:user:u1"]';
const GRID = ".collection-detail-grid .browse-card";
const COUNT = ".collection-count";
const cursors = (tv: Tv) => tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor);
const scroll = (tv: Tv) => tv.page.locator(".browse").evaluate(node => node.scrollTop);
const id = (i: number) => "movie:m" + String(i).padStart(4, "0");
const batch = (ids: number[], next?: string) => ({ status: 200, body: {
    window_cursor: "weekend", items: ids.map(i => ({ content_id: id(i), type: "movie", title: "Title " + i })),
    total: 120, total_exact: false, page: next ? { has_more: true, next_cursor: next } : { has_more: false },
} });

function seedCollection(tv: Tv): FakeCatalog {
    const catalog = new FakeCatalog(120);
    catalog.households.get("p-owner")!.sections.push({ id: "mine", sectionType: "collection_posters", title: "My picks", items: [],
        collections: [{ id: "u1", source: "user", title: "Weekend", poster_url: "", item_count: 120, creator_profile_id: "p-owner" }] });
    tv.fake.catalog = catalog;
    return catalog;
}

function journey(name: string, body: (tv: Tv, catalog: FakeCatalog) => Promise<void>): void {
    for (const legacy of [false, true]) test(`personal Collection (${legacy ? "lowered" : "modern"}) ${name}`, async () => {
        const tv = await openTv(browser, { packaged: true, async prepare(page) {
            if (legacy) await page.addInitScript(() => { Reflect.deleteProperty(Object, "hasOwn"); });
        } });
        try {
            const catalog = seedCollection(tv);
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
    const poster = await cards.first().locator(".browse-art").boundingBox();
    assert.ok(poster && poster.y >= 600 && poster.y + poster.height <= 1080);
    assert.equal(await tv.page.locator(COUNT).innerText(), "120 items", "an exact total includes the next page");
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
    await tv.eventually(async () => cursors(tv).length === 3 && tv.pendingReplies === 0, "first page checked");
    await afterPaint(tv);
    assert.equal(await cards.count(), 120);
    assert.equal(await originals.evaluate((nodes, selector) => nodes.every((node, index) => node === document.querySelectorAll(selector)[index]), GRID), true);
    assert.equal(await tv.focused(), id(78));
    assert.equal(await scroll(tv), y);
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", undefined]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
    const check = tv.fake.hold("/catalog/query", true);
    try {
        await tv.page.locator(OPEN).click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "reopen held");
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), id(1));
        assert.equal(await tv.page.locator(COUNT).innerText(), "120 items");
        assert.equal(await tv.page.locator('[aria-label="Loading more titles"]').count(), 0);
        assert.deepEqual(cursors(tv), [undefined, "cursor-60", undefined, undefined]);
    } finally { check.release(); }
});

for (const change of ["Account", "Server"]) journey(`forgets page one when the ${change} changes but the Profile ID is reused`, async tv => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    await tv.page.locator(GRID).nth(59).waitFor();
    await tv.remote(BACK);
    if (change === "Account") await addAlex(tv);
    else {
        await openChangeAccount(tv);
        await tv.page.locator('[data-focus="add-server"]').click();
        tv.fake.script("/system/identity", { status: 200, body: { server_id: "328fc23c-a86c-4a59-896e-fe6c4fa54e67" } });
        await signIn(tv);
        assert.deepEqual(tv.fake.scripted.get("/system/identity"), [], "the new Server identity was read");
    }
    const held = tv.fake.hold("/catalog/query", true);
    try {
        await tv.page.locator(OPEN).click({ timeout: 5000 });
        await tv.eventually(async () => tv.fake.heldReplies === 1, "new session reading the same Collection");
        assert.equal(await tv.page.locator(GRID).count(), 0);
        assert.deepEqual(cursors(tv), [undefined, undefined]);
    } finally { held.release(); }
});

journey("checks edits on Back, keeps the same title, then picks the nearest survivor", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(7).focus();
    for (const [order, focused] of [[[9, 2, 8, 3], 8], [[9, 2], 2]] as const) {
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0008"]').waitFor();
        catalog.failNext("/catalog/query", batch([...order]));
        await tv.remote(BACK);
        await tv.eventually(async () => await cards.count() === order.length, "changed Collection");
        assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), order.map(id));
        assert.equal(await tv.focused(), id(focused));
    }
    assert.deepEqual(cursors(tv), [undefined, undefined, undefined]);
});

journey("keeps a short first page and retries a failed continuation in place", async (tv, catalog) => {
    await signIn(tv);
    catalog.failNext("/catalog/query", batch([1, 2, 2], "more"), problem(422, "invalid_request", "private failure"),
        problem(422, "invalid_request", "private check"), batch([1, 2, 2, 3, 3, 4]));
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await tv.page.locator('[data-focus="retry"]').waitFor({ timeout: 5000 });
    assert.equal(await cards.count(), 2);
    assert.equal(await tv.focused(), id(1));
    assert.equal(await tv.page.locator(COUNT).innerText(), "2+ items");
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private failure/);
    assert.deepEqual(cursors(tv), [undefined, "more"]);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    await tv.jump(35000);
    await afterPaint(tv);
    assert.deepEqual(cursors(tv), [undefined, "more"], "Details covers the retry");
    await tv.remote(BACK);
    await tv.page.locator('[data-focus="retry"]').waitFor();
    await afterPaint(tv);
    assert.equal(await tv.focused(), id(1));
    assert.deepEqual(cursors(tv), [undefined, "more", undefined]);
    await tv.remote(40);
    assert.equal(await tv.focused(), "retry");
    await tv.page.keyboard.press("Enter");
    await cards.nth(3).waitFor({ timeout: 5000 });
    assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), [id(1), id(2), id(3), id(4)]);
    assert.equal(await tv.page.locator(COUNT).innerText(), "4 items");
    assert.deepEqual(cursors(tv), [undefined, "more", undefined, undefined]);
});

journey("waits for the app to return before retrying a failed continuation", async (tv, catalog) => {
    await signIn(tv, true);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    catalog.failNext("/catalog/query", problem(422, "invalid_request", "private failure"), batch([61]));
    await pauseTvClock(tv);
    await cards.nth(55).focus();
    await tv.page.locator('[data-focus="retry"]').waitFor({ timeout: 5000 });
    const show = (visible: boolean) => tv.page.evaluate(hidden => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new Event("visibilitychange"));
    }, !visible);
    await show(false);
    await tv.jump(35000);
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    await show(true);
    await tv.jump(5000);
    await cards.nth(60).waitFor({ timeout: 5000 });
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", "cursor-60"]);
    assert.equal(await tv.focused(), id(56));
});

journey("retries after 5, 10, 20, 30 and 30 seconds and resets after success", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    const failed = problem(422, "invalid_request", "private failure");
    const failures = await trackReplyBodies(tv, "/catalog/query", 422);
    catalog.failNext("/catalog/query", failed, failed, failed, failed, failed,
        batch(Array.from({ length: 24 }, (_, index) => index + 61), "last"), failed, batch([85]));
    await pauseTvClock(tv);
    await cards.nth(55).focus();
    const retry = tv.page.locator('[data-focus="retry"]');
    await retry.waitFor({ timeout: 5000 });
    const y = await scroll(tv);
    assert.ok(y > 0);
    const expected: unknown[] = [undefined, "cursor-60"];
    for (const ms of [5000, 10000, 20000, 30000, 30000]) {
        await tv.jump(ms - 1);
        assert.deepEqual(cursors(tv), expected);
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), id(56));
        assert.equal(await scroll(tv), y);
        await tv.jump(1);
        expected.push("cursor-60");
        if (expected.length < 7) {
            await tv.eventually(async () => await failures() === expected.length - 1, "timed continuation failure");
            await retry.waitFor();
        } else await cards.nth(83).waitFor({ timeout: 5000 });
        assert.deepEqual(cursors(tv), expected);
    }
    assert.equal(await tv.focused(), id(56));
    await cards.last().focus();
    await retry.waitFor({ timeout: 5000 });
    await tv.jump(4999);
    assert.deepEqual(cursors(tv), [...expected, "last"]);
    await tv.jump(1);
    await cards.nth(84).waitFor({ timeout: 5000 });
    assert.equal(await tv.focused(), id(84));
    await tv.jump(35000);
    assert.deepEqual(cursors(tv), [...expected, "last", "last"]);
});

journey("cancels timed reads under More and on Back", async (tv, catalog) => {
    await signIn(tv);
    tv.fake.script("/profile/sections/settings?scope=home", { status: 200, body: { items: [] } });
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    catalog.failNext("/catalog/query", problem(422, "invalid_request", "private failure"));
    await cards.last().focus();
    await tv.page.locator('[data-focus="retry"]').waitFor();
    await tv.page.locator('.collection-hero [data-focus="more"]').click();
    await tv.page.getByRole("dialog").waitFor();
    await tv.jump(35000);
    await afterPaint(tv);
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    await tv.remote(BACK);
    await tv.remote(BACK);
    await tv.jump(35000);
    await afterPaint(tv);
    assert.equal(await tv.focused(), "collection:user:u1");
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
});

journey("shows disabled pin places and reads the refused Library before a new write", async tv => {
    await signIn(tv);
    const denied = problem(403, "forbidden", "private pin reason");
    const empty = { status: 200, body: { items: [] } };
    const settings = "/profile/sections/settings?scope=library&library_id=12";
    const overrides = "/profile/sections?scope=library&library_id=12";
    tv.fake.script("/profile/sections/settings?scope=home", denied);
    tv.fake.script("/profile/sections/settings?scope=library&library_id=13", denied);
    tv.fake.script(settings, empty, empty, empty);
    tv.fake.script(overrides, empty, denied);
    await tv.page.locator(OPEN).click();
    await tv.page.locator('.collection-hero [data-focus="more"]').click();
    const dialog = tv.page.getByRole("dialog");
    const disabled = dialog.locator('[aria-disabled="true"]');
    await dialog.waitFor();
    const keys = () => disabled.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus")));
    assert.deepEqual(await keys(), ["home", "library:13"]);
    assert.equal(await tv.focused(), "retry-placement");
    const before = tv.fake.requests.length;
    for (const button of await disabled.all()) {
        assert.equal(await button.isDisabled(), true);
        await button.click({ force: true });
        assert.equal(await tv.focused(), "retry-placement");
    }
    await tv.remote(40);
    assert.equal(await tv.focused(), "library:12");
    await tv.remote(40);
    assert.equal(await tv.focused(), "library:12");
    assert.equal(tv.fake.requests.length, before);
    await tv.page.keyboard.press("Enter");
    await dialog.getByRole("alert").waitFor();
    assert.deepEqual(await keys(), ["home", "library:12", "library:13"]);
    assert.doesNotMatch(await dialog.innerText(), /private pin reason/);
    assert.equal(await tv.focused(), "retry-placement");
    const after = tv.fake.requests.length;
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.collection-hero [data-focus="more"][aria-busy="false"]').waitFor();
    assert.deepEqual(tv.fake.requests.slice(after).map(r => [r.method, r.path]), [["GET", settings]]);
    assert.deepEqual(tv.fake.requests.filter(r => r.method === "PUT" && r.path === overrides).map(r => r.path), [overrides]);
    await tv.page.keyboard.press("Enter");
    assert.equal(await dialog.locator('[data-focus="library:12"]').isEnabled(), true);
});

journey("shows the hero while loading and gives an actionless empty Collection focus", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"]').waitFor();
    catalog.failNext("/library/12/collections", { status: 200, body: fixture("get_library_collections_ok") });
    await selectLibraryMode(tv, "Collections");
    const opener = tv.page.locator('[data-focus="collection:u1"]');
    const title = await opener.locator(".browse-card-title").textContent();
    tv.fake.script("/collections/u1", { status: 200, body: { id: "u1", name: "Weekend", description: "Films to revisit" } });
    catalog.failNext("/catalog/query", batch([]));
    const held = tv.fake.hold("/catalog/query", true);
    try {
        await opener.click();
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "titles held");
        await afterPaint(tv);
        assert.equal(await tv.page.locator(".collection-detail-title").textContent({ timeout: 2000 }), title);
        assert.equal(await tv.page.locator(".collection-hero .browse-overview").innerText(), "Films to revisit");
        assert.equal(await tv.page.locator(COUNT + ", .library-empty, " + GRID).count(), 0);
        assert.equal(await tv.page.getByRole("status").isVisible(), true);
    } finally { held.release(); }
    const empty = tv.page.locator(".library-empty");
    await empty.getByText("Collection is empty", { exact: true }).waitFor();
    assert.equal(await tv.page.locator('.collection-hero button, .library-empty button').count(), 0);
    assert.equal(await empty.evaluate(node => {
        const box = node.getBoundingClientRect();
        return node === document.activeElement && box.top >= 0 && box.bottom <= innerHeight;
    }), true);
    assert.deepEqual(cursors(tv), [undefined]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:u1");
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
    await tv.jump(35000);
    assert.deepEqual(cursors(tv), [undefined, undefined, undefined], "the first-read error waits for Try Again");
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
    const check = tv.fake.hold("/catalog/query", true);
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
        await tv.eventually(async () => cursors(tv).length === 3, "check on return");
        assert.deepEqual(cursors(tv), [undefined, "cursor-60", undefined]);
        check.release();
        await tv.eventually(async () => cursors(tv).length === 4, "rearmed after check");
        first.release();
        await afterPaint(tv);
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), id(56));
        const popped = cancelled();
        await tv.remote(BACK);
        await popped;
    } finally { first.release(); check.release(); resumed.release(); }
    await afterPaint(tv);
    assert.equal(await tv.focused(), "collection:user:u1");
    assert.deepEqual(cursors(tv), [undefined, "cursor-60", undefined, "cursor-60"]);
    assert.equal(await cards.count(), 0);
});

journey("rejects a repeated cursor and recovers the same poster at its new position on Retry", async (tv, catalog) => {
    await signIn(tv);
    await tv.page.locator(OPEN).click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    catalog.failNext("/catalog/query", batch([61], "cursor-60"), problem(400, "invalid_cursor", "expired"), batch([60, 1, 2]));
    await pauseTvClock(tv);
    await cards.last().focus();
    await tv.page.locator('[data-focus="retry"]').waitFor();
    assert.equal(await cards.count(), 60);
    assert.equal(await tv.focused(), id(60));
    assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    await tv.jump(4999);
    const held = tv.fake.hold("/catalog/query", true);
    try {
        await tv.remote(40);
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "manual retry in flight");
        await tv.jump(1);
        assert.deepEqual(cursors(tv), [undefined, "cursor-60", "cursor-60"]);
    } finally { held.release(); }
    await tv.page.getByText("3 items", { exact: true }).waitFor();
    assert.equal(await tv.focused(), id(60));
    assert.equal(await cards.first().getAttribute("data-focus"), id(60));
    await tv.jump(35000);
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

journey("keeps a personal Collection opened in a Library on the Series query and manual retry", async (tv, catalog) => {
    catalog.households.get("p-owner")!.libraries.find(library => library.id === "13")!.type = "mixed";
    await signIn(tv);
    await tv.page.locator('[data-focus="series"]').click();
    await tv.page.locator('[data-view="library:13"]').waitFor();
    catalog.failNext("/library/13/collections", { status: 200, body: { ...fixture("get_library_collections_ok"), library_id: "13" } });
    await selectLibraryMode(tv, "Collections");
    const page = (n: number) => ({ status: 200, body: { window_cursor: "series", total: 2, total_exact: true,
        items: [{ content_id: "series:s" + n, type: "series", title: "Show " + n }],
        page: n === 1 ? { has_more: true, next_cursor: "second" } : { has_more: false } } });
    catalog.failNext("/catalog/query", page(1), problem(422, "invalid_request", "private failure"), page(2));
    await tv.page.locator('[data-focus="collection:u1"]').click();
    const retry = tv.page.locator('[data-focus="retry"]');
    await retry.waitFor({ timeout: 5000 });
    await tv.jump(35000);
    await afterPaint(tv);
    assert.deepEqual(cursors(tv), [undefined, "second"]);
    await retry.click();
    await tv.page.locator(GRID).nth(1).waitFor();
    const query = { source: "user_collection", collection_id: "u1", match: "all", limit: 60, type: "series", library_id: "13" };
    assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body),
        [query, { ...query, cursor: "second" }, { ...query, cursor: "second" }]);
});

journey("appends a curated Collection in a mixed Library and restores its later poster", async (tv, catalog) => {
    const movies = catalog.households.get("p-owner")!.libraries.find(library => library.id === "12")!;
    movies.type = "mixed";
    await signIn(tv);
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"]').waitFor();
    await selectLibraryMode(tv, "Collections");
    await tv.page.locator('[data-focus="collection:highlights"]').click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    assert.equal(await tv.page.locator('[data-focus="previous"], [data-focus="next"], .browse-page-status').count(), 0);
    await cards.nth(55).focus();
    await cards.nth(119).waitFor({ timeout: 5000 });
    assert.equal(await cards.count(), 120);
    assert.equal(await tv.focused(), id(56));
    const query = { source: "library_collection", collection_id: "highlights", match: "all", limit: 60, type: "movie", library_id: "12" };
    const reads = () => tv.fake.requests.filter(r => r.body?.source === "library_collection").map(r => r.body);
    assert.deepEqual(reads(), [query, { ...query, cursor: "cursor-60" }]);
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
    await tv.eventually(async () => reads().length === 3 && tv.pendingReplies === 0, "Library check");
    assert.deepEqual(reads(), [query, { ...query, cursor: "cursor-60" }, query]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:highlights");
});

for (const personal of [true, false]) journey(`only restarts a rejected ${personal ? "personal" : "curated"} cursor once`, async (tv, catalog) => {
    await signIn(tv);
    if (!personal) {
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"]').waitFor();
        await selectLibraryMode(tv, "Collections");
    }
    await tv.page.locator(personal ? OPEN : '[data-focus="collection:highlights"]').click();
    const cards = tv.page.locator(GRID);
    await cards.nth(59).waitFor();
    const rejected = problem(400, "invalid_cursor", "private cursor");
    catalog.failNext("/catalog/query", rejected, batch([2], "fresh"), rejected);
    await cards.last().focus();
    await tv.page.locator('[data-focus="retry"]').waitFor({ timeout: 5000 });
    await afterPaint(tv);
    assert.equal(await cards.count(), 60);
    assert.equal(await tv.focused(), id(60));
    assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === (personal ? "user_collection" : "library_collection")).map(r => r.body?.cursor),
        [undefined, "cursor-60", undefined, "fresh"]);
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private cursor/);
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
    const language = tv.fake.hold(`/settings/values/effective?keys=${APP_LANGUAGE_KEY}`, true);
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
        language.release();
        await tv.eventually(async () => await tv.page.locator(COUNT).innerText() === "٦٠+ عنصرًا", "Arabic count");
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
        assert.equal(await tv.page.locator(COUNT).innerText(), "٦٠+ عنصرًا");
        assert.deepEqual(cursors(tv), [undefined]);
        await cards.nth(50).focus();
        await tv.remote(40);
        await cards.nth(119).waitFor();
        assert.equal(await tv.focused(), id(56));
        assert.equal(await tv.page.locator(COUNT).innerText(), "١٢٠ عنصرًا");
        assert.deepEqual(cursors(tv), [undefined, "cursor-60"]);
    } finally { language.release(); size.release(); badges.release(); }
});

function heroTest(name: string, body: (tv: Tv, catalog: FakeCatalog) => Promise<void>): void {
    test("Collection hero " + name, async () => {
        const tv = await openTv(browser, { app: "application" });
        try {
            const catalog = seedCollection(tv);
            await tv.page.emulateMedia({ reducedMotion: "reduce" });
            await signIn(tv);
            await body(tv, catalog);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}

heroTest("keeps the first poster while the hero loads, then opens More without focus reads and returns to its opener", async tv => {
    const path = "/collections/u1";
    const held = tv.fake.hold(path, true);
    const detail = { id: "u1", name: "Weekend", description: "Films to revisit", creator_profile_id: "p-owner", is_shared: false };
    tv.fake.script(path, { status: 200, headers: { ETag: '"first"' }, body: detail },
        { status: 200, headers: { ETag: '"second"' }, body: { ...detail, is_shared: true } });
    tv.fake.script("/collections/capabilities", { status: 200, body: { allowed: true, state: "available", login_sharing: true } });
    tv.fake.script("/profile/sections/settings?scope=home", { status: 200, body: { items: [{
        id: "weekend", section_type: "collection", title: "Weekend", default_title: "", featured: false, item_limit: 20,
        hidden: false, is_custom: true, customized: true, position: 0, config: { user_collection_id: "u1" },
    }] } });
    tv.fake.script("/profile/sections/settings?scope=library&library_id=12", { status: 200, body: { items: [] } });
    try {
        await tv.page.locator(OPEN).click();
        await tv.page.locator(GRID).first().waitFor();
        assert.equal(await tv.focused(), id(1));
    } finally { held.release(); }
    const more = tv.page.locator('[data-focus="more"]');
    await more.waitFor();
    await tv.page.getByText("On Home", { exact: true }).waitFor();
    assert.equal(await tv.focused(), id(1));
    assert.equal(await tv.page.locator(".collection-hero .browse-overview").innerText(), detail.description);
    assert.equal((await tv.page.locator(".collection-hero .browse-kicker").boundingBox())?.y, 80);
    const poster = await tv.page.locator(GRID).first().locator(".browse-art").boundingBox();
    assert.ok(poster && poster.y >= 600 && poster.y + poster.height <= 1080);
    await tv.remote(38);
    assert.equal(await tv.focused(), "more");
    await tv.page.keyboard.press("Enter");
    const dialog = tv.page.getByRole("dialog");
    await dialog.locator('[data-focus="library:12"]:not([aria-disabled="true"])').waitFor();
    assert.equal(await dialog.locator('[data-focus="home"]').getAttribute("aria-checked"), "true");
    assert.equal(await dialog.locator('[data-focus="home"] .details-option-check').count(), 1);
    assert.equal(await dialog.locator('[data-focus="library:12"] [data-symbol="film.stack"]').count(), 1);
    assert.equal(await dialog.locator('[data-focus="share"] [data-symbol="person.2"]').count(), 1);
    assert.match(await dialog.innerText(), /Only this profile/);
    await tv.eventually(async () => tv.pendingReplies === 0, "placement reads settled");
    const before = tv.fake.requests.length;
    await tv.remote(40);
    assert.equal(await tv.focused(), "retry-placement");
    await tv.remote(40);
    assert.equal(await tv.focused(), "library:12");
    await tv.remote(40);
    assert.equal(await tv.focused(), "share");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "more");
    await tv.page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(tv.fake.requests.length, before);
    const saving = tv.fake.hold(path, true);
    try {
        await dialog.locator('[data-focus="share"]').click();
        await dialog.waitFor({ state: "hidden" });
        await tv.eventually(async () => tv.fake.heldReplies === 1, "sharing request in flight");
        assert.equal(await tv.focused(), "more");
        await tv.page.keyboard.press("Enter");
        assert.equal(await dialog.count(), 0);
    } finally { saving.release(); }
    await tv.eventually(async () => tv.pendingReplies === 0 && await more.getAttribute("aria-busy") !== "true", "sharing finished");
    assert.equal(await tv.focused(), "more");
    assert.deepEqual(tv.fake.requests.filter(r => r.method === "PATCH" && r.path === path).map(r => [r.body, r.headers["if-match"]]),
        [[{ is_shared: true }, '"first"']]);
    await tv.page.keyboard.press("Enter");
    await dialog.getByText("Visible to household profiles").waitFor();
    assert.equal(await dialog.locator('[data-focus="share"]').getAttribute("aria-checked"), "true");
    assert.equal(await dialog.locator('[data-focus="share"] .details-more-icon').count(), 0);
    await tv.remote(BACK);
    await tv.remote(40);
    assert.equal(await tv.focused(), id(1));
    assert.deepEqual(cursors(tv), [undefined]);
});

heroTest("uses the first available title backdrop after a failed read and leaves the grid usable", async (tv, catalog) => {
    await tv.page.evaluate(() => document.documentElement.setAttribute("data-performance-mode", ""));
    tv.fake.script("/collections/u1", problem(404, "not_found", "private editor title"));
    const first = batch([1, 2, 3]);
    catalog.failNext("/catalog/query", { ...first, body: { ...first.body, items: first.body.items.map((card, i) =>
        i === 0 ? card : { ...card, backdrop_url: "/art/title" + i + ".svg" }) } });
    await tv.page.locator(OPEN).click();
    const image = tv.page.locator(".collection-hero .skyline-backdrop");
    await image.waitFor({ state: "attached" });
    assert.equal(await tv.page.locator(".details-page-wash").count(), 1);
    assert.equal(await image.evaluate(node => new URL((node as HTMLImageElement).src).pathname), "/art/title1.svg");
    assert.equal((await tv.page.locator(".collection-hero .browse-kicker").boundingBox())?.y, 140);
    await tv.page.locator('[data-focus="more"]').waitFor({ timeout: 3000 });
    assert.equal(await tv.page.locator('[data-focus="more"]').count(), 1);
    assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /private editor title/);
    await tv.remote(39);
    assert.equal(await tv.focused(), id(2));
});

heroTest("opens on a ready Shuffle and moves between More and the grid without fetching", async tv => {
    const held = tv.fake.hold("/catalog/query", true);
    tv.fake.script("/shuffles/capabilities", { status: 200, body: { allowed: true, state: "available", scope_kinds: ["user_collection"] } });
    tv.fake.script("/profile/sections/settings?scope=home", { status: 200, body: { items: [] } });
    try {
        await tv.page.locator(OPEN).click();
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1 &&
            tv.fake.requests.some(request => request.path === "/shuffles/capabilities"), "Shuffle ready ahead of titles");
        await afterPaint(tv);
    } finally { held.release(); }
    await tv.page.locator('.collection-hero [data-focus="more"]').waitFor();
    await tv.page.locator(".collection-detail-grid .browse-card").first().waitFor();
    assert.equal(await tv.focused(), "shuffle");
    const before = tv.fake.requests.length;
    await tv.remote(39);
    assert.equal(await tv.focused(), "more");
    await tv.remote(40);
    assert.equal(await tv.focused(), id(1));
    await tv.remote(38);
    assert.equal(await tv.focused(), "more");
    assert.equal(tv.fake.requests.length, before);
});

heroTest("offers a permitted Library without letting a non-creator change sharing or Home", async tv => {
    tv.fake.script("/collections/u1", { status: 200, headers: { ETag: '"v1"' },
        body: { id: "u1", name: "Weekend", creator_profile_id: "p-other", is_shared: true } });
    tv.fake.script("/profile/sections/settings?scope=home", problem(403, "forbidden", "private section"));
    tv.fake.script("/profile/sections/settings?scope=library&library_id=12", { status: 200, body: { items: [] } });
    await tv.page.locator(OPEN).click();
    await tv.page.locator('.collection-hero [data-focus="more"]').click();
    const dialog = tv.page.getByRole("dialog");
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator("[data-focus]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus"))), ["home", "retry-placement", "library:12", "library:13"]);
    assert.equal(tv.fake.requests.filter(r => r.path === "/collections/capabilities").length, 0);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "more");
});

heroTest("lets an empty Collection retry Home placement without replaying a failed write", async (tv, catalog) => {
    catalog.failNext("/catalog/query", batch([]));
    const home = "/profile/sections/settings?scope=home";
    const overrides = "/profile/sections?scope=home";
    const empty = { status: 200, body: { items: [] } };
    const pinned = { status: 200, body: { items: [{
        id: "pinned", section_type: "collection", title: "Weekend", default_title: "", featured: false, item_limit: 20,
        hidden: false, is_custom: true, customized: true, position: 0, config: { user_collection_id: "u1" },
    }] } };
    tv.fake.script(home, empty, empty, problem(422, "invalid_request", "private Home status"), empty, empty, pinned);
    tv.fake.script(overrides, empty, problem(422, "invalid_request", "private section title"), empty, { status: 204 });
    const writes = () => tv.fake.requests.filter(r => r.path === overrides && r.method === "PUT");
    const reads = () => tv.fake.requests.filter(r => r.path === home && r.method === "GET").length;
    await tv.page.locator(OPEN).click();
    const more = tv.page.locator('.collection-hero [data-focus="more"]');
    await more.waitFor();
    assert.equal(await tv.focused(), "back");
    await tv.remote(38);
    assert.equal(await tv.focused(), "more");
    const dialog = tv.page.getByRole("dialog");
    const pin = dialog.locator('[data-focus="home"]:not([aria-disabled="true"])');
    await tv.page.keyboard.press("Enter");
    await pin.click();
    const retry = dialog.locator('[data-focus="retry-placement"]');
    await retry.waitFor();
    assert.equal(await pin.getAttribute("aria-checked"), "false");
    assert.doesNotMatch(await dialog.innerText(), /private section title/);
    await retry.click();
    await pin.waitFor({ state: "detached" });
    await retry.getByRole("alert").waitFor();
    assert.equal(await tv.focused(), "retry-placement");
    assert.doesNotMatch(await dialog.innerText(), /private Home status/);
    assert.equal(reads(), 3);
    assert.equal(writes().length, 1);
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.collection-hero [data-focus="more"][aria-busy="false"]').waitFor();
    assert.equal(await tv.focused(), "more");
    assert.equal(reads(), 4);
    assert.equal(writes().length, 1);
    await tv.page.keyboard.press("Enter");
    await pin.click();
    await tv.page.locator(".collection-hero").getByText("On Home", { exact: true }).waitFor();
    assert.equal(reads(), 6);
    assert.equal(writes().length, 2);
    assert.equal(await tv.focused(), "more");
    assert.deepEqual(cursors(tv), [undefined]);
    await tv.remote(40);
    assert.equal(await tv.focused(), "back");
    const beforeBack = tv.fake.requests.length;
    await tv.remote(BACK);
    await tv.page.locator('[data-view="home"]').waitFor();
    const refreshes = () => tv.fake.requests.slice(beforeBack).filter(r => r.method === "GET" && r.path.startsWith("/home/sections"));
    await tv.eventually(async () => refreshes().length > 0 && tv.pendingReplies === 0, "Home reloaded after the confirmed pin");
    assert.deepEqual(refreshes().map(r => r.headers["x-profile-id"]), ["p-owner"]);
    assert.equal(writes().length, 2);
});
