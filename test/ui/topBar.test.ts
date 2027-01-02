import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { FakeRequests } from "../native/support/fakeRequests.ts";
import type { Reply } from "../native/support/fakeSilo.ts";
import { PRIMARY_MENU_KEY, type PrimaryMenu } from "../../src/contracts/v2/navigation.ts";
import { HIDDEN_KEY } from "../../src/contracts/v2/settings.ts";
import { afterPaint, jumpUntil, suiteBrowser, openTv, homeDetailsRead, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

class RecommendationsCatalog extends FakeCatalog {
    recommendationReply: Reply | undefined;
    override route(method: string, path: string, profile: string | undefined, body?: Record<string, unknown>): Reply | undefined {
        if (path.startsWith("/recommendations/discover")) {
            if (this.recommendationReply !== undefined) return this.recommendationReply;
            const card = super.route("GET", "/catalog/items/movie%3Am0001", profile)?.body;
            assert.ok(card);
            return { status: 200, body: { items: [
                { type: "popular", title: "Popular", kind: "popular", items: [card] },
                { type: "cluster", title: "For You", kind: "cluster", key: "0", items: [card] },
                { type: "future", title: "A new shelf", items: [card] },
            ] } };
        }
        if (path.startsWith("/recommendations/section/cluster")) {
            const card = super.route("GET", "/catalog/items/movie%3Am0001", profile)?.body;
            return { status: 200, body: { type: "cluster", title: "For You", kind: "cluster", key: "0", items: [card] } };
        }
        return super.route(method, path, profile, body);
    }
}

async function start(tv: Tv, menu: PrimaryMenu | null = null, catalog: FakeCatalog = new RecommendationsCatalog(), offerSignOut = false): Promise<void> {
    tv.fake.catalog = catalog;
    const settings = new FakeSettings(tv.fake);
    settings.profile().set(PRIMARY_MENU_KEY, menu);
    settings.profile().set(HIDDEN_KEY, catalog.households.get("p-owner")?.hidden ?? null);
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "signed in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(offer => window.browseHarness.mount(offer), offerSignOut);
    await tv.page.locator('.browse[data-view="home"] .browse-card').first().waitFor();
    await homeDetailsRead(tv);
}

async function noFurtherReads(tv: Tv): Promise<void> {
    // A request leaves the page before the fake records it, so take the count once a settled turn sends nothing more.
    await tv.eventually(async () => {
        const requests = tv.fake.requests.length;
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "answers delivered");
        await afterPaint(tv);
        return tv.fake.requests.length === requests && tv.pendingReplies <= tv.fake.heldReplies;
    }, "no further reads");
}

class ProfileDestinationsCatalog extends FakeRequests {
    constructor() {
        super();
        for (const id of ["movie:m0001", "movie:m0002"]) {
            const title = this.titles.get(id);
            assert.ok(title);
            this.titles.set(id, { ...title, backdrop: `/art/${id}.svg` });
        }
    }
    override route(method: string, path: string, profile: string | undefined, body?: Record<string, unknown>): Reply | undefined {
        if (path.startsWith("/catalog/query") && body?.source === "history") {
            const card = super.route("GET", "/catalog/items/movie%3Am0002", profile)?.body;
            return { status: 200, body: { window_cursor: "history", items: [card], total: 1, total_exact: true, page: { has_more: false } } };
        }
        return super.route(method, path, profile, body);
    }
}

for (const root of ["home", "movies"] as const) for (const destination of ["History", "Requests"] as const) test(`${destination} Back restores the selected ${root} tab and its hero`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, null, new ProfileDestinationsCatalog());
        await tv.page.locator(`[data-focus="${root}"]`).click();
        const page = tv.page.locator(`.browse[data-view="${root === "home" ? "home" : "library:12"}"]`);
        await page.locator('.browse-card').first().waitFor();
        await page.locator('.browse-card').first().focus();
        await tv.jump(500);
        await page.locator('.skyline-marquee-art:not(.skyline-outgoing) .skyline-backdrop').evaluate(async image => { await (image as HTMLImageElement).decode(); });
        const hero = () => tv.page.locator('.skyline-marquee').evaluate(node => ({ title: node.querySelector('.skyline-marquee-layer .skyline-title')?.textContent, image: node.querySelector('.skyline-marquee-art:not(.skyline-outgoing) img')?.getAttribute('src') }));
        const expected = await hero();
        assert.ok(expected.image?.includes("/art/"), "origin has loaded backdrop artwork");
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.getByRole("menuitem", { name: destination, exact: true }).click();
        await tv.page.locator(destination === "History" ? '.browse[data-view="personal:history"] .browse-card' : '.requests-hub .browse-card').first().waitFor();
        if (destination === "History") {
            await tv.page.locator('.browse[data-view="personal:history"] .browse-card').last().focus();
            await tv.jump(500);
        }
        await tv.remote(10009);
        // Requests is a root page under the bar: the first Back reaches the bar, the second returns to the tab.
        if (destination === "Requests") { assert.equal(await tv.focused(), root); await tv.remote(10009); }
        assert.equal(await tv.focused(), root);
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
        await tv.jump(1000);
        assert.equal(await tv.focused(), root);
        assert.deepEqual(await hero(), expected, "Back restores the originating page's title and backdrop");
        await page.locator('.skyline-marquee-art:not(.skyline-outgoing) .skyline-backdrop').evaluate(async image => { await (image as HTMLImageElement).decode(); });
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.remote(10009);
        assert.equal(await tv.focused(), "profiles", "Back from the menu itself still restores the avatar");
    } finally { await tv.page.context().close(); }
});

for (const root of ["home", "movies"] as const) test(`Settings Back from ${root} selects the Home tab`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, null, new ProfileDestinationsCatalog());
        await tv.page.locator(`[data-focus="${root}"]`).click();
        await tv.page.locator(`.browse[data-view="${root === "home" ? "home" : "library:12"}"] .browse-card`).first().waitFor();
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.page.locator('[data-focus="general"]').waitFor();
        assert.equal(await tv.focused(), "general");
        await tv.remote(10009);
        assert.equal(await tv.page.locator(".settings").count(), 0);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home");
        assert.equal(await tv.focused(), "home");
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
    } finally { await tv.page.context().close(); }
});

test("Down from the avatar enters the open profile menu and leaves it for Continue Watching after Back", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "true", "focus opens the profile menu");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "history", "Down enters History, the first row, while the menu is open");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "profiles");
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001", "after Back, Down reaches the first Continue Watching card");
        assert.equal(await tv.page.evaluate(() => document.activeElement?.closest("[data-section]")?.getAttribute("data-section")), "continue_watching");
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false", "the menu stays closed");
        assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").isVisible(), false);
    } finally { await tv.page.context().close(); }
});

test("Down from the avatar before the dwell opens the menu on History", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="profiles"]').focus();
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false", "the dwell has not opened the menu");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "history", "Down before the dwell still enters History");
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "true");
    } finally { await tv.page.context().close(); }
});

// TVProfileDropdown.panel (silo-apple 5780c84 `tvOS/Navigation/TVTopMenuBar.swift:1185-1215`): History, Requests and
// Watch Party, a divider, then Settings, the profile row, Change Account and Sign Out.
test("the profile menu lists Apple's rows in Apple's order with the divider before Settings", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, null, new ProfileDestinationsCatalog(), true);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        await tv.page.locator('.skyline-selector[data-menu-kind="profile"] [data-focus="requests"]').waitFor();
        const rows = await tv.page.locator(".skyline-selector[data-menu-kind=\"profile\"] > *").evaluateAll(nodes => nodes.map(node =>
            node.classList.contains("skyline-menu-divider") ? "divider" : node.classList.contains("skyline-profile-header") ? "header" : node.textContent ?? ""));
        assert.deepEqual(rows, ["header", "History", "Requests", "divider", "Settings", "Switch Profile", "Sign Out"]);
    } finally { await tv.page.context().close(); }
});

// The dwell previews the menu with focus left on the avatar (TVMainTabView.swift:802-831); Select opens it and
// enters the first row, also when the dwell already opened it (openProfilePanelImmediately, :835-853).
for (const how of ["Select", "the dwell, then Select"] as const) test(`${how} on the avatar enters History`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const avatar = tv.page.locator('[data-focus="profiles"]');
        await avatar.focus();
        if (how !== "Select") {
            await tv.jump(250);
            assert.equal(await avatar.getAttribute("aria-expanded"), "true", "the dwell opens the menu");
            await tv.jump(500);
            assert.equal(await tv.focused(), "profiles", "the dwell leaves focus on the avatar");
            assert.equal(await tv.page.locator(".skyline-selector .skyline-menu-item:focus").count(), 0, "no row is highlighted");
        }
        await tv.page.keyboard.press("Enter");
        assert.equal(await avatar.getAttribute("aria-expanded"), "true");
        assert.equal(await tv.focused(), "history", "Select enters the first row");
    } finally { await tv.page.context().close(); }
});

// TVProfileDropdown (silo-apple 5780c84 `tvOS/Navigation/TVTopMenuBar.swift:1185`, `:1232-1252`, `:1264-1285`): 14 pt
// padding, a 10 pt VStack, rows of 22 pt semibold SF Pro (a 27 pt line) with 14 pt vertical padding, and a header whose
// name and server line sit 2 pt apart. Measured on Apple TV: a 65 px row pitch, 76 across the divider.
test("profile menu rows keep Apple's 55 px height, 65 px pitch and 76 px step across the divider", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv, null, new ProfileDestinationsCatalog(), true);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        await tv.page.locator('.skyline-selector[data-menu-kind="profile"] [data-focus="requests"]').waitFor();
        const layout = await tv.page.locator('.skyline-selector[data-menu-kind="profile"]').evaluate(panel => {
            for (const animation of document.getAnimations()) animation.finish();
            const top = panel.getBoundingClientRect().top;
            const box = (node: Element | null) => { const rect = (node as HTMLElement).getBoundingClientRect(); return [Math.round((rect.top - top) * 10) / 10, Math.round(rect.height * 10) / 10]; };
            return {
                header: box(panel.querySelector(".skyline-profile-header")),
                server: box(panel.querySelector(".skyline-profile-server")),
                divider: box(panel.querySelector(".skyline-menu-divider")),
                rows: [...panel.querySelectorAll(".skyline-menu-item")].map(box),
                height: Math.round(panel.getBoundingClientRect().height * 10) / 10,
            };
        });
        assert.deepEqual(layout.header, [14, 64]);
        assert.deepEqual(layout.server, [53, 17], "the server line sits 2 px under the name");
        assert.deepEqual(layout.rows, [[88, 55], [153, 55], [229, 55], [294, 55], [359, 55]], "History, Requests | Settings, Switch Profile, Sign Out");
        assert.deepEqual(layout.divider, [218, 1]);
        assert.equal(layout.height, 428);
    } finally { await tv.page.context().close(); }
});

// The header's server line is SF Mono 14 with tracking 1.4 (TVTopMenuBar.swift:1240-1245). Roboto Mono advances 0.6em
// to SF Mono's 0.618em, so the line adds the 0.25 px difference to Apple's tracking.
test("the profile header's server line is the bundled mono face at Apple's tracking", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        const style = await tv.page.locator(".skyline-profile-server").evaluate(node => { const css = getComputedStyle(node); return [css.fontFamily.split(",")[0]?.replace(/"/g, ""), css.fontSize, css.letterSpacing]; });
        assert.deepEqual(style, ["Roboto Mono", "14px", "1.65px"]);
    } finally { await tv.page.context().close(); }
});

test("focused avatar paints Apple's inset white ring above loaded artwork", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.eventually(async () => tv.pendingReplies === 0, "launch reads settled");
        await afterPaint(tv);
        const avatar = tv.page.locator('[data-focus="profiles"]');
        await avatar.locator('.navigation-avatar').evaluate(node => {
            const image = document.createElement("img");
            image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="red"/></svg>';
            node.appendChild(image);
            return image.decode();
        });
        await avatar.focus();
        const paintedWhite = async (): Promise<boolean> => {
            const png = await avatar.screenshot({ animations: "disabled" });
            return tv.page.evaluate(async source => {
                const image = new Image(); image.src = source; await image.decode();
                const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
                const context = canvas.getContext("2d"); if (context === null) throw new Error("No canvas");
                context.drawImage(image, 0, 0);
                const pixel = context.getImageData(Math.floor(image.width / 2), 2, 1, 1).data;
                return pixel[0] === 255 && pixel[1] === 255 && pixel[2] === 255;
            }, `data:image/png;base64,${png.toString("base64")}`);
        };
        assert.equal(await paintedWhite(), true, "opaque white ring must paint above red artwork");
        await tv.page.locator('[data-focus="home"]').focus();
        assert.equal(await avatar.evaluate(node => getComputedStyle(node).outlineStyle), "none");
        assert.equal(await paintedWhite(), false, "unfocused avatar has no white ring");
    } finally { await tv.page.context().close(); }
});

test("Music is library-gated and opens an explicit unavailable page without video queries", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        catalog.households.get("p-owner")?.libraries.push({ id: "99", name: "Music", type: "music", sort_order: 3 });
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="music"]').click();
        await tv.page.getByText("Music browsing is not available on this TV.", { exact: true }).waitFor();
        assert.equal(tv.fake.requests.some(request => request.path.startsWith("/library/99/") || request.body?.library_id === "99"), false);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "music");
        await tv.remote(10009);
        assert.equal(await tv.page.locator('.browse').getAttribute("data-view"), "home");
        assert.equal(await tv.focused(), "movie:m0001");
    } finally { await tv.page.context().close(); }
});

test("the bar centers fixed roots despite authored order with fixed Search and avatar utilities", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv, { items: [
            { type: "builtin", destination: "home" }, { type: "builtin", destination: "series" },
            { type: "builtin", destination: "movies" }, { type: "builtin", destination: "for_you" },
            { type: "builtin", destination: "calendar" },
        ] });
        await tv.page.waitForFunction(() => document.querySelector(".skyline-roots")?.textContent === "HomeMoviesSeriesFor YouCalendar");
        assert.deepEqual(await tv.page.locator(".browse-nav [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["search", "home", "movies", "series", "for_you", "calendar", "profiles"]);
        const geometry = await tv.page.evaluate(() => {
            const roots = document.querySelector(".skyline-roots")?.getBoundingClientRect();
            const avatar = document.querySelector('[data-focus="profiles"]')?.getBoundingClientRect();
            if (roots === undefined || avatar === undefined) throw new Error("Missing bar");
            return { center: roots.x + roots.width / 2, avatar: [avatar.x, avatar.y, avatar.width, avatar.height] };
        });
        assert.ok(Math.abs(geometry.center - 960) < 1);
        assert.deepEqual(geometry.avatar, [1774, 59, 58, 58]);
        await tv.remote(38);
        assert.equal(await tv.focused(), "home");
        await tv.remote(37);
        assert.equal(await tv.focused(), "search");
    } finally { await tv.page.context().close(); }
});

const problem = (status: number, title: string): Reply => ({ status, body: { type: "about:blank", title, status } });

for (const [status, headline, buttons] of [[401, "Session expired", ["Sign In Again", "Try Again"]], [403, "Not allowed", ["Try Again"]], [404, "Not found", ["Try Again"]], [500, "Something went wrong", ["Try Again"]]] as const) {
    test(`For You with no rows shows Apple's ${status} error page with ${buttons.join(" and ")}`, async () => {
        const tv = await openTv(browser, { app: "browse" });
        try {
            await start(tv, null, new RecommendationsCatalog(), true);
            await tv.page.route("**/api/v2/recommendations/discover**", route => route.fulfill({ status, contentType: "application/problem+json", body: JSON.stringify({ type: "about:blank", title: headline, status }) }));
            await tv.page.locator('[data-focus="for_you"]').click();
            const page = tv.page.locator('[data-view="for_you"] .details-failure');
            await page.waitFor();
            assert.equal(await page.locator(".search-state-title").innerText(), headline);
            assert.deepEqual(await page.evaluate(node => { const box = node.getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2]; }), [960, 510], "ErrorView fills the root page");
            assert.deepEqual(await page.locator(".browse-button").allInnerTexts(), buttons, "a root page has no Go Back");
            assert.equal(await tv.focused(), status === 401 ? "sign-in" : "retry");
            if (status !== 401) return;
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "retry");
            await tv.page.keyboard.press("ArrowUp");
            await tv.page.keyboard.press("Enter");
            await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.signOutCalls) === 1, "Sign In Again signs out");
        } finally { await tv.page.context().close(); }
    });
}

test("For You shares Home shelves and its rows end at their last card", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        const title = catalog.titles.get("movie:m0001");
        assert.ok(title);
        catalog.titles.set(title.id, { ...title, backdrop: "/art/river.svg" });
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('.browse[data-view="for_you"] .browse-card').first().waitFor();
        assert.deepEqual(await tv.page.locator(".browse > .skyline-content .browse-section-title").allTextContents(), ["For You", "Popular", "A new shelf"]);
        assert.equal(await tv.page.locator('.browse').evaluate(node => node.classList.contains("skyline-home")), true);
        assert.equal(await tv.page.locator(".browse > .skyline-marquee .skyline-marquee-art:not(.skyline-outgoing) .skyline-backdrop").count(), 1, "the fixture supplies backdrop artwork");
        assert.equal(await tv.page.locator(".browse > .skyline-marquee .skyline-marquee-art:not(.skyline-outgoing) .skyline-hero-backdrop").count(), 1, "For You uses Home's calibrated artwork and tint owner");
        assert.equal(await tv.page.locator(".browse > .skyline-content .skyline-explore").count(), 0, "RecommendationsView passes no onExploreAll");
        assert.equal(await tv.focused(), "movie:m0001");
        await homeDetailsRead(tv);
        await noFurtherReads(tv);
        const reads = tv.fake.requests.length;
        await tv.remote(39);
        assert.equal(await tv.focused(), "movie:m0001", "the last card is the row's last stop");
        assert.equal(tv.fake.requests.length, reads, "focus does not read");
        assert.equal(tv.fake.requests.some(request => request.path.startsWith("/recommendations/section/")), false);
        assert.equal(tv.fake.requests.some(request => request.path.includes("/home/sections/recommendation")), false);
    } finally { await tv.page.context().close(); }
});

test("each visit to For You reads recommendations again, keeps the cached rows meanwhile and starts at the first row", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const reads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/recommendations/discover")).length;
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
        assert.equal(reads(), 1);
        await tv.remote(40);
        assert.equal(await tv.page.evaluate(() => document.activeElement?.closest("[data-section]") === document.querySelectorAll(".skyline-content [data-section]")[1]), true, "Down reaches the second row");
        const held = tv.fake.hold("/recommendations/discover", true);
        try {
            await tv.page.locator('[data-focus="home"]').click();
            await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
            await tv.page.locator('[data-focus="for_you"]').click();
            await tv.eventually(async () => reads() === 2, "a second discover read");
            assert.ok(await tv.page.locator('[data-view="for_you"] > .skyline-content .browse-card').count() > 0, "cached rows stay on screen while the read runs");
            assert.equal(await tv.page.locator('[aria-label="Loading recommendations"]').count(), 0);
            assert.equal(await tv.page.evaluate(() => document.activeElement?.closest("[data-section]") === document.querySelector(".skyline-content [data-section]")), true, "the rebuilt page starts at its first row");
        } finally { held.release(); }
        await tv.jump(0);
        assert.equal(await tv.page.evaluate(() => document.activeElement?.closest("[data-section]") === document.querySelector(".skyline-content [data-section]")), true, "the answer keeps focus where it is");
    } finally { await tv.page.context().close(); }
});

test("a 403 or 404 on a later For You read keeps the rows on screen", async () => {
    for (const status of [403, 404]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const catalog = new RecommendationsCatalog();
            await start(tv, null, catalog);
            await tv.page.locator('[data-focus="for_you"]').click();
            await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
            await tv.page.locator('[data-focus="home"]').click();
            await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
            catalog.recommendationReply = problem(status, "Refused");
            await tv.page.locator('[data-focus="for_you"]').click();
            await tv.eventually(async () => tv.fake.requests.filter(request => request.path.startsWith("/recommendations/discover")).length === 2, "second read");
            await tv.jump(0);
            assert.ok(await tv.page.locator('[data-view="for_you"] > .skyline-content .browse-card').count() > 0, `${status} keeps the rows`);
            assert.equal(await tv.page.locator(".details-failure").count(), 0);
        } finally { await tv.page.context().close(); }
    }
});

test("a 401 on a later For You read replaces the rows with Sign In Again", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        await start(tv, null, catalog, true);
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
        catalog.recommendationReply = problem(401, "Unauthorized");
        await tv.page.locator('[data-focus="for_you"]').click();
        const page = tv.page.locator('[data-view="for_you"] .details-failure');
        await page.waitFor();
        assert.equal(await page.locator(".search-state-title").innerText(), "Session expired");
        assert.deepEqual(await page.locator(".browse-button").allInnerTexts(), ["Sign In Again", "Try Again"]);
        assert.equal(await tv.page.locator('[data-view="for_you"] .browse-card').count(), 0, "the expired session replaces the retained rows");
        assert.equal(await tv.page.locator(".browse > .skyline-marquee").count(), 0, "no retained marquee behind the error");
        assert.equal(await tv.focused(), "sign-in");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.signOutCalls) === 1, "Sign In Again signs out");
    } finally { await tv.page.context().close(); }
});

test("the For You menu is 460 wide, centred under its tab, with filled icons, scaled text, Apple's spoken name and a tab hint", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        await tv.eventually(async () => tv.pendingReplies === 0, "launch reads delivered");
        await tv.page.locator('[data-focus="movies"]').waitFor();
        await afterPaint(tv);
        const tab = tv.page.locator('[data-focus="for_you"]');
        assert.equal(await tab.getAttribute("aria-description"), "Rest to choose Watchlist, Favorites, or Recommendations");
        await tab.focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "watchlist");
        const panel = tv.page.locator(".skyline-selector:not(.skyline-flyout)");
        assert.equal(await panel.getAttribute("aria-label"), "For You menu");
        assert.equal(await panel.locator(".skyline-menu-header").getAttribute("aria-hidden"), "true");
        const box = await panel.evaluate(node => node.getBoundingClientRect().width);
        const tabBox = await tab.evaluate(node => { const rect = node.getBoundingClientRect(); return rect.left + rect.width / 2; });
        const left = await panel.evaluate(node => node.getBoundingClientRect().left);
        assert.equal(box, 460);
        assert.ok(Math.abs(left + 230 - Math.max(88 + 230, Math.min(1832 - 230, tabBox))) < 0.5, `panel centred under the tab (${left} vs ${tabBox})`);
        for (const key of ["watchlist", "favorites", "recommendations"]) {
            assert.equal(await panel.locator(`[data-focus="${key}"] svg`).getAttribute("fill"), "currentColor", `${key} icon is filled`);
        }
        const scale = 0.9685;
        const label = await panel.locator('[data-focus="watchlist"] .skyline-menu-label').evaluate(node => parseFloat(getComputedStyle(node).fontSize));
        const header = await panel.locator(".skyline-menu-header").evaluate(node => ({ font: getComputedStyle(node).fontFamily, size: parseFloat(getComputedStyle(node).fontSize), tracking: parseFloat(getComputedStyle(node).letterSpacing) }));
        assert.ok(Math.abs(label - 22 * scale) < 0.01, `row label ${label}`);
        assert.match(header.font, /Roboto Mono/, "TVTopMenuBar panel header uses --silo-mono instead of generic monospace");
        assert.ok(Math.abs(header.size - 14 * scale) < 0.01, `header ${header.size}`);
        assert.ok(Math.abs(header.tracking - 14 * scale * 0.26) < 0.01, `header tracking ${header.tracking}`);
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        await tv.page.locator('.skyline-selector [data-focus="section:browse"]').click();
        await tv.page.locator(".browse.library-browse").waitFor();
        await tab.focus();
        await tv.remote(40);
        assert.match(await panel.locator(".skyline-menu-header").evaluate(node => getComputedStyle(node).fontFamily), /Roboto Mono/, "panel header keeps --silo-mono over Library Browse");
    } finally { await tv.page.context().close(); }
});

test("the profile menu is 460 wide at the right safe area", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.remote(40);
        const rect = await tv.page.locator(".skyline-selector:not(.skyline-flyout)").evaluate(node => { const box = node.getBoundingClientRect(); return [box.width, box.right]; });
        assert.deepEqual(rect, [460, 1832]);
    } finally { await tv.page.context().close(); }
});

test("a held Select dims a For You row to 0.75 over 0.12 s until release", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "watchlist");
        const row = tv.page.locator('.skyline-selector [data-focus="watchlist"]');
        assert.equal(await row.evaluate(node => getComputedStyle(node).transition.includes("opacity 0.12s ease-out")), true);
        // A synthetic Enter reaches the press owner without the browser's default click.
        await tv.page.evaluate(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        assert.equal(await row.getAttribute("data-pressed"), "");
        await tv.page.evaluate(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })));
        assert.equal(await row.getAttribute("data-pressed"), null);
        await row.evaluate(node => node.setAttribute("data-pressed", ""));
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await row.evaluate(node => getComputedStyle(node).opacity), "0.75");
        await row.evaluate(node => node.removeAttribute("data-pressed"));
        const view = await tv.page.locator(".browse").getAttribute("data-view");
        // A press made while the row is disabled stays inert, even when the row enables before release.
        await row.evaluate(node => node.setAttribute("aria-disabled", "true"));
        await tv.page.keyboard.down("Enter");
        assert.equal(await row.getAttribute("data-pressed"), null, "a disabled row is not drawn pressed");
        await row.evaluate(node => node.removeAttribute("aria-disabled"));
        await tv.page.keyboard.up("Enter");
        await tv.jump(250);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), view, "the release of a press made while disabled runs nothing");
        await tv.page.keyboard.down("Enter");
        assert.equal(await row.getAttribute("data-pressed"), "");
        await row.evaluate(node => node.setAttribute("aria-disabled", "true"));
        await tv.page.keyboard.up("Enter");
        await row.evaluate(node => node.removeAttribute("aria-disabled"));
        await tv.jump(250);
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), view, "a row that disabled before release runs nothing");
        // tvOS opens the row on Select's release, never on the press or its auto-repeats.
        await tv.page.keyboard.down("Enter");
        await tv.page.keyboard.down("Enter");
        await tv.jump(250);
        assert.equal(await row.getAttribute("data-pressed"), "");
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), view, "a held row waits for release");
        await tv.page.keyboard.up("Enter");
        await tv.eventually(async () => await tv.page.locator(".browse").getAttribute("data-view") === "personal:watchlist", "release opens Watchlist");
    } finally { await tv.page.context().close(); }
});

test("For You retains cached recommendations after remount while unreachable", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
        let rejected = 0;
        await tv.page.route("**/api/v2/**", route => { rejected++; return route.abort("connectionrefused"); });
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
        await jumpUntil(tv, 1000, () => tv.page.evaluate(() => window.browseHarness.cacheOffline("for_you")), "cached transport failure");
        assert.ok(await tv.page.locator('[data-view="for_you"] .browse-card').count() > 0);
        assert.ok(rejected > 0, "fresh mount attempted reads while unreachable");
        assert.doesNotMatch(await tv.page.locator(".browse").innerText(), /Can't reach server|showing cached content/);
    } finally { await tv.page.context().close(); }
});

test("library section rows use the Swift flyout text, padding and icon footprint", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "section:Recommended");
        const geometry = await tv.page.locator('.skyline-selector [data-focus="section:Recommended"]').evaluate(node => ({ font: getComputedStyle(node).fontSize, height: node.getBoundingClientRect().height, icon: node.querySelector("svg")?.getBoundingClientRect().width }));
        assert.deepEqual(geometry, { font: "20px", height: 50, icon: 26 });
    } finally { await tv.page.context().close(); }
});

test("For You dwell is passive, Down enters and Back suppresses reopening", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.jump(250);
        assert.equal(await tv.focused(), "for_you");
        assert.deepEqual(await tv.page.locator('.skyline-selector [role="menuitem"]').allTextContents(), ["Watchlist", "Favorites", "Recommendations"]);
        assert.equal(tv.fake.requests.some(request => request.path.startsWith("/recommendations/discover")), false);
        await tv.remote(40);
        assert.equal(await tv.focused(), "watchlist");
        await tv.remote(38);
        assert.equal(await tv.focused(), "for_you", "Up from the first row returns to its anchor");
        await tv.remote(40);
        assert.equal(await tv.focused(), "watchlist");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "for_you");
        await tv.jump(500);
        assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").isVisible(), false);
        for (let i = 0; i < 4; i++) await tv.remote(40);
        assert.equal(await tv.focused(), "movie:m0001", "Down from the last action returns to content");
        assert.equal(tv.fake.requests.some(request => request.path.startsWith("/recommendations/discover")), false);
    } finally { await tv.page.context().close(); }
});

test("a late authored menu preserves content focus and cannot add a library shortcut", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const held = tv.fake.hold("/settings/values/effective?keys=nav.primary_menu", true);
    try {
        await start(tv, { items: [{ type: "builtin", destination: "home" }, { type: "library", library_id: 12, label: "Films" }, { type: "builtin", destination: "for_you" }] });
        const card = tv.page.locator(".browse > .skyline-content .browse-card").last();
        await card.focus();
        const focused = await tv.focused();
        held.release();
        await tv.page.clock.runFor(0);
        assert.equal(await tv.page.locator('.skyline-roots [data-focus="library:12"]').count(), 0);
        assert.equal(await tv.focused(), focused);
        await tv.page.locator('.skyline-roots [data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"] .home-section').waitFor();
        assert.equal(await tv.page.locator('.skyline-roots [aria-current="page"]').getAttribute("data-focus"), "movies");
        await tv.page.locator('[data-focus="movies"]').first().focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "section:Recommended");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "movies");
    } finally { held.release(); await tv.page.context().close(); }
});

test("a mixed library appears under Movies and keeps its video category when a mode is selected", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        const library = catalog.households.get("p-owner")?.libraries.find(item => item.id === "12");
        assert.ok(library);
        library.type = "mixed";
        await start(tv, { items: [{ type: "builtin", destination: "home" }, { type: "library", library_id: 12, label: "Mixed" }] }, catalog);
        assert.equal(await tv.page.locator('[data-focus="library:12"]').count(), 0);
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40); await tv.remote(40);
        assert.equal(await tv.focused(), "section:browse");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('.library-browse .catalog-grid .browse-card').first().waitFor();
        const query = tv.fake.requests.filter(request => request.path.startsWith("/catalog/query")).pop();
        assert.ok(query);
        assert.equal(query.body?.type, "movie", "Movies narrows a mixed library to movies");
    } finally { await tv.page.context().close(); }
});

test("a late authored menu waits for an entered dropdown to close", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const held = tv.fake.hold("/settings/values/effective?keys=nav.primary_menu", true);
    try {
        await start(tv, { items: [{ type: "builtin", destination: "home" }, { type: "builtin", destination: "movies" }, { type: "builtin", destination: "for_you" }] });
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        const row = await tv.page.locator('.skyline-selector [data-focus="section:Recommended"]').elementHandle();
        assert.ok(row);
        const answer = tv.page.waitForResponse(response => new URL(response.url()).searchParams.get("keys") === PRIMARY_MENU_KEY);
        held.release();
        assert.equal(await (await answer).finished(), null);
        await tv.page.clock.runFor(0);
        assert.equal(await row.evaluate(node => node.isConnected), true);
        assert.equal(await tv.focused(), "section:Recommended");
        await tv.remote(10009);
        await tv.page.waitForFunction(() => document.querySelector(".skyline-roots")?.textContent === "HomeMoviesSeriesFor YouCalendar");
        assert.equal(await tv.focused(), "movies");
    } finally { held.release(); await tv.page.context().close(); }
});

test("returning to cached Home restarts enrichment cancelled by For You", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const path = "/catalog/items/movie%3Am0001";
    const held = tv.fake.hold(path, true);
    try {
        await start(tv);
        await tv.eventually(async () => tv.fake.requests.some(request => request.path.startsWith(path)), "Home enrichment in flight");
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] .browse-card').first().waitFor();
        held.release();
        await tv.jump(0);
        const afterCancel = tv.fake.requests.filter(request => request.path.startsWith(path)).length;
        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
        await tv.jump(200);
        await tv.eventually(async () => tv.fake.requests.filter(request => request.path.startsWith(path)).length === afterCancel + 1, "unfinished Home detail restarted");
    } finally { held.release(); await tv.page.context().close(); }
});

test("a deferred menu keeps root focus when leaving a passive dropdown horizontally", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const held = tv.fake.hold("/settings/values/effective?keys=nav.primary_menu", true);
    try {
        await start(tv, { items: (["home", "movies", "series", "for_you"] as const).map(destination => ({ type: "builtin", destination })) });
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        const answer = tv.page.waitForResponse(response => new URL(response.url()).searchParams.get("keys") === PRIMARY_MENU_KEY);
        held.release();
        assert.equal(await (await answer).finished(), null);
        await tv.page.clock.runFor(0);
        await tv.remote(39);
        assert.equal(await tv.focused(), "series");
        assert.equal(await tv.page.locator(".skyline-roots").textContent(), "HomeMoviesSeriesFor YouCalendar");
    } finally { held.release(); await tv.page.context().close(); }
});

test("horizontal navigation between passive dropdowns keeps normal dwell", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        await tv.remote(39);
        await tv.jump(250);
        assert.equal(await tv.focused(), "series");
        assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").evaluate(node => (node as HTMLElement).hidden), false);
        assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").getAttribute("aria-label"), "Shows sections");
    } finally { await tv.page.context().close(); }
});

test("a long authored menu cannot add roots and Search and the avatar remain fixed", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const catalog = new RecommendationsCatalog();
        const household = catalog.households.get("p-owner");
        assert.ok(household);
        const shortcuts = Array.from({ length: 10 }, (_, index) => ({ type: "library" as const, library_id: 100 + index, label: `A long library label ${index}` }));
        for (const shortcut of shortcuts) household.libraries.push({ id: String(shortcut.library_id), name: shortcut.label, type: "movies", sort_order: 100 + shortcut.library_id });
        await start(tv, { items: [{ type: "builtin", destination: "home" }, ...shortcuts] }, catalog);
        assert.equal(await tv.page.locator('.skyline-roots [data-focus^="library:"]').count(), 0);
        // Movies and Series come from the libraries read, which can land after the first draw; four presses reach Calendar only with all five tabs.
        await tv.eventually(async () => await tv.page.locator(".skyline-roots [data-focus]").count() === 5, "the library tabs");
        await noFurtherReads(tv);
        const reads = tv.fake.requests.length;
        await tv.page.locator('[data-focus="home"]').focus();
        for (let i = 0; i < 4; i++) await tv.remote(39);
        assert.equal(await tv.focused(), "calendar");
        const geometry = await tv.page.evaluate(() => {
            const roots = document.querySelector<HTMLElement>(".skyline-roots");
            const search = document.querySelector('[data-focus="search"]')?.getBoundingClientRect();
            const avatar = document.querySelector('[data-focus="profiles"]')?.getBoundingClientRect();
            const focused = document.activeElement?.getBoundingClientRect();
            if (roots === null || search === undefined || avatar === undefined || focused === undefined) throw new Error("Missing bar");
            const bounds = roots.getBoundingClientRect();
            return { scroll: roots.scrollLeft, left: focused.left >= bounds.left - 1, right: focused.right <= bounds.right + 1, search: search.right <= bounds.left, avatar: avatar.x };
        });
        assert.equal(geometry.scroll, 0);
        assert.equal(geometry.left && geometry.right && geometry.search, true);
        assert.equal(geometry.avatar, 1774);
        assert.equal(tv.fake.requests.length, reads, "root focus never fetches");
    } finally { await tv.page.context().close(); }
});

test("fifty libraries: the Movies menu shows six rows at a time as Apple does, scrolls to the last and never fetches on focus", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const catalog = new RecommendationsCatalog();
        const household = catalog.households.get("p-owner");
        assert.ok(household);
        household.hidden = [];
        const COUNT = 50;
        for (let index = 0; index < COUNT; index++) household.libraries.push({ id: String(200 + index), name: `Library ${index} with a long title that wraps`, type: "movies", sort_order: 100 + index });
        await start(tv, null, catalog);
        const libraryPaths = tv.fake.requests.map(request => request.path).filter(path => path.includes("/libraries"));
        assert.deepEqual(libraryPaths, ["/user/libraries"], "Home reads the library list once and nothing per library");
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        const rows = '.skyline-selector:not(.skyline-flyout) [role="menuitemradio"]';
        assert.equal(await tv.page.locator(rows).count(), household.libraries.filter(library => library.type === "movies").length, "every library is a menu row");
        await noFurtherReads(tv);
        const reads = tv.fake.requests.length;
        const geometry = (): Promise<{ bottom: number; visible: number; focusInside: boolean; offCentre: number; scrollTop: number; maximum: number; headerCount: number }> => tv.page.evaluate((selector) => {
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)");
            const list = panel?.querySelector<HTMLElement>(".skyline-menu-list");
            if (panel === null || panel === undefined || list === null || list === undefined) throw new Error("Missing menu list");
            const bounds = list.getBoundingClientRect();
            const inside = (box: DOMRect): boolean => box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1;
            const focused = document.activeElement?.getBoundingClientRect();
            return {
                bottom: panel.getBoundingClientRect().bottom,
                visible: [...panel.querySelectorAll(selector)].filter(row => inside(row.getBoundingClientRect())).length,
                focusInside: focused !== undefined && inside(focused),
                offCentre: focused === undefined ? Infinity : Math.abs(focused.top + focused.height / 2 - (bounds.top + bounds.height / 2)),
                scrollTop: list.scrollTop,
                maximum: list.scrollHeight - list.clientHeight,
                headerCount: panel.querySelectorAll(".skyline-menu-header").length,
            };
        }, rows);
        const first = await geometry();
        assert.equal(first.headerCount, 0, "scrolling library picker omits uppercase panel heading (TVCascadeSelector.swift:225-236)");
        assert.ok(first.bottom <= 1080, "the menu ends inside 1080");
        assert.ok(first.visible <= 6, `Apple shows at most six library rows (cascadeMaxVisibleRows), not ${first.visible}`);
        await tv.remote(40);
        let centred = 0;
        for (let step = 0; step < COUNT; step++) {
            const now = await geometry();
            assert.ok(now.focusInside, `row ${step} is focused inside the list`);
            assert.equal(now.headerCount, 0, "no uppercase header appears while scrolling");
            // Apple scrolls the focused library to the centre (scrollFocusedLibrary); the first and last rows stop at the list's ends.
            if (now.scrollTop > 0 && now.scrollTop < now.maximum) { centred++; assert.ok(now.offCentre <= 1, `row ${step} is centred, ${now.offCentre}px off`); }
            await tv.remote(40);
        }
        assert.ok(centred > 30, `most rows are checked for centring, not ${centred}`);
        const last = await geometry();
        assert.equal(last.scrollTop, last.maximum, "the last row is at the end of the list");
        assert.equal(await tv.page.locator(".browse").evaluate(node => node.scrollWidth), 1920);
        assert.equal(tv.fake.requests.length, reads, "moving through fifty rows fetches nothing");
    } finally { await tv.page.context().close(); }
});

test("a scrolled library list fades out on the rows that were on screen", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        const household = catalog.households.get("p-owner");
        assert.ok(household);
        household.hidden = [];
        for (let index = 0; index < 20; index++) household.libraries.push({ id: String(200 + index), name: `Library ${index}`, type: "movies", sort_order: 100 + index });
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        for (let step = 0; step < 11; step++) await tv.remote(40);
        await tv.jump(300);
        const open = await tv.page.locator(".skyline-selector:not(.skyline-flyout) .skyline-menu-list").evaluate(node => node.scrollTop);
        assert.ok(open > 0, "the list scrolled");
        await tv.remote(27);
        const leaving = await tv.page.locator(".skyline-selector-leaving:not(.skyline-flyout-leaving) .skyline-menu-list").evaluate(node => node.scrollTop);
        assert.equal(leaving, open);
    } finally { await tv.page.context().close(); }
});

test("For You loading is a clear page labelled Loading recommendations, and empty is Apple's centred empty state; neither has a heading or button", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const held = tv.fake.hold("/recommendations/discover", true);
    try {
        const catalog = new RecommendationsCatalog();
        catalog.recommendationReply = { status: 200, body: { items: [] } };
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] [aria-label="Loading recommendations"]').waitFor();
        assert.equal(await tv.focused(), "loading");
        assert.equal(await tv.page.locator(".browse > .skyline-marquee").count(), 0);
        assert.equal(await tv.page.locator(".browse > .skyline-content").innerText(), "", "no visible text while loading");
        assert.equal(await tv.page.locator(".browse > .skyline-content button").count(), 0);
        await tv.remote(38);
        assert.equal(await tv.focused(), "for_you", "Up from the loading page reaches the bar");
        held.release();
        const empty = tv.page.locator('[data-view="for_you"] .for-you-empty');
        await empty.waitFor();
        assert.equal(await tv.page.locator(".browse > .skyline-marquee").count(), 0);
        assert.equal(await tv.page.locator(".browse > .skyline-content button").count(), 0);
        assert.equal(await empty.locator(".search-state-title").innerText(), "No recommendations yet");
        assert.equal(await empty.locator(".search-state-description").innerText(), "Watch or rate a few titles to build your personalised recommendations.");
        assert.equal(await empty.getAttribute("aria-label"), "No recommendations yet");
        // One browser call: the focused tab's dwell can repaint the page between a locator's resolve and its evaluate.
        const shape = await tv.page.evaluate(() => {
            const node = document.querySelector('[data-view="for_you"] .for-you-empty');
            if (node === null) throw new Error("Missing empty state");
            const icon = node.querySelector(".search-state-icon");
            const title = node.querySelector(".search-state-title");
            const body = node.querySelector(".search-state-description");
            if (icon === null || title === null || body === null) throw new Error("Missing empty state parts");
            const box = node.getBoundingClientRect();
            const iconBox = icon.getBoundingClientRect();
            return {
                centre: [box.left + box.width / 2, box.top + box.height / 2],
                icon: [iconBox.width, getComputedStyle(icon).opacity === "1" ? getComputedStyle(icon).color : getComputedStyle(icon).opacity],
                titleSize: parseFloat(getComputedStyle(title).fontSize),
                titleWeight: getComputedStyle(title).fontWeight,
                body: parseFloat(getComputedStyle(body).fontSize),
                gap: title.getBoundingClientRect().top - iconBox.bottom,
            };
        });
        assert.deepEqual(shape.centre, [960, 510], "centred in the page above tvOS's 60 pt bottom safe area");
        assert.deepEqual(shape.icon, [44, "rgba(237, 237, 237, 0.3)"]);
        assert.ok(Math.abs(shape.titleSize - 28 * 0.9685) < 0.01, `title ${shape.titleSize}`);
        assert.equal(shape.titleWeight, "600");
        assert.ok(Math.abs(shape.body - 22 * 0.9685) < 0.01, `body ${shape.body}`);
        assert.equal(shape.gap, 12);
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.remote(40); await tv.remote(40); await tv.remote(40); await tv.remote(40);
        assert.equal(await tv.focused(), "for-you-empty", "Down from the last action reaches the passive owner");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "for_you", "Back first returns to the current root");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
    } finally { held.release(); await tv.page.context().close(); }
});

test("returning to an empty or failed For You shows the loading page until the new read answers", async () => {
    for (const reply of [{ status: 200, body: { items: [] } }, problem(500, "Broken")] satisfies Reply[]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const catalog = new RecommendationsCatalog();
            catalog.recommendationReply = reply;
            await start(tv, null, catalog);
            await tv.page.locator('[data-focus="for_you"]').click();
            await tv.page.locator(reply.status === 200 ? ".for-you-empty" : '[data-view="for_you"] .details-failure').waitFor();
            await tv.page.locator('[data-focus="home"]').click();
            await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
            const held = tv.fake.hold("/recommendations/discover", true);
            try {
                await tv.page.locator('[data-focus="for_you"]').click();
                await tv.eventually(async () => tv.fake.requests.filter(request => request.path.startsWith("/recommendations/discover")).length === 2, "second read");
                assert.equal(await tv.page.locator('[data-view="for_you"] [aria-label="Loading recommendations"]').count(), 1, `status ${reply.status}: RecommendationsViewModel loads again with no sections`);
                assert.equal(await tv.page.locator(".for-you-empty, .details-failure").count(), 0);
                assert.equal(await tv.focused(), "loading");
            } finally { held.release(); }
            await tv.page.locator(reply.status === 200 ? ".for-you-empty" : '[data-view="for_you"] .details-failure').waitFor();
        } finally { await tv.page.context().close(); }
    }
});

test("For You failure has an explicit retry that waits for loaded shelves", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        catalog.recommendationReply = { status: 400, body: { type: "about:blank", title: "Bad request", status: 400, code: "invalid_argument" } };
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"] [data-focus="retry"]').waitFor();
        assert.equal(await tv.page.locator(".browse > .skyline-marquee").count(), 0);
        catalog.recommendationReply = undefined;
        await tv.page.locator('[data-focus="retry"]').click();
        await tv.page.locator('[data-view="for_you"] > .skyline-content .browse-card').first().waitFor();
        assert.equal(await tv.page.locator('[data-view="for_you"] [data-focus="retry"]').count(), 0);
    } finally { await tv.page.context().close(); }
});

// Issue #400: the bar, avatar and panels against silo-apple 7e478b2 tvOS (TVTopMenuBar.swift, TVMainTabView.swift).
const SPRING_EASING = "cubic-bezier(0.3, 0.25, 0.2, 1.02)";

interface LeavingCopy { kind: string | undefined; motion: string[]; focusable: number; inert: boolean | undefined; hidden: string | null | undefined }
/** The fading copies live for 200 ms of real time, so record each one as it is inserted rather than racing the timer. */
async function recordLeaving(tv: Tv): Promise<() => Promise<LeavingCopy[]>> {
    await tv.page.evaluate(() => {
        const holder = document.querySelector(".skyline-leaving");
        if (holder === null) throw new Error("Missing leaving holder");
        const records: LeavingCopy[] = [];
        (window as unknown as { leavingCopies: LeavingCopy[] }).leavingCopies = records;
        new MutationObserver(changes => {
            for (const change of changes) for (const node of Array.from(change.addedNodes)) {
                if (!(node instanceof HTMLElement)) continue;
                const style = getComputedStyle(node);
                records.push({ kind: node.classList[0], motion: [style.animationName, style.animationDuration, style.animationTimingFunction], focusable: node.querySelectorAll("[data-focus], [id]").length, inert: node.closest<HTMLElement>(".skyline-leaving")?.inert, hidden: node.closest(".skyline-leaving")?.getAttribute("aria-hidden") });
            }
        }).observe(holder, { childList: true });
    });
    return () => tv.page.evaluate(() => (window as unknown as { leavingCopies: LeavingCopy[] }).leavingCopies.splice(0));
}

test("on Home, Back from Search, a tab or the avatar returns to the Home tab before the exit prompt", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        for (const key of ["search", "movies", "profiles"]) {
            await tv.page.locator(`[data-focus="${key}"]`).focus();
            await tv.remote(10009);
            assert.equal(await tv.focused(), "home", `Back from ${key} focuses the Home tab`);
            assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "home");
        }
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.jump(250);
        assert.equal(await tv.page.locator('[data-focus="movies"]').getAttribute("aria-expanded"), "true");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "movies", "the first Back closes the open panel");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "home", "the next Back reaches the Home tab");
    } finally { await tv.page.context().close(); }
});

test("tabs use Apple's white label colours, cap-scaled size, 318 px capsule cap and spring", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const style = (key: string) => tv.page.locator(`[data-focus="${key}"]`).evaluate(node => {
            const computed = getComputedStyle(node);
            return { color: computed.color, size: computed.fontSize, tracking: computed.letterSpacing, maxWidth: computed.maxWidth, property: computed.transitionProperty, duration: computed.transitionDuration, easing: computed.transitionTimingFunction };
        });
        const movies = await style("movies");
        assert.deepEqual(movies, { color: "rgba(255, 255, 255, 0.62)", size: "25.181px", tracking: "normal", maxWidth: "318px", property: "background-color, border-color, color", duration: "0.32s, 0.32s, 0.32s", easing: [SPRING_EASING, SPRING_EASING, SPRING_EASING].join(", ") });
        assert.equal((await style("home")).color, "rgb(255, 255, 255)", "the selected tab is white");
        assert.equal((await style("search")).color, "rgba(255, 255, 255, 0.62)", "the resting magnifier is white at 62%");
        assert.deepEqual(await tv.page.locator(".browse-nav").evaluate(node => [getComputedStyle(node).transitionDuration, getComputedStyle(node).transitionTimingFunction]), ["0.2s", "ease-in-out"]);
        await tv.page.locator('[data-focus="movies"]').press("Enter");
        await tv.page.locator('.browse[data-view="library:12"]').waitFor();
        const home = await style("home");
        assert.deepEqual([home.duration, home.easing], ["0.18s", "ease-in-out"], "losing selection without focus eases over 0.18 s");
        await tv.page.locator('[data-focus="home"]').focus();
        assert.equal((await style("home")).duration, "0.32s, 0.32s, 0.32s", "a focus change springs again");
    } finally { await tv.page.context().close(); }
});

for (const reduced of [false, true]) test(`the avatar keeps its white 18% disc on focus and ${reduced ? "snaps under Reduce Motion" : "springs to 1.05 with a 3 px ring"}`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        if (reduced) await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        // A late answer redraws the top bar; a style read of the replaced avatar comes back empty.
        await tv.eventually(async () => tv.pendingReplies === 0, "Home's answers delivered");
        await afterPaint(tv);
        const avatar = tv.page.locator('[data-focus="profiles"]');
        const look = () => avatar.evaluate(node => {
            for (const animation of document.getAnimations()) animation.finish();
            const fallback = node.querySelector(".navigation-avatar-fallback") as HTMLElement;
            return { fill: getComputedStyle(node).backgroundColor, ink: getComputedStyle(node).color, transform: getComputedStyle(node).transform, ring: getComputedStyle(node, "::after").borderTopWidth, initial: getComputedStyle(fallback).fontSize, weight: getComputedStyle(fallback).fontWeight };
        });
        assert.deepEqual(await look(), { fill: "rgba(255, 255, 255, 0.18)", ink: "rgb(255, 255, 255)", transform: "none", ring: "0px", initial: "19.72px", weight: "600" });
        await avatar.focus();
        assert.deepEqual(await look(), { fill: "rgba(255, 255, 255, 0.18)", ink: "rgb(255, 255, 255)", transform: reduced ? "none" : "matrix(1.05, 0, 0, 1.05, 0, 0)", ring: "3px", initial: "19.72px", weight: "600" });
        await tv.jump(250);
        const header = await tv.page.locator(".skyline-profile-header .navigation-avatar").evaluate(node => ({ fill: getComputedStyle(node).backgroundColor, ink: getComputedStyle(node).color, initial: getComputedStyle(node.querySelector(".navigation-avatar-fallback") as HTMLElement).fontSize }));
        assert.deepEqual(header, { fill: "rgba(255, 255, 255, 0.16)", ink: "rgb(255, 255, 255)", initial: "14.96px" });
    } finally { await tv.page.context().close(); }
});

test("a nameless avatar draws the person glyph at Apple's 0.36 size in secondary text", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const glyph = await tv.page.evaluate(() => {
            const avatar = document.createElement("span");
            avatar.className = "navigation-avatar";
            avatar.style.setProperty("--avatar-size", "58px");
            avatar.innerHTML = '<span class="navigation-avatar-fallback"><svg class="navigation-avatar-person" viewBox="0 0 92 100"></svg></span>';
            document.querySelector(".browse-nav")?.appendChild(avatar);
            const svg = avatar.querySelector("svg") as SVGSVGElement;
            const box = svg.getBoundingClientRect();
            return { width: Math.round(box.width * 100) / 100, height: Math.round(box.height * 100) / 100, color: getComputedStyle(svg).color };
        });
        assert.deepEqual(glyph, { width: 17.22, height: 18.72, color: "rgba(237, 237, 237, 0.6)" });
    } finally { await tv.page.context().close(); }
});

for (const reduced of [false, true]) test(`top-bar panels use Apple's panel chrome and ${reduced ? "snap under Reduce Motion" : "grow from and shrink toward their anchor"}`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        if (reduced) await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        const leavingCopies = await recordLeaving(tv);
        for (const anchor of ["movies", "profiles"]) {
            await tv.page.locator(`[data-focus="${anchor}"]`).focus();
            await tv.jump(250);
            const chrome = await tv.page.evaluate(key => {
                const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)");
                const flyout = document.querySelector<HTMLElement>(".skyline-flyout");
                const tab = document.querySelector<HTMLElement>(`[data-focus="${key}"]`);
                if (panel === null || flyout === null || tab === null) throw new Error("Missing panel");
                const style = getComputedStyle(panel);
                const hairline = getComputedStyle(panel, "::before");
                const rect = tab.getBoundingClientRect();
                return {
                    background: style.backgroundImage, shadow: style.boxShadow, material: style.backdropFilter,
                    hairline: hairline.backgroundImage, hairlineWidth: hairline.paddingTop,
                    motion: [style.animationName, style.animationDuration, style.animationTimingFunction],
                    flyout: [getComputedStyle(flyout).animationName, getComputedStyle(flyout).animationDuration, getComputedStyle(flyout).animationTimingFunction],
                    origin: style.transformOrigin.split(" ").map(parseFloat), expected: [rect.left + rect.width / 2 - panel.offsetLeft, 0],
                };
            }, anchor);
            assert.equal(chrome.background, "linear-gradient(rgba(35, 37, 44, 0.92), rgba(20, 21, 25, 0.95))");
            assert.equal(chrome.shadow, "rgba(0, 0, 0, 0.35) 0px 4px 16px 0px, rgba(0, 0, 0, 0.55) 0px 24px 80px 0px");
            assert.equal(chrome.material, "blur(30px)");
            assert.equal(chrome.hairline, "linear-gradient(rgba(255, 255, 255, 0.22), rgba(255, 255, 255, 0.05))");
            assert.equal(chrome.hairlineWidth, "1px");
            assert.deepEqual(chrome.motion, reduced ? ["none", "0s", "ease"] : ["skyline-panel", "0.12s", "ease-out"]);
            if (!reduced) assert.deepEqual(chrome.flyout, ["skyline-appear", "0.16s", "ease-in-out"]);
            assert.ok(Math.abs((chrome.origin[0] ?? Number.NaN) - (chrome.expected[0] ?? 0)) < 0.01 && chrome.origin[1] === 0, `${anchor}: the panel scales from under its anchor, ${chrome.origin.join(" ")}`);
            await tv.remote(10009);
            assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").isVisible(), false, "the live panel closes at once");
            const leaving = await leavingCopies();
            if (reduced) assert.deepEqual(leaving, [], "Reduce Motion leaves no fading copy");
            else {
                assert.deepEqual(leaving, [{ kind: "skyline-selector-leaving", motion: ["skyline-panel-leave", "0.12s", "ease-out"], focusable: 0, inert: true, hidden: "true" }]);
                await tv.page.waitForFunction(() => document.querySelector(".skyline-leaving")?.childElementCount === 0);
            }
        }
    } finally { await tv.page.context().close(); }
});

test("the top bar's sign-out confirmation fades in and out over Apple's easeOut(0.2)", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, null, new RecommendationsCatalog(), true);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="signout"]').click();
        await tv.page.getByRole("alertdialog", { name: "Sign Out" }).waitFor();
        const motion = (selector: string) => tv.page.evaluate(selector => {
            const node = document.querySelector<HTMLElement>(selector);
            return node === null ? null : [getComputedStyle(node).animationName, getComputedStyle(node).animationDuration, getComputedStyle(node).animationTimingFunction];
        }, selector);
        assert.deepEqual(await motion(".skyline-selector[data-confirmation]"), ["skyline-appear", "0.2s", "ease-out"]);
        assert.deepEqual(await motion(".skyline-dropdown-scrim[data-confirmation]"), ["skyline-appear", "0.2s", "ease-out"]);
        const leavingCopies = await recordLeaving(tv);
        await tv.remote(10009);
        assert.equal(await tv.page.getByRole("alertdialog").count(), 0);
        // Both copies sit at z-index 6, so the backdrop has to come first to paint under its dialog.
        const fade = { motion: ["skyline-leave", "0.2s", "ease-out"], focusable: 0, inert: true, hidden: "true" };
        assert.deepEqual(await leavingCopies(), [{ kind: "skyline-dropdown-scrim-leaving", ...fade }, { kind: "skyline-selector-leaving", ...fade }]);
        assert.equal(await tv.page.evaluate(() => window.browseHarness.signOutCalls), 0);
    } finally { await tv.page.context().close(); }
});

/** Ink of each SF Symbol at Apple's 20 pt semibold, measured with AppKit (TVTopMenuBar.swift:1034-1037, :1183-1200; Sign Out :1214 at 5780c84). */
const APPLE_MENU_INK: Readonly<Record<string, readonly [number, number]>> = {
    "switch-profile": [26.8, 17.8], history: [20.4, 20.4], requests: [20.9, 20.9], settings: [21, 21],
    watchlist: [14, 21.8], favorites: [20, 18.5], recommendations: [18.5, 22.6], signout: [24.3, 21.1],
};

test("profile and For You menus draw Apple's filled glyphs at Apple's ink size in the same icon box", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, null, new ProfileDestinationsCatalog(), true);
        const icons = (kind: string) => tv.page.locator(`.skyline-selector[data-menu-kind="${kind}"] [data-focus]`).evaluateAll(rows => rows.map(row => {
            // The panel's 0.96 open scale would shrink the measured box.
            for (const animation of document.getAnimations()) animation.finish();
            const svg = row.querySelector("svg") as SVGSVGElement;
            const box = svg.getBoundingClientRect();
            const ink = svg.getBBox();
            const scale = box.height / 24;
            return { key: row.getAttribute("data-focus"), filled: svg.classList.contains("skyline-menu-icon-filled"), box: [box.width, box.height], ink: [Math.round(ink.width * scale * 10) / 10, Math.round(ink.height * scale * 10) / 10] };
        }));
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        await tv.page.locator('.skyline-selector[data-menu-kind="profile"] [data-focus="requests"]').waitFor();
        const profile = await icons("profile");
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.jump(250);
        const forYou = await icons("for_you");
        assert.deepEqual(forYou.map(icon => icon.key), ["watchlist", "favorites", "recommendations"]);
        assert.ok(profile.some(icon => icon.key === "requests") && profile.some(icon => icon.key === "signout"), JSON.stringify(profile.map(icon => icon.key)));
        for (const icon of [...profile, ...forYou]) {
            assert.deepEqual(icon.box, [30, 20], `${icon.key}: the icon keeps its 30 by 20 box`);
            const apple = APPLE_MENU_INK[icon.key ?? ""];
            // Change Account mixes a filled badge with an outlined ring.
            if (apple === undefined) { assert.equal(icon.filled, icon.key === "switch-server", `${icon.key}: Apple draws it outlined`); continue; }
            assert.equal(icon.filled, true, `${icon.key}: drawn as Apple's measured glyph`);
            assert.ok(Math.abs((icon.ink[0] ?? 0) - apple[0]) <= 1.5 && Math.abs((icon.ink[1] ?? 0) - apple[1]) <= 1.5, `${icon.key}: ink ${icon.ink.join("×")} against Apple's ${apple.join("×")}`);
        }
    } finally { await tv.page.context().close(); }
});

for (const anchor of ["movies", "profiles"]) test(`a ${anchor} menu the dwell opened closes when focus is handed to the page`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        // A late Home answer repaints the rows and drops focus from a card handed over below; start once the answers have landed and painted.
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Home answers delivered");
        await afterPaint(tv);
        await tv.page.locator(`[data-focus="${anchor}"]`).focus();
        await tv.jump(250);
        assert.equal(await tv.page.locator(`[data-focus="${anchor}"]`).getAttribute("aria-expanded"), "true", "the dwell opens the menu without entering it");
        // A late load hands focus to the page the way FocusHost.focusDefault does.
        await tv.page.locator('[data-section="continue_watching"] .browse-card').first().evaluate(card => (card as HTMLElement).focus());
        // enterContentFromBar: closePanelForContentHandoff (TVMainTabView.swift:955-958).
        await tv.eventually(async () => !(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").isVisible()), "the menu closes");
        assert.equal(await tv.page.locator(`[data-focus="${anchor}"]`).getAttribute("aria-expanded"), "false");
        assert.equal(await tv.page.evaluate(() => document.activeElement?.closest("[data-section]")?.getAttribute("data-section")), "continue_watching", "focus stays on the card");
        await tv.jump(500);
        assert.equal(await tv.page.locator(".skyline-selector:not(.skyline-flyout)").isVisible(), false, "the menu does not reopen");
    } finally { await tv.page.context().close(); }
});

test("a background top-bar update while content holds focus preserves aria-expanded=\"false\"", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const held = tv.fake.hold("/user/libraries", true);
    try {
        await start(tv);
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "non-held startup replies delivered");
        await afterPaint(tv);
        const focusState = await tv.page.locator(".browse > .skyline-content .browse-card").first().evaluateHandle(card => {
            (card as HTMLElement).focus();
            const state = { card, focusinCount: 0 };
            document.addEventListener("focusin", () => { state.focusinCount++; }, true);
            return state;
        });
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
        assert.equal(await tv.page.locator('.skyline-roots [data-focus="movies"]').count(), 0);
        held.release();
        await tv.page.locator('.skyline-roots [data-focus="movies"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="profiles"]').getAttribute("aria-expanded"), "false");
        assert.equal(await tv.page.locator('[data-focus="movies"]').getAttribute("aria-expanded"), "false");
        const { sameCardFocused, focusinCount } = await focusState.evaluate(state => ({
            sameCardFocused: document.activeElement === state.card,
            focusinCount: state.focusinCount,
        }));
        await focusState.dispose();
        assert.equal(sameCardFocused, true, "the same card remains focused after the top-bar rebuild");
        assert.equal(focusinCount, 0, "no focusin event can reset aria-expanded during the rebuild");
    } finally { held.release(); await tv.page.context().close(); }
});

// silo-apple b4e4855e TVCascadeSelector.swift:495-545, TVMainTabView.swift:921-936,1307-1315:
// Down past the last row of a library picker or its section flyout closes the menu and hands focus
// to page content; Up past the first flyout section returns to the top-bar tab.
test("Down past the last row of a multi-library picker or its flyout closes both panels and enters content", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new RecommendationsCatalog();
        const owner = catalog.households.get("p-owner");
        assert.ok(owner);
        owner.hidden = [];
        owner.libraries.splice(
            0,
            owner.libraries.length,
            { id: "12", name: "Movies", type: "movies", sort_order: 1 },
            { id: "20", name: "4K Movies", type: "movies", sort_order: 2 },
            { id: "13", name: "TV Shows", type: "series", sort_order: 3 },
            { id: "14", name: "Anime", type: "series", sort_order: 4 },
            { id: "30", name: "Mixed Vault", type: "mixed", sort_order: 5 },
            { id: "40", name: "Audiobooks", type: "audiobooks", sort_order: 6 },
            { id: "41", name: "Podcasts & Books", type: "audiobooks", sort_order: 7 },
        );
        tv.fake.catalog = catalog;
        const settings = new FakeSettings(tv.fake);
        settings.profile().set(PRIMARY_MENU_KEY, null);
        settings.profile().set(HIDDEN_KEY, []);
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "signed in");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => { window.browseHarness.allowAudiobooks = true; window.browseHarness.mount(true); });
        await tv.page.locator('.browse[data-view="home"] .browse-card').first().waitFor();
        await homeDetailsRead(tv);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        const showBooks = tv.page.locator('[data-focus="show-audiobooks"]');
        await showBooks.waitFor();
        if (await showBooks.getAttribute("aria-checked") !== "true") await showBooks.click();
        for (let i = 0; i < 3 && !(await tv.page.locator('[data-view="home"]').isVisible()); i++) await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await noFurtherReads(tv);
        const reads = tv.fake.requests.length;

        const selector = tv.page.locator(".skyline-selector:not(.skyline-flyout)");
        const flyout = tv.page.locator(".skyline-flyout");

        for (const [tab, expectedRows] of [
            ["series", ["library:13", "library:14", "library:30"]],
            ["movies", ["library:12", "library:20", "library:30"]],
            ["audiobooks", ["library:40", "library:41"]],
        ] as const) {
            const tabEl = tv.page.locator(`[data-focus="${tab}"]`);
            await tabEl.focus();
            await tv.jump(250);
            assert.equal(await tabEl.getAttribute("aria-expanded"), "true", `${tab}: dwell opens picker`);
            for (const row of expectedRows) {
                await tv.page.keyboard.press("ArrowDown");
                assert.equal(await tv.focused(), row, `${tab}: steps through ${row}`);
            }
            // Wait long enough for the row flyout to open, then press Down past the last library row.
            await tv.jump(150);
            assert.equal(await flyout.isVisible(), true, `${tab}: flyout opened beside last row`);
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "movie:m0001", `${tab}: Down past last library exits to Home content`);
            assert.equal(await selector.isVisible(), false, `${tab}: level-1 picker closes`);
            assert.equal(await flyout.isVisible(), false, `${tab}: level-2 flyout closes`);
            assert.equal(await tabEl.getAttribute("aria-expanded"), "false", `${tab}: tab collapses`);
            await tv.jump(200);
            assert.equal(await flyout.isVisible(), false, `${tab}: cancelled flyout timer never reopens`);

            // Enter picker -> Right into flyout -> Down past Collections closes both panels and enters content.
            await tabEl.focus();
            await tv.jump(250);
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), expectedRows[0]);
            await tv.page.keyboard.press("ArrowRight");
            assert.equal(await tv.focused(), "section:Recommended");
            assert.equal(await flyout.isVisible(), true);
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "section:browse");
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "section:Collections");
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), "section:browse", `${tab}: Up inside flyout returns to previous section`);
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), "section:Recommended", `${tab}: Up inside flyout returns to first section`);
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "section:browse");
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "section:Collections");
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "movie:m0001", `${tab}: Down past flyout Collections exits to Home content`);
            assert.equal(await selector.isVisible(), false, `${tab}: level-1 picker closes on flyout exit`);
            assert.equal(await flyout.isVisible(), false, `${tab}: level-2 flyout closes on flyout exit`);
            assert.equal(await tabEl.getAttribute("aria-expanded"), "false");

            // Enter picker -> Right into flyout -> Up from Recommended closes both panels and returns to the tab.
            await tabEl.focus();
            await tv.jump(250);
            await tv.page.keyboard.press("ArrowDown");
            await tv.page.keyboard.press("ArrowRight");
            assert.equal(await tv.focused(), "section:Recommended");
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), tab, `${tab}: Up from flyout Recommended returns to the tab`);
            assert.equal(await selector.isVisible(), false);
            assert.equal(await flyout.isVisible(), false);
        }

        // Control: TVProfileDropdown keeps focus on Sign Out when pressing Down past its last row.
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.jump(250);
        const profileRows = await selector.locator("[data-focus]").count();
        for (let step = 0; step < profileRows + 2; step++) await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "signout", "Down past Sign Out stays inside the profile menu");
        assert.equal(await selector.isVisible(), true);
        assert.equal(tv.fake.requests.length, reads, "picker navigation fetches nothing");

        // Exiting downward while on a library Browse page lands on the page's controls (Sort).
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowRight");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "section:browse");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator(".browse.library-browse [data-focus='sort']").waitFor();
        await tv.page.locator('[data-focus="series"]').focus();
        await tv.jump(250);
        for (let step = 0; step < 4; step++) await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "sort", "Down past Series libraries on Library Browse exits to Sort");
        assert.equal(await selector.isVisible(), false);
        assert.equal(await flyout.isVisible(), false);
    } finally { await tv.page.context().close(); }
});

test("Down past Collections in a single-library picker closes the menu and enters content", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        await noFurtherReads(tv);
        const reads = tv.fake.requests.length;
        const selector = tv.page.locator(".skyline-selector:not(.skyline-flyout)");
        for (const tab of ["movies", "series"] as const) {
            const tabEl = tv.page.locator(`[data-focus="${tab}"]`);
            await tabEl.focus();
            await tv.jump(250);
            for (const row of ["section:Recommended", "section:browse", "section:Collections"] as const) {
                await tv.page.keyboard.press("ArrowDown");
                assert.equal(await tv.focused(), row, `${tab}: steps through ${row}`);
            }
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "movie:m0001", `${tab}: Down past Collections exits to Home content`);
            assert.equal(await selector.isVisible(), false, `${tab}: single-library picker closes`);
            assert.equal(await tabEl.getAttribute("aria-expanded"), "false");
        }
        assert.equal(tv.fake.requests.length, reads, "single-library picker navigation fetches nothing");
    } finally { await tv.page.context().close(); }
});

test("open library pickers match Apple TV: no heading, trailing tick and chevron, flat focus, mixed icon, and aligned flyout", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const catalog = new RecommendationsCatalog();
        const owner = catalog.households.get("p-owner");
        assert.ok(owner);
        owner.hidden = [];
        owner.libraries.splice(
            0,
            owner.libraries.length,
            { id: "12", name: "Movies", type: "movies", sort_order: 1 },
            { id: "15", name: "Archive", type: "movies", sort_order: 2 },
            { id: "13", name: "TV Shows", type: "series", sort_order: 3 },
            { id: "16", name: "Anime", type: "series", sort_order: 4 },
            { id: "17", name: "Home Videos", type: "mixed", sort_order: 5 },
            { id: "18", name: "Audiobooks", type: "audiobooks", sort_order: 6 },
            { id: "19", name: "Short Stories", type: "audiobooks", sort_order: 7 },
        );
        tv.fake.catalog = catalog;
        const settings = new FakeSettings(tv.fake);
        settings.profile().set(PRIMARY_MENU_KEY, null);
        settings.profile().set(HIDDEN_KEY, []);
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "signed in");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => { window.browseHarness.allowAudiobooks = true; window.browseHarness.mount(true); });
        await tv.page.locator('.browse[data-view="home"] .browse-card').first().waitFor();
        await homeDetailsRead(tv);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        const showBooks = tv.page.locator('[data-focus="show-audiobooks"]');
        await showBooks.waitFor();
        if (await showBooks.getAttribute("aria-checked") !== "true") await showBooks.click();
        for (let i = 0; i < 3 && !(await tv.page.locator('[data-view="home"]').isVisible()); i++) await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await tv.page.locator('[data-focus="audiobooks"]').waitFor();

        const selector = tv.page.locator(".skyline-selector:not(.skyline-flyout)");
        const flyout = tv.page.locator(".skyline-flyout");

        // Multi-library Movies, Series (including Mixed), and Audiobooks pickers.
        for (const [tab, spoken, rows] of [
            ["movies", "Movies libraries", ["library:12", "library:15", "library:17"]],
            ["series", "Series libraries", ["library:13", "library:16", "library:17"]],
            ["audiobooks", "Audiobooks libraries", ["library:18", "library:19"]],
        ] as const) {
            await tv.page.locator(`[data-focus="${tab}"]`).focus();
            await tv.jump(250);
            assert.equal(await selector.locator(".skyline-menu-header").count(), 0, `${tab}: no visible uppercase heading`);
            assert.equal(await selector.getAttribute("aria-label"), spoken, `${tab}: keeps spoken label`);
            await tv.page.keyboard.press("ArrowDown");
            await tv.jump(160);
            assert.equal(await tv.focused(), rows[0]);

            // Row 0 (active, focused) vs Row 1 (inactive, unfocused) + flyout center alignment.
            const state0 = await tv.page.evaluate(([firstKey, secondKey, mixedKey]) => {
                const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
                const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
                const row0 = panel.querySelector<HTMLElement>(`[data-focus="${firstKey}"]`)!;
                const row1 = panel.querySelector<HTMLElement>(`[data-focus="${secondKey}"]`)!;
                const mixed = mixedKey ? panel.querySelector<HTMLElement>(`[data-focus="${mixedKey}"]`) : null;
                const firstSec = fl.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
                const trailing0 = row0.querySelector<SVGElement>(".skyline-menu-trailing");
                const trailing1 = row1.querySelector<SVGElement>(".skyline-menu-trailing");
                const lead0 = row0.querySelector<SVGElement>(".skyline-menu-icon");
                const leadMixed = mixed?.querySelector<SVGElement>(".skyline-menu-icon");
                const pBox = panel.getBoundingClientRect();
                const fBox = fl.getBoundingClientRect();
                const r0Box = row0.getBoundingClientRect();
                const s0Box = firstSec.getBoundingClientRect();
                const sRow0 = getComputedStyle(row0);
                const sRow1 = getComputedStyle(row1);
                const sFl = getComputedStyle(fl);
                return {
                    row0Bg: sRow0.backgroundColor,
                    row0Color: sRow0.color,
                    row0Shadow: sRow0.boxShadow,
                    row1Bg: sRow1.backgroundColor,
                    trailing0Icon: trailing0?.getAttribute("data-icon"),
                    trailing0Forward: trailing0?.classList.contains("icon-forward"),
                    trailing0Opacity: trailing0 ? getComputedStyle(trailing0).opacity : null,
                    trailing1Icon: trailing1?.getAttribute("data-icon"),
                    trailing1Forward: trailing1?.classList.contains("icon-forward"),
                    trailing1Opacity: trailing1 ? getComputedStyle(trailing1).opacity : null,
                    lead0Path: lead0?.querySelector("path")?.getAttribute("d"),
                    leadMixedPath: leadMixed?.querySelector("path")?.getAttribute("d") ?? null,
                    flPadding: sFl.padding,
                    flWidth: Math.round(fBox.width),
                    flGap: Math.round(fBox.left - pBox.right),
                    flRight: Math.round(fBox.right),
                    flTop: fBox.top,
                    panelTop: pBox.top,
                    centerDelta0: Math.abs((r0Box.top + r0Box.height / 2) - (s0Box.top + s0Box.height / 2)),
                };
            }, [rows[0], rows[1], rows[2] ?? ""]);

            assert.equal(state0.row0Bg, "rgb(255, 255, 255)", `${tab}: focused library pill is white`);
            assert.equal(state0.row0Color, "rgb(0, 0, 0)", `${tab}: focused library text is black`);
            assert.equal(state0.row0Shadow, "none", `${tab}: focused library pill has no outer focus glow`);
            assert.equal(state0.row1Bg, "rgba(0, 0, 0, 0)", `${tab}: unfocused inactive library is transparent`);
            assert.equal(state0.trailing0Icon, "checkmark", `${tab}: active library shows trailing checkmark`);
            assert.equal(state0.trailing0Forward, false, `${tab}: checkmark does not mirror in RTL`);
            assert.equal(state0.trailing0Opacity, "1", `${tab}: focused trailing checkmark has full opacity`);
            assert.equal(state0.trailing1Icon, "chevron", `${tab}: inactive library shows trailing chevron`);
            assert.equal(state0.trailing1Forward, true, `${tab}: chevron carries icon-forward for RTL mirroring`);
            assert.equal(state0.trailing1Opacity, "0.5", `${tab}: unfocused trailing chevron is 0.5 opacity`);
            if (rows[2] !== undefined) {
                assert.equal(
                    state0.leadMixedPath,
                    "M2 8 12 3 22 8 12 13ZM2 13 12 18 22 13M2 18 12 23 22 18",
                    `${tab}: mixed library uses the stacked-layers glyph`,
                );
            }
            assert.equal(state0.flPadding, "10px", `${tab}: flyout padding matches Apple flyoutPadding (10px)`);
            assert.equal(state0.flWidth, 300, `${tab}: flyout width is 300px`);
            assert.equal(state0.flGap, 18, `${tab}: flyout gap is 18px`);
            assert.ok(state0.flRight <= 1832, `${tab}: cascade stays inside right safe area (${state0.flRight})`);
            assert.ok(state0.flTop >= state0.panelTop - 0.5, `${tab}: flyout top never rises above level-1 panel`);
            assert.ok(state0.centerDelta0 <= 1.5, `${tab}: Recommended center aligns with row 0 (${state0.centerDelta0}px)`);

            // Move Down to Row 1 (inactive, focused): active Row 0 must have NO grey shading and 0.5 opacity checkmark; flyout tracks Row 1 center.
            await tv.page.keyboard.press("ArrowDown");
            await tv.jump(160);
            assert.equal(await tv.focused(), rows[1]);
            const state1 = await tv.page.evaluate(([firstKey, secondKey]) => {
                const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
                const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
                const row0 = panel.querySelector<HTMLElement>(`[data-focus="${firstKey}"]`)!;
                const row1 = panel.querySelector<HTMLElement>(`[data-focus="${secondKey}"]`)!;
                const firstSec = fl.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
                const trailing0 = row0.querySelector<SVGElement>(".skyline-menu-trailing")!;
                const trailing1 = row1.querySelector<SVGElement>(".skyline-menu-trailing")!;
                const r1Box = row1.getBoundingClientRect();
                const s0Box = firstSec.getBoundingClientRect();
                return {
                    row0Bg: getComputedStyle(row0).backgroundColor,
                    trailing0Opacity: getComputedStyle(trailing0).opacity,
                    row1Shadow: getComputedStyle(row1).boxShadow,
                    trailing1Opacity: getComputedStyle(trailing1).opacity,
                    centerDelta1: Math.abs((r1Box.top + r1Box.height / 2) - (s0Box.top + s0Box.height / 2)),
                    flTop: fl.getBoundingClientRect().top,
                    row1Top: r1Box.top,
                };
            }, [rows[0], rows[1]]);
            assert.equal(state1.row0Bg, "rgba(0, 0, 0, 0)", `${tab}: unfocused active library has no grey shading`);
            assert.equal(state1.trailing0Opacity, "0.5", `${tab}: unfocused active checkmark drops to 0.5 opacity`);
            assert.equal(state1.row1Shadow, "none", `${tab}: focused inactive row has no focus glow`);
            assert.equal(state1.trailing1Opacity, "1", `${tab}: focused inactive chevron rises to full opacity`);
            assert.ok(state1.centerDelta1 <= 1.5, `${tab}: Recommended center aligns with row 1 (${state1.centerDelta1}px)`);
            assert.ok(state1.flTop < state1.row1Top, `${tab}: flyout top sits above row 1 top so padding does not offset Recommended`);

            // Enter flyout and check flat focus style (no box-shadow) and no trailing icons on section rows.
            await tv.page.keyboard.press("ArrowRight");
            assert.equal(await tv.focused(), "section:Recommended");
            const secState = await tv.page.evaluate(() => {
                const sec = document.querySelector<HTMLElement>('.skyline-flyout [data-focus="section:Recommended"]')!;
                return {
                    shadow: getComputedStyle(sec).boxShadow,
                    bg: getComputedStyle(sec).backgroundColor,
                    trailing: sec.querySelectorAll(".skyline-menu-trailing").length,
                };
            });
            assert.equal(secState.bg, "rgb(255, 255, 255)");
            assert.equal(secState.shadow, "none", `${tab}: focused flyout section has no focus glow`);
            assert.equal(secState.trailing, 0, `${tab}: flyout sections have no trailing icon`);
            await tv.remote(10009);
        }

        // Committing the second Movies library moves the trailing checkmark on reopen.
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "library:15");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="library:15"]').waitFor();
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "library:15", "reopening focuses newly active library");
        const afterCommit = await tv.page.evaluate(() => ({
            lib12: document.querySelector('.skyline-selector [data-focus="library:12"] .skyline-menu-trailing')?.getAttribute("data-icon"),
            lib15: document.querySelector('.skyline-selector [data-focus="library:15"] .skyline-menu-trailing')?.getAttribute("data-icon"),
        }));
        assert.deepEqual(afterCommit, { lib12: "chevron", lib15: "checkmark" });
        await tv.remote(10009);

        // Single-library picker: no heading, no trailing icons, flat focus style.
        owner.libraries.splice(0, owner.libraries.length, { id: "12", name: "Movies", type: "movies", sort_order: 1 });
        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"]').waitFor();
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.remote(40);
        assert.equal(await selector.locator(".skyline-menu-header").count(), 1, "For You keeps its header untouched");
        await tv.remote(10009);
    } finally { await tv.page.context().close(); }
});

test("single-library picker, scrolling long lists, and scaled picker text match Apple TV geometry", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const catalog = new RecommendationsCatalog();
        const owner = catalog.households.get("p-owner");
        assert.ok(owner);
        owner.hidden = [];
        owner.libraries.splice(
            0,
            owner.libraries.length,
            { id: "13", name: "TV Shows", type: "series", sort_order: 0 },
            ...Array.from({ length: 15 }, (_, index) => ({
                id: String(200 + index),
                name: index === 9 ? "An extraordinarily long movie library title that must ellipsize cleanly before the chevron" : `Movie Library ${index + 1}`,
                type: "movies" as const,
                sort_order: index + 1,
            })),
        );
        await start(tv, null, catalog);
        const selector = tv.page.locator(".skyline-selector:not(.skyline-flyout)");

        // Single-library Series picker: no uppercase header, flat white focus with no glow, no trailing glyph.
        await tv.page.locator('[data-focus="series"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "section:Recommended");
        const single = await tv.page.evaluate(() => {
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            const row = panel.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
            return {
                headers: panel.querySelectorAll(".skyline-menu-header").length,
                label: panel.getAttribute("aria-label"),
                shadow: getComputedStyle(row).boxShadow,
                trailing: row.querySelectorAll(".skyline-menu-trailing").length,
            };
        });
        assert.deepEqual(single, { headers: 0, label: "TV Shows sections", shadow: "none", trailing: 0 });
        await tv.remote(10009);

        // Long scrolling Movies list (15 libraries): scroll to row 9 and verify flyout center aligns with scrolled row 9.
        await tv.page.locator('[data-focus="movies"]').focus();
        await tv.remote(40);
        for (let step = 0; step < 9; step++) await tv.remote(40);
        assert.equal(await tv.focused(), "library:209");
        await tv.jump(160);
        const scrolled = await tv.page.evaluate(() => {
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            const list = panel.querySelector<HTMLElement>(".skyline-menu-list")!;
            const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
            const row = panel.querySelector<HTMLElement>('[data-focus="library:209"]')!;
            const firstSec = fl.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
            const lbl = row.querySelector<HTMLElement>(".skyline-menu-label")!;
            const tr = row.querySelector<SVGElement>(".skyline-menu-trailing")!;
            const rBox = row.getBoundingClientRect();
            const sBox = firstSec.getBoundingClientRect();
            const pBox = panel.getBoundingClientRect();
            const fBox = fl.getBoundingClientRect();
            return {
                headers: panel.querySelectorAll(".skyline-menu-header").length,
                scrollTop: list.scrollTop,
                centerDelta: Math.abs((rBox.top + rBox.height / 2) - (sBox.top + sBox.height / 2)),
                flTop: fBox.top,
                panelTop: pBox.top,
                labelClearsTrailing: lbl.getBoundingClientRect().right <= tr.getBoundingClientRect().left + 0.5,
                truncated: lbl.scrollWidth > lbl.clientWidth,
            };
        });
        assert.equal(scrolled.headers, 0);
        assert.ok(scrolled.scrollTop > 0, "15-library list scrolled");
        assert.ok(scrolled.flTop >= scrolled.panelTop - 0.5);
        assert.ok(scrolled.centerDelta <= 1.5, `scrolled flyout center delta ${scrolled.centerDelta}px`);
        assert.equal(scrolled.labelClearsTrailing, true, "long title clears trailing chevron");
        assert.equal(scrolled.truncated, true, "long title truncates with ellipsis");

        // Text scaling (1.5x): rows expand without clipping, labels keep clearing trailing icons, and flyout stays center-aligned inside 1080p.
        await tv.page.addStyleTag({
            content: `
                .skyline-selector[data-menu-kind="library"] .browse-button[role="menuitemradio"] { font-size: 33px !important; }
                .skyline-selector[data-menu-kind="library"] .browse-button[role="menuitem"],
                .skyline-flyout .browse-button.skyline-menu-item { font-size: 30px !important; }
            `,
        });
        await tv.remote(38);
        await tv.remote(40);
        await tv.jump(160);
        const scaled = await tv.page.evaluate(() => {
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
            const row = panel.querySelector<HTMLElement>('[data-focus="library:209"]')!;
            const firstSec = fl.querySelector<HTMLElement>('[data-focus="section:Recommended"]')!;
            const lbl = row.querySelector<HTMLElement>(".skyline-menu-label")!;
            const lead = row.querySelector<SVGElement>(".skyline-menu-icon")!;
            const tr = row.querySelector<SVGElement>(".skyline-menu-trailing")!;
            const rBox = row.getBoundingClientRect();
            const sBox = firstSec.getBoundingClientRect();
            const fBox = fl.getBoundingClientRect();
            return {
                rowUnclipped: row.scrollHeight <= row.clientHeight + 1,
                secUnclipped: firstSec.scrollHeight <= firstSec.clientHeight + 1,
                rowHeight: rBox.height,
                secHeight: sBox.height,
                clearsLead: lead.getBoundingClientRect().right <= lbl.getBoundingClientRect().left + 0.5,
                clearsTrail: lbl.getBoundingClientRect().right <= tr.getBoundingClientRect().left + 0.5,
                centerDelta: Math.abs((rBox.top + rBox.height / 2) - (sBox.top + sBox.height / 2)),
                withinViewport: fBox.bottom <= 1080,
            };
        });
        assert.equal(scaled.rowUnclipped, true, "scaled library row does not clip text");
        assert.equal(scaled.secUnclipped, true, "scaled flyout row does not clip text");
        assert.ok(scaled.rowHeight > 65, `scaled library row grew (${scaled.rowHeight}px)`);
        assert.ok(scaled.secHeight > 56, `scaled flyout row grew (${scaled.secHeight}px)`);
        assert.equal(scaled.clearsLead, true, "scaled label clears leading icon");
        assert.equal(scaled.clearsTrail, true, "scaled label clears trailing icon");
        assert.ok(scaled.centerDelta <= 1.5, `scaled flyout center delta ${scaled.centerDelta}px`);
        assert.equal(scaled.withinViewport, true, "scaled flyout stays inside 1080p");
    } finally { await tv.page.context().close(); }
});

test("multi-library picker clamps to leave room for its flyout near the trailing edge in LTR and RTL", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => { window.browseHarness.allowAudiobooks = true; });
        const catalog = new RecommendationsCatalog();
        const owner = catalog.households.get("p-owner");
        assert.ok(owner);
        owner.hidden = [];
        owner.libraries.push(
            { id: "300", name: "Music", type: "music", sort_order: 20 },
            { id: "301", name: "Fiction Audiobooks", type: "audiobooks", sort_order: 21 },
            { id: "302", name: "History Audiobooks", type: "audiobooks", sort_order: 22 },
        );
        await start(tv, null, catalog);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        const showBooks = tv.page.locator('[data-focus="show-audiobooks"]');
        await showBooks.waitFor();
        if (await showBooks.getAttribute("aria-checked") !== "true") await showBooks.click();
        for (let i = 0; i < 3 && !(await tv.page.locator('[data-view="home"]').isVisible()); i++) await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await tv.page.locator('[data-focus="audiobooks"]').waitFor();
        // Long preceding tab labels push the multi-library Audiobooks tab past the 778px clamp threshold near the trailing edge.
        await tv.page.evaluate(() => {
            for (const key of ["home", "movies", "series", "music"]) {
                const tab = document.querySelector<HTMLElement>(`.skyline-roots [data-focus="${key}"]`);
                if (tab !== null) tab.textContent = "Extended Localized Tab Label";
            }
        });

        // LTR: trailing-edge Audiobooks tab clamps level 1 to 1054px so 460 + 18 + 300 fits inside 1832px.
        await tv.page.locator('[data-focus="audiobooks"]').focus();
        await tv.jump(260);
        await tv.remote(40);
        await tv.jump(160);
        const ltr = await tv.page.evaluate(() => {
            const tab = document.querySelector<HTMLElement>('[data-focus="audiobooks"]')!.getBoundingClientRect();
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
            const pBox = panel.getBoundingClientRect();
            const fBox = fl.getBoundingClientRect();
            return {
                tabMidX: Math.round(tab.left + tab.width / 2),
                styleLeft: panel.style.left,
                panelWidth: Math.round(pBox.width),
                panelRight: Math.round(pBox.right),
                flyoutLeft: Math.round(fBox.left),
                flyoutRight: Math.round(fBox.right),
            };
        });
        assert.ok(ltr.tabMidX > 1284, `LTR tab sits past clamp threshold (${ltr.tabMidX})`);
        assert.equal(ltr.styleLeft, "1054px", "LTR multi-library panel clamps to 1920 - 88 - 778");
        assert.equal(ltr.panelWidth, 460, "border-box panel width stays 460px");
        assert.equal(ltr.flyoutLeft - ltr.panelRight, 18, "LTR flyout keeps an 18px gap with no overlap");
        assert.equal(ltr.flyoutRight, 1832, "LTR flyout ends cleanly at the right safe area");
        await tv.remote(10009);

        // RTL: trailing-edge Audiobooks tab clamps level 1 to 406px so the left-side flyout fits inside 88px.
        await tv.page.evaluate(() => { document.documentElement.dir = "rtl"; });
        await tv.page.locator('[data-focus="home"]').focus();
        await tv.page.locator('[data-focus="audiobooks"]').focus();
        await tv.jump(260);
        await tv.remote(40);
        await tv.jump(160);
        const rtl = await tv.page.evaluate(() => {
            const tab = document.querySelector<HTMLElement>('[data-focus="audiobooks"]')!.getBoundingClientRect();
            const panel = document.querySelector<HTMLElement>(".skyline-selector:not(.skyline-flyout)")!;
            const fl = document.querySelector<HTMLElement>(".skyline-flyout")!;
            const pBox = panel.getBoundingClientRect();
            const fBox = fl.getBoundingClientRect();
            return {
                tabMidX: Math.round(tab.left + tab.width / 2),
                styleLeft: panel.style.left,
                panelLeft: Math.round(pBox.left),
                flyoutLeft: Math.round(fBox.left),
                flyoutRight: Math.round(fBox.right),
            };
        });
        assert.ok(rtl.tabMidX < 636, `RTL tab sits past clamp threshold (${rtl.tabMidX})`);
        assert.equal(rtl.styleLeft, "406px", "RTL multi-library panel clamps to 88 + 300 + 18");
        assert.equal(rtl.panelLeft - rtl.flyoutRight, 18, "RTL flyout keeps an 18px gap with no overlap");
        assert.equal(rtl.flyoutLeft, 88, "RTL flyout starts cleanly at the left safe area");
    } finally { await tv.page.context().close(); }
});
