// A single Collection expands into SectionCatalogView (silo-apple eacb13fa).
// TVCollectionsRow (6eea7cf7) instead opens each Collection directly.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeHome } from "../native/support/fakeHome.ts";
import { problem, type Reply } from "../native/support/fakeSilo.ts";
import { afterPaint, homeDetailsRead, suiteBrowser, openTv, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const BACK = 10009;
const SERVER = { id: "c1", source: "library", title: "Franchises", poster_url: "", item_count: 6, library_id: "12" };
const PERSONAL = { id: "u1", source: "user", title: "Rainy day", poster_url: "", item_count: 1, creator_profile_id: "p-owner" };
const ROW = { id: "franchises", sectionType: "collection_posters", title: "Pick a franchise", items: [] as string[], collections: [SERVER, PERSONAL] };

async function open(catalog: FakeCatalog, body: (tv: Tv) => Promise<void>): Promise<void> {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        tv.fake.catalog = catalog;
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "signed in");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await homeDetailsRead(tv);
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Home answers delivered");
        await body(tv);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

const HOME_SETTINGS = "/profile/sections/settings?scope=home";
const LIBRARY_SETTINGS = "/profile/sections/settings?scope=library&library_id=12";
const CAPABILITIES = "/shuffles/capabilities";
const SUPPORTED = { status: 200, body: { allowed: true, state: "available", scope_kinds: ["user_collection", "library_collection"] } };
const PICK = { status: 201, body: { id: "pick-1", current: { content_id: "movie:m0001" }, next: { content_id: "movie:m0002" } } };
const SHUFFLE = '.section-catalog [data-focus="shuffle"]';
const GRID = ".section-catalog-grid .browse-card";

function collectionHome(): FakeHome {
    const catalog = new FakeHome();
    catalog.cardUserState = true;
    const row = catalog.households.get("p-owner")?.sections.find(section => section.id === "recent/12");
    assert.ok(row);
    row.sectionType = "collection";
    return catalog;
}

function layout(id: string, config: Record<string, string>, hidden = false): Reply {
    const row = { section_type: "collection", title: "Picks", default_title: "", featured: false, item_limit: 20, is_custom: true, customized: false, position: 0 };
    return { status: 200, body: { items: [
        { ...row, id: "decoy", hidden: false, config: { user_collection_id: "unrelated" } },
        { ...row, id, hidden, config, position: 1 },
    ] } };
}

const calls = (tv: Tv, path: string) => tv.fake.requests.filter(request => request.path === path);
const sectionQueries = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/catalog/query?") && request.body?.source === "section");

async function expandHome(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="expand:recent/12"]').click();
    await tv.page.locator(GRID).first().waitFor();
}

test("Home Explore all keeps the focused poster when the personal Collection arrives, then shuffles its exact ID once", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "mine/+", library_collection_id: "other" }));
    tv.fake.script("/shuffles", PICK);
    const settings = tv.fake.hold(HOME_SETTINGS);
    await expandHome(tv);
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
    await tv.page.keyboard.press("ArrowRight");
    const top = await tv.page.locator(GRID).first().evaluate(node => node.getBoundingClientRect().top);
    settings.release();
    await tv.page.locator(SHUFFLE).waitFor();
    assert.equal(await tv.focused(), "movie:m0002");
    assert.equal(await tv.page.locator(GRID).first().evaluate(node => node.getBoundingClientRect().top), top);
    assert.deepEqual(calls(tv, HOME_SETTINGS).map(request => request.headers["x-profile-id"]), ["p-owner"]);
    assert.equal(calls(tv, CAPABILITIES).length, 1);
    assert.deepEqual(sectionQueries(tv).map(request => request.body), [{ source: "section", scope: "home", section_id: "recent/12", limit: 60 }]);
    const reads = tv.fake.requests.length;
    await tv.page.keyboard.press("ArrowUp");
    assert.equal(await tv.focused(), "shuffle");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "movie:m0002");
    await tv.page.keyboard.press("ArrowUp");
    await tv.jump(1000);
    assert.deepEqual(tv.fake.requests.slice(reads).map(request => request.path), []);
    const start = tv.fake.hold("/shuffles");
    await tv.page.keyboard.press("Enter");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => calls(tv, "/shuffles").length === 1, "one start");
    start.release();
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "shuffle playback");
    assert.deepEqual(calls(tv, "/shuffles").map(request => request.body), [{ scope: { kind: "user_collection", id: "mine/+" } }]);
    assert.equal(calls(tv, "/watch/movie%3Am0001").length, 1);
    assert.deepEqual(await tv.page.evaluate(() => window.browseHarness.plays.map(({ contentId, startSeconds, shuffleId }) => ({ contentId, startSeconds, shuffleId }))),
        [{ contentId: "movie:m0001", startSeconds: 0, shuffleId: "pick-1" }]);
}));

test("a late Home capability keeps poster focus and opening the card menu cancels a pending Shuffle", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "mine" }));
    tv.fake.script("/shuffles", PICK);
    const capability = tv.fake.hold(CAPABILITIES);
    const layouts = await trackReplyBodies(tv, "/profile/sections/settings", 200);
    await expandHome(tv);
    await tv.eventually(async () => await layouts() === 1 && tv.fake.heldReplies === 1, "only the capability is pending");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "movie:m0002");
    assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
    capability.release();
    await tv.page.locator(SHUFFLE).waitFor();
    assert.equal(await tv.focused(), "movie:m0002");

    const start = tv.fake.hold("/shuffles", true);
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => calls(tv, "/shuffles").length === 1 && tv.fake.heldReplies === 1, "Shuffle pending");
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "movie:m0002");
    const cancelled = tv.page.waitForEvent("requestfailed", request => request.url().endsWith("/shuffles"));
    await tv.down(13);
    await tv.jump(650);
    await tv.up(13);
    await tv.page.getByRole("menu").waitFor();
    assert.equal((await cancelled).failure()?.errorText, "net::ERR_ABORTED");
    start.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "late start delivered");
    assert.equal(await tv.page.getByRole("menu").count(), 1);
    assert.equal(calls(tv, "/watch/movie%3Am0001").length, 0);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 0);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "movie:m0002");
}));

function collectionLibrary(narrowed?: "movies" | "series"): FakeCatalog {
    const catalog = new FakeCatalog();
    const household = catalog.households.get("p-owner");
    const library = household?.libraries.find(entry => entry.type === (narrowed ?? "movies"));
    assert.ok(household && library);
    if (narrowed) library.type = "mixed";
    const items = narrowed === "series" ? ["series:s1", "series:s2"] : ["movie:m0001", "movie:m0002"];
    household.librarySections = [{ id: "shelf", sectionType: "collection", title: "Picks", items }];
    return catalog;
}

async function expandLibrary(tv: Tv, tab = "movies"): Promise<void> {
    await tv.page.locator(`[data-focus="${tab}"]`).click();
    await tv.page.locator('[data-focus="expand:shelf"]').click();
    await tv.page.locator(GRID).first().waitFor();
}

test("Library Explore all uses its Library settings and a late capability keeps the poster focused", () => open(collectionLibrary(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(LIBRARY_SETTINGS, layout("shelf", { library_collection_id: "server/42" }));
    tv.fake.script("/shuffles", PICK);
    const capability = tv.fake.hold(CAPABILITIES);
    await expandLibrary(tv);
    assert.equal(await tv.focused(), "movie:m0001");
    assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
    await tv.page.keyboard.press("ArrowRight");
    capability.release();
    await tv.page.locator(SHUFFLE).waitFor();
    assert.equal(await tv.focused(), "movie:m0002");
    assert.deepEqual(sectionQueries(tv).map(request => request.body), [{ source: "section", scope: "library", library_id: "12", section_id: "shelf", limit: 60 }]);
    assert.equal(calls(tv, CAPABILITIES).length, 1);
    assert.equal(calls(tv, HOME_SETTINGS).length, 0);
    assert.equal(calls(tv, LIBRARY_SETTINGS).length, 1);
    await tv.page.keyboard.press("ArrowUp");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "server Collection plays");
    assert.deepEqual(calls(tv, "/shuffles").map(request => request.body), [{ scope: { kind: "library_collection", id: "server/42" } }]);
}));

for (const tab of ["movies", "series"] as const) {
    test(`a mixed Library narrowed to ${tab} cannot shuffle the whole Collection`, () => open(collectionLibrary(tab), async tv => {
        tv.fake.script(CAPABILITIES, SUPPORTED);
        await expandLibrary(tv, tab);
        assert.equal(tv.fake.requests.filter(request => request.path.startsWith("/profile/sections/settings")).length, 0);
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "expand:shelf");
    }));
}

test("ordinary Home rows do not request Shuffle or the Profile layout", () => open(new FakeHome(), async tv => {
    await expandHome(tv);
    assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
    assert.equal(calls(tv, HOME_SETTINGS).length, 0);
    assert.equal(calls(tv, CAPABILITIES).length, 0);
}));

test("hidden, absent, unconfigured and failed settings keep the ordinary grid without an alert", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    const replies = [
        layout("recent/12", { user_collection_id: "hidden" }, true),
        layout("other", { library_collection_id: "not-this-row" }),
        layout("recent/12", {}),
        problem(404, "not_found", "No settings endpoint"),
    ];
    tv.fake.script(HOME_SETTINGS, ...replies);
    for (const index of replies.keys()) {
        await expandHome(tv);
        await tv.eventually(async () => calls(tv, HOME_SETTINGS).length === index + 1 && tv.pendingReplies === 0, "settings delivered");
        await afterPaint(tv);
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await tv.page.locator(`${SHUFFLE}, [role=alert], [role=alertdialog]`).count(), 0);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "expand:recent/12");
    }
    assert.equal(calls(tv, HOME_SETTINGS).length, 4);
    assert.equal(calls(tv, CAPABILITIES).length, 1);
    assert.equal(calls(tv, "/shuffles").length, 0);
}));

for (const [reason, capability] of [
    ["older Server", problem(404, "not_found", "Unknown endpoint")],
    ["disabled Shuffle", { status: 200, body: { ...SUPPORTED.body, allowed: false } }],
    ["unavailable Shuffle", { status: 200, body: { ...SUPPORTED.body, state: "unavailable" } }],
    ["unsupported personal scope", { status: 200, body: { ...SUPPORTED.body, scope_kinds: ["library_collection"] } }],
] as const) {
    test(`Home keeps the ordinary grid with ${reason}`, () => open(collectionHome(), async tv => {
        tv.fake.script(CAPABILITIES, capability);
        tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "mine", library_collection_id: "wrong" }));
        await expandHome(tv);
        await tv.eventually(async () => tv.pendingReplies === 0, "optional responses settled");
        await afterPaint(tv);
        assert.equal(calls(tv, CAPABILITIES).length, 1);
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await tv.page.locator(`${SHUFFLE}, [role=alert], [role=alertdialog]`).count(), 0);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "expand:recent/12");
    }));
}

test("an unloaded, empty, removed or failed row cannot use an early Collection answer", async () => {
    const catalog = collectionHome();
    const row = catalog.households.get("p-owner")?.sections.find(section => section.id === "recent/12");
    assert.ok(row);
    await open(catalog, async tv => {
        tv.fake.script(CAPABILITIES, SUPPORTED);
        const scope = layout(row.id, { user_collection_id: "mine" });
        tv.fake.script(HOME_SETTINGS, scope, scope, scope);
        const query = "/catalog/query?image_size=small";
        const held = tv.fake.hold(query);
        row.items = [];
        const expand = tv.page.locator('[data-focus="expand:recent/12"]');
        await expand.click();
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1 && calls(tv, HOME_SETTINGS).length === 1, "only the page is pending");
        assert.equal(await tv.focused(), "state");
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        held.release();
        await tv.page.getByText("Nothing here yet", { exact: true }).waitFor();
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        await tv.remote(BACK);
        tv.fake.script(query, problem(404, "not_found", "Removed"), problem(422, "validation_failed", "Invalid"));
        await expand.click();
        await tv.page.getByText("Row unavailable", { exact: true }).waitFor();
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        await tv.remote(BACK);
        await expand.click();
        await tv.page.getByRole("button", { name: /try again/i }).waitFor();
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        assert.equal(calls(tv, "/shuffles").length, 0);
    });
});

test("a rejected cursor replaces the Collection ID with the page and a normal append keeps it", async () => {
    const catalog = collectionHome();
    await open(catalog, async tv => {
        tv.fake.script(CAPABILITIES, SUPPORTED);
        tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "old" }), layout("recent/12", { library_collection_id: "replacement" }));
        await expandHome(tv);
        await tv.page.locator(SHUFFLE).waitFor();
        const lookup = tv.fake.hold(HOME_SETTINGS);
        tv.fake.script("/catalog/query?image_size=small", problem(400, "invalid_cursor", "Changed"));
        const end = tv.page.locator(GRID).last();
        await end.evaluate(node => node.scrollIntoView({ block: "end" }));
        await tv.eventually(async () => calls(tv, HOME_SETTINGS).length === 2 && sectionQueries(tv).length >= 3, "replacement requested");
        assert.equal(await tv.page.locator(SHUFFLE).count(), 0);
        lookup.release();
        await tv.page.locator(SHUFFLE).waitFor();
        await end.evaluate(node => node.scrollIntoView({ block: "end" }));
        await tv.eventually(async () => await tv.page.locator(GRID).count() === 70, "replacement append");
        assert.deepEqual(sectionQueries(tv).map(request => request.body?.cursor), [undefined, "opaque:/+second==", undefined, "opaque:/+second=="]);
        assert.equal(calls(tv, HOME_SETTINGS).length, 2);
        assert.equal(calls(tv, CAPABILITIES).length, 1);
        tv.fake.script("/shuffles", PICK);
        await tv.page.locator(SHUFFLE).click();
        await tv.eventually(async () => calls(tv, "/shuffles").length === 1, "replacement start");
        assert.deepEqual(calls(tv, "/shuffles")[0]?.body, { scope: { kind: "library_collection", id: "replacement" } });
    });
});

test("Shuffle explains an empty pick, a missing Collection and start failures, then OK or Back restores the control and grid", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(HOME_SETTINGS, layout("recent/12", { library_collection_id: "server" }));
    tv.fake.script("/shuffles", problem(409, "conflict", "Private"), PICK, problem(404, "not_found", "Private"), problem(500, "internal", "Private"));
    tv.fake.script("/watch/movie%3Am0001", { status: 200, body: { content_id: "movie:m0001", type: "movie", title: "One", versions: [] } });
    await expandHome(tv);
    await tv.page.locator(SHUFFLE).waitFor();
    await tv.page.keyboard.press("ArrowUp");
    const errors = ["Nothing here can be played.", "Nothing here can be played.", "This is no longer available to shuffle.", "Couldn't start the shuffle. Try again."];
    for (const [index, message] of errors.entries()) {
        await tv.page.keyboard.press("Enter");
        const alert = tv.page.getByRole("alertdialog", { name: "Couldn't Shuffle" });
        await alert.waitFor();
        assert.equal(await alert.locator(".browse-alert-message").innerText(), message);
        assert.equal(await tv.page.locator(".section-catalog-grid").getAttribute("aria-hidden"), "true");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "alert-ok");
        if (index % 2 === 0) await tv.remote(BACK);
        else await tv.page.keyboard.press("Enter");
        assert.equal(await alert.count(), 0);
        assert.equal(await tv.focused(), "shuffle");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001");
        await tv.page.keyboard.press("ArrowUp");
    }
    assert.equal(calls(tv, "/shuffles").length, 4);
    assert.equal(calls(tv, "/watch/movie%3Am0001").length, 1);
    assert.equal(sectionQueries(tv).length, 1);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 0);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "expand:recent/12");
}));

test("Details cancels a late layout, and returning keeps the grid and resolves the current Collection", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "old" }), layout("recent/12", { library_collection_id: "new" }));
    const old = tv.fake.hold(HOME_SETTINGS, true);
    await expandHome(tv);
    await tv.eventually(async () => tv.fake.heldReplies === 1, "layout pending");
    const cancelled = tv.page.waitForEvent("requestfailed", request => request.url().endsWith(HOME_SETTINGS));
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    await cancelled;
    await tv.remote(BACK);
    await tv.page.locator(SHUFFLE).waitFor();
    old.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "late layout delivered");
    assert.equal(sectionQueries(tv).length, 1);
    assert.equal(calls(tv, HOME_SETTINGS).length, 2);
    assert.equal(await tv.focused(), "movie:m0001");
    await tv.page.keyboard.press("ArrowUp");
    const start = tv.fake.hold("/shuffles", true);
    tv.fake.script("/shuffles", PICK);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => calls(tv, "/shuffles").length === 1, "start pending");
    assert.deepEqual(calls(tv, "/shuffles")[0]?.body, { scope: { kind: "library_collection", id: "new" } });
    const left = tv.page.waitForEvent("requestfailed", request => request.url().endsWith("/shuffles"));
    await tv.remote(BACK);
    await left;
    start.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "late start delivered");
    assert.equal(await tv.focused(), "expand:recent/12");
    assert.equal(calls(tv, "/watch/movie%3Am0001").length, 0);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 0);
}));

test("a Profile change cancels a pending Shuffle pick without playing or presenting an alert", () => open(collectionHome(), async tv => {
    tv.fake.script(CAPABILITIES, SUPPORTED);
    tv.fake.script(HOME_SETTINGS, layout("recent/12", { user_collection_id: "personal" }));
    tv.fake.script("/shuffles", PICK);
    const pick = tv.fake.hold("/watch/movie%3Am0001", true);
    await expandHome(tv);
    await tv.page.locator(SHUFFLE).click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "watch detail pending");
    const cancelled = tv.page.waitForEvent("requestfailed", request => request.url().includes("/watch/movie%3Am0001"));
    await tv.page.evaluate(() => window.browseHarness.clearProfile());
    await cancelled;
    pick.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "pick delivered");
    assert.equal(calls(tv, "/shuffles").length, 1);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 0);
    assert.equal(await tv.page.locator('.section-catalog, [role=alertdialog]').count(), 0);
}));

function withRow(libraryRows = false): FakeHome {
    const catalog = new FakeHome();
    const household = catalog.households.get("p-owner");
    assert.ok(household);
    household.sections.push({ ...ROW, collections: [...ROW.collections] });
    if (libraryRows) household.librarySections = [{ ...ROW, collections: [...ROW.collections] }, { id: "library-picks", sectionType: "recently_added", title: "Library Picks", items: ["movie:m0001", "movie:m0002"] }];
    return catalog;
}

test("Home draws a row of collections as poster cards with no Explore all card", () => open(withRow(), async tv => {
    const row = tv.page.locator('[data-view="home"] [data-section="franchises"]');
    await row.waitFor();
    assert.equal(await row.locator(".browse-section-title").innerText(), "Pick a franchise");
    assert.deepEqual(await row.locator(".browse-card").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["collection:library:c1", "collection:user:u1"]);
    assert.equal(await row.locator('[data-focus^="expand:"]').count(), 0, "a row of collections has no Explore all");
    assert.match(await row.locator('[data-focus="collection:library:c1"]').innerText(), /Franchises/);
    // Poster cards, the size of the title posters in the rows around them.
    const poster = await row.locator('[data-focus="collection:library:c1"] .browse-art').evaluate(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }));
    const title = await tv.page.locator('[data-section="recent/12"] .browse-art').first().evaluate(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }));
    assert.deepEqual(poster, title);
    // The card around the poster is the title card's footprint too, not the landscape collection tile (430 x 234 with padding).
    const box = (selector: string) => tv.page.locator(selector).first().evaluate(node => { const rect = node.getBoundingClientRect(); return { width: rect.width, height: rect.height, padding: getComputedStyle(node).padding }; });
    const card = await box('[data-section="franchises"] [data-focus="collection:library:c1"]');
    const titleCard = await box('[data-section="recent/12"] .browse-card');
    assert.equal(card.width, titleCard.width, "the same card width as a title poster");
    assert.equal(card.padding, titleCard.padding, "the same card padding");
    assert.ok(card.height >= poster.height, `the card (${card.height}) holds its poster (${poster.height})`);
    // No poster: the stacked-cards symbol fills the poster, not a corner of it.
    const symbol = await tv.page.locator('[data-section="franchises"] [data-focus="collection:library:c1"] .collection-stack').evaluate(node => { const rect = node.getBoundingClientRect(); return { width: rect.width, height: rect.height }; });
    assert.deepEqual(symbol, poster);
}));

test("Home keeps the rows around a row of collections, and a row of collections the server left empty is not drawn", () => {
    const catalog = withRow();
    catalog.households.get("p-owner")?.sections.push({ id: "none", sectionType: "collection_posters", title: "Nothing here", items: [], collections: [] });
    return open(catalog, async tv => {
        assert.equal(await tv.page.locator('[data-view="home"] [data-section="none"]').count(), 0);
        assert.equal(await tv.page.locator('[data-view="home"] [data-section="recent/12"]').count(), 1);
    });
});

test("a server collection opens in its library and a personal collection opens on its own page, and Back returns to the card", () => open(withRow(), async tv => {
    await tv.page.locator('[data-focus="collection:library:c1"]').click();
    await tv.page.locator('[data-view^="results:12:"]').waitFor();
    assert.equal(await tv.page.locator(".collection-detail-title").textContent(), "Franchises");
    assert.equal(await tv.page.locator(".collection-detail-title").innerText(), "FRANCHISES");
    const cards = tv.page.locator(".collection-detail-grid .browse-card");
    await cards.nth(59).waitFor();
    const server = tv.fake.requests.filter(request => request.path.startsWith("/catalog/query")).at(-1)?.body as Record<string, unknown>;
    assert.equal(server.source, "library_collection");
    assert.equal(server.collection_id, "c1");
    assert.equal(await tv.page.locator('[data-focus="previous"], [data-focus="next"]').count(), 0);
    await cards.nth(55).focus();
    await cards.nth(69).waitFor();
    assert.equal(await cards.count(), 70);
    assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "library_collection").map(r => r.body?.cursor), [undefined, "cursor-60"]);
    await tv.remote(BACK);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "collection:library:c1", "Back keeps the card");
    await tv.page.locator('[data-focus="collection:user:u1"]').click();
    await tv.page.locator(".browse-title", { hasText: "Rainy day" }).waitFor();
    await cards.first().waitFor();
    const personal = tv.fake.requests.filter(request => request.path.startsWith("/catalog/query")).at(-1)?.body as Record<string, unknown>;
    assert.equal(personal.source, "user_collection");
    assert.equal(personal.collection_id, "u1");
    assert.equal(personal.library_id, undefined, "a personal collection is read without a library");
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
}));

test("a focused collection card on Home keeps a clear tile under the focused title card's caption colours", () => open(withRow(), async tv => {
    const focusedLook = async (selector: string): Promise<{ background: string; title: string; subtitle: string | undefined }> => {
        await tv.page.locator(selector).first().focus();
        await tv.jump(500);
        return tv.page.locator(selector).first().evaluate(node => {
            // The caption's focus colour is a CSS transition on the wall clock, which tv.jump does not advance.
            for (const animation of node.getAnimations({ subtree: true })) animation.finish();
            const subtitle = node.querySelector(".browse-card-subtitle");
            return { background: getComputedStyle(node).backgroundColor, title: getComputedStyle(node.querySelector(".browse-card-title")!).color, subtitle: subtitle === null ? undefined : getComputedStyle(subtitle).color };
        });
    };
    const titleCard = await focusedLook('[data-section="recent/12"] .browse-card');
    const collectionCard = await focusedLook('[data-section="franchises"] [data-focus="collection:library:c1"]');
    assert.deepEqual(collectionCard, { background: "rgba(0, 0, 0, 0)", title: "rgb(255, 255, 255)", subtitle: "rgba(255, 255, 255, 0.92)" }, "a clear tile under the focused white caption");
    assert.deepEqual(collectionCard, titleCard);
}));

test("a focused collection card previews itself in the Home hero and reads no title detail", () => open(withRow(), async tv => {
    const detailReads = (since: number): string[] => tv.fake.requests.slice(since).map(request => request.path).filter(path => path.startsWith("/catalog/items/"));
    const before = tv.fake.requests.length;
    await tv.page.locator('[data-focus="collection:library:c1"]').focus();
    await tv.eventually(async () => (await tv.page.locator(".skyline-title").first().innerText()) === "Franchises", "the hero names the focused collection");
    // A collection is no title: the hero reads no title detail for it (Apple builds its preview with no content id).
    await tv.jump(2000);
    await afterPaint(tv);
    await tv.eventually(async () => tv.pendingReplies === 0, "answers delivered");
    assert.deepEqual(detailReads(before), []);
    // The same wait does read a title's detail, so the check above can fail.
    const control = tv.fake.requests.length;
    await tv.page.locator('[data-section="recent/12"] .browse-card').nth(6).focus();
    await tv.jump(2000);
    await afterPaint(tv);
    await tv.eventually(async () => tv.pendingReplies === 0, "answers delivered");
    assert.equal(detailReads(control).length, 1, "a focused title reads its detail");
}));

test("a library page's Recommended shelves include a row of collections, in the server's order, with no Explore all card", () => open(withRow(true), async tv => {
    await tv.page.locator('[data-focus="movies"]').click();
    await tv.page.locator('[data-view="library:12"]').waitFor();
    await tv.page.locator('[data-section="library-picks"] .browse-card').first().waitFor();
    assert.deepEqual(await tv.page.locator(".skyline-content [data-section]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-section"))), ["franchises", "library-picks"]);
    assert.equal(await tv.page.locator('[data-section="franchises"] [data-focus^="expand:"]').count(), 0);
    await tv.page.locator('[data-focus="collection:library:c1"]').click();
    await tv.page.locator('[data-view^="results:12:"]').waitFor();
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:library:c1");
    await tv.page.locator('[data-focus="collection:user:u1"]').click();
    const cards = tv.page.locator(".collection-detail-grid .browse-card");
    await cards.nth(59).waitFor();
    await cards.nth(55).focus();
    await cards.nth(69).waitFor();
    assert.equal(await tv.focused(), "movie:m0056");
    const query = { source: "user_collection", collection_id: "u1", match: "all", limit: 60 };
    assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body), [query, { ...query, cursor: "cursor-60" }]);
    await tv.remote(BACK);
    assert.equal(await tv.focused(), "collection:user:u1");
}));

test("Shuffle cancels a personal Collection continuation before playback", () => open(withRow(), async tv => {
    tv.fake.script("/shuffles/capabilities", { status: 200, body: { allowed: true, state: "available", scope_kinds: ["user_collection"] } });
    tv.fake.script("/shuffles", { status: 200, body: { id: "sh1", current: { content_id: "movie:m0001" }, next: { content_id: "movie:m0002" } } });
    await tv.page.locator('[data-focus="collection:user:u1"]').click();
    const shuffle = tv.page.locator('[data-focus="shuffle"]');
    await shuffle.waitFor();
    const cards = tv.page.locator(".collection-detail-grid .browse-card");
    const cursors = () => tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor);
    const held = tv.fake.hold("/catalog/query", true);
    const refresh = tv.fake.hold("/catalog/query", true);
    try {
        await cards.nth(55).focus();
        await tv.eventually(async () => cursors().length === 2, "pending continuation");
        const cancelled = tv.page.waitForEvent("requestfailed", { predicate: req => new URL(req.url()).pathname === "/api/v2/catalog/query", timeout: 5000 });
        await shuffle.click();
        await cancelled;
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "Shuffle started playback");
        assert.deepEqual(await tv.page.evaluate(() => window.browseHarness.plays.map(play => play.contentId)), ["movie:m0001"]);
        held.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0, "late continuation released");
        await tv.page.evaluate(() => window.browseHarness.resume());
        await tv.eventually(async () => cursors().length === 3, "Collection refresh after playback");
        assert.equal(await cards.count(), 60);
        assert.equal(await tv.focused(), "shuffle");
        assert.deepEqual(cursors(), [undefined, "cursor-60", undefined]);
    } finally { held.release(); refresh.release(); }
}));

test("playback refreshes watched badges on page two even when the first page is unchanged", async () => {
    const catalog = withRow();
    await open(catalog, async tv => {
        tv.fake.script(CAPABILITIES, SUPPORTED);
        tv.fake.script("/shuffles", PICK);
        await tv.page.locator('[data-focus="collection:user:u1"]').click();
        const cards = tv.page.locator(".collection-detail-grid .browse-card");
        await cards.nth(55).focus();
        await cards.nth(69).waitFor();
        const watched = cards.nth(69).locator(".card-watch-status-played");
        assert.equal(await watched.count(), 0);
        await tv.page.locator('[data-focus="shuffle"]').click();
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "playing");
        const query = { source: "user_collection", collection_id: "u1", limit: 60, match: "all" };
        const first = catalog.route("POST", "/catalog/query", "p-owner", query)!;
        const last = catalog.route("POST", "/catalog/query", "p-owner", { ...query, cursor: "cursor-60" })!;
        (last.body as { items: Record<string, unknown>[] }).items[9]!.user_state = { played: true };
        catalog.failNext("/catalog/query", first, last);
        await tv.page.evaluate(() => window.browseHarness.resume());
        await watched.waitFor({ timeout: 5000 });
        assert.equal(await cards.count(), 70);
        assert.equal(await tv.focused(), "shuffle");
        assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor),
            [undefined, "cursor-60", undefined, "cursor-60"]);
    });
});

for (const cover of ["playback", "Authority loss"] as const) test(cover + " cancels a personal Collection retry", async () => {
    const catalog = withRow();
    await open(catalog, async tv => {
        tv.fake.script(CAPABILITIES, SUPPORTED);
        tv.fake.script("/shuffles", { status: 200, body: { id: "sh1", current: { content_id: "movie:m0001" }, next: { content_id: "movie:m0002" } } });
        await tv.page.locator('[data-focus="collection:user:u1"]').click();
        const cards = tv.page.locator(".collection-detail-grid .browse-card");
        await cards.nth(59).waitFor();
        catalog.failNext("/catalog/query", problem(422, "invalid_request", "private failure"));
        await cards.last().focus();
        await tv.page.locator('[data-focus="retry"]').waitFor();
        if (cover === "playback") {
            await tv.page.locator('[data-focus="shuffle"]').click();
            await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "playing");
        } else await tv.page.evaluate(() => window.browseHarness.clearProfile());
        await tv.jump(35000);
        await afterPaint(tv);
        assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor), [undefined, "cursor-60"]);
    });
});

test("a new Profile cannot see a remembered first page with the same Collection ID", async () => {
    const catalog = withRow();
    catalog.households.get("p-kid")!.sections.push({ ...ROW, collections: [PERSONAL] });
    await open(catalog, async tv => {
        const poster = tv.page.locator('[data-focus="collection:user:u1"]');
        await poster.click();
        await tv.page.locator('.collection-detail-grid [data-focus="movie:m0056"]').waitFor();
        await tv.remote(BACK);
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"] [data-section="kids_picks"]').waitFor();
        const held = tv.fake.hold("/catalog/query", true);
        try {
            await poster.click({ timeout: 5000 });
            await tv.eventually(async () => tv.fake.heldReplies === 1, "other Profile's read");
            assert.equal(await tv.page.locator(".collection-detail-grid .browse-card").count(), 0);
            assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor), [undefined, undefined]);
        } finally { held.release(); }
    });
});

test("a personal Collection cannot append after a Profile switch", () => open(withRow(), async tv => {
    await tv.page.locator('[data-focus="collection:user:u1"]').click();
    await tv.page.locator('.collection-detail-grid [data-focus="movie:m0056"]').waitFor();
    const held = tv.fake.hold("/catalog/query", true);
    try {
        await tv.page.locator('.collection-detail-grid [data-focus="movie:m0056"]').focus();
        await tv.eventually(async () => tv.fake.requests.some(r => r.body?.cursor === "cursor-60"), "pending continuation");
        const cancelled = tv.page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === "/api/v2/catalog/query");
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        await cancelled;
        assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"] [data-section="kids_picks"]').waitFor();
        const focus = await tv.focused();
        held.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0, "old reply released");
        await afterPaint(tv);
        assert.equal(await tv.focused(), focus);
        assert.equal(await tv.page.locator(".collection-detail-grid").count(), 0);
        assert.equal(await tv.page.locator('[data-section="kids_picks"]').count(), 1);
        assert.deepEqual(tv.fake.requests.filter(r => r.body?.source === "user_collection").map(r => r.body?.cursor), [undefined, "cursor-60"]);
    } finally { held.release(); }
}));
