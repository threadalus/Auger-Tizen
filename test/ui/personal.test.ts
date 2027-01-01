import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { mkdir } from "node:fs/promises";
import { assertNoMatchesLayout } from "./support/library.ts";
import { PersonalCatalog } from "../native/support/personalCatalog.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { afterPaint, jumpUntil, suiteBrowser, openTv, trackReplyBodies, type Tv } from "./support/tv.ts";
import { availablePersonalFilters, personalQuery, readPersonalPage, resolvePersonalFilter } from "../../src/ui/personalLists.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { CARD_PRESENTATION_KEY } from "../../src/contracts/v2/settings.ts";

function listReads(tv: Tv) {
    return tv.fake.requests.map(request => {
        const url = new URL(request.path, "https://fixture.invalid");
        const source = url.pathname.slice(1);
        if (request.method !== "GET" || !["watchlist", "favorites"].includes(source)) return request;
        return { ...request, body: { source, cursor: url.searchParams.get("cursor") ?? undefined } };
    }).filter(request => request.path.startsWith("/catalog/query") || /^\/(watchlist|favorites)\?/.test(request.path));
}
function holdList(tv: Tv, source = "watchlist") { return tv.fake.hold(source === "history" ? "/catalog/query" : `/${source}`, true); }
const browser = suiteBrowser();
test("native comparison: saved-list requests use Apple's endpoint and preserve tied order", () => {
    const catalog = new PersonalCatalog();
    const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "watchlist", type: "video", limit: 24 });
    const items = (reply?.body as { items: Record<string, unknown>[] }).items;
    const reordered = [items[3], items[2], items[5], items[4]];
    for (const source of ["watchlist", "favorites"] as const) {
        const request = readPersonalPage(source, "movie", "opaque");
        assert.equal(request.method, "GET");
        const url = new URL(request.path, "https://fixture.invalid");
        assert.equal(url.pathname, `/${source}`);
        assert.equal(url.searchParams.get("cursor"), "opaque");
        assert.equal(url.searchParams.has("sort"), false);
        const result = request.decode({ items: reordered, page: { has_more: false } });
        assert.deepEqual(result.items.map(item => item.id), ["movie:m0004", "movie:m0003", "movie:m0006", "movie:m0005"]);
        assert.ok(result.items.every(item => item.showStatus === undefined));
        const supplied = request.decode({ items: [{ ...items[0], show_status: "Ended" }], page: { has_more: false } });
        assert.equal(supplied.items[0]?.showStatus, "Ended");
    }
});
for (const source of ["watchlist", "favorites"]) test(`native comparison: ${source} retains the opening root and uses two Back presses`, async () => {
    const { tv } = await setup();
    try {
        for (const root of ["home", "calendar"]) {
            await tv.page.locator(`[data-focus="${root}"]`).click();
            await tv.page.locator(`[data-view="${root}"]`).waitFor();
            await openList(tv, source);
            assert.equal(await tv.page.locator(`[data-focus="${root}"]`).getAttribute("aria-current"), "page");
            const geometry = await tv.page.locator(".personal-page").evaluate(node => {
                const title = node.querySelector("h1");
                const cards = node.querySelectorAll(".browse-card");
                return { titleHeight: title?.getBoundingClientRect().height, pitch: (cards[8]?.getBoundingClientRect().top ?? 0) - (cards[0]?.getBoundingClientRect().top ?? 0) };
            });
            assert.equal(geometry.titleHeight, 77);
            assert.equal(geometry.pitch, 403);
            await tv.remote(10009);
            assert.equal(await tv.focused(), root);
            assert.equal(await tv.page.locator(`[data-view="personal:${source}"]`).count(), 1);
            await tv.remote(10009);
            await tv.page.locator(`[data-view="${root}"]`).waitFor();
            assert.equal(await tv.page.locator('.skyline-selector:not([hidden])').count(), 0);
        }
    } finally { await tv.page.context().close(); }
});
test("native comparison: History uses the safe-area grid and preserves tied server order", async () => {
    const { tv, catalog } = await setup();
    try {
        const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60 });
        const body = reply?.body as Record<string, unknown>;
        const items = body.items as Record<string, unknown>[];
        const reordered = [items[3], items[2], items[5], items[4], ...items.slice(6)];
        catalog.pageReplies.push({ status: 200, body: { ...body, items: reordered } });
        await openList(tv, "history");
        const frame = await tv.page.locator(".personal-page").evaluate(node => {
            const cards = node.querySelectorAll(".browse-card");
            return { countX: node.querySelector(".personal-count")?.getBoundingClientRect().x, pitch: (cards[1]?.getBoundingClientRect().x ?? 0) - (cards[0]?.getBoundingClientRect().x ?? 0), ids: [...cards].slice(0, 4).map(n => n.getAttribute("data-focus")) };
        });
        assert.equal(frame.countX, 128);
        assert.equal(frame.pitch, 284);
        assert.deepEqual(frame.ids, ["movie:m0004", "movie:m0003", "movie:m0006", "movie:m0005"]);
    } finally { await tv.page.context().close(); }
});
// History's CatalogGrid captions with CardYears (Screens/Personal/HistoryView.swift:49, Screens/Browse/CatalogGrid.swift:263-264);
// tvOS Favorites' MediaCard gets only the year (Screens/Personal/FavoritesView.swift:452-460).
test("History captions a series with the years it ran and Favorites keeps its year", async () => {
    const { tv, catalog } = await setup();
    try {
        const s1 = catalog.titles.get("series:s1");
        const s2 = catalog.titles.get("series:s2");
        assert.ok(s1 !== undefined && s2 !== undefined);
        catalog.add({ ...s1, showStatus: "returning" });
        catalog.add({ ...s2, showStatus: "ended", lastAirDate: "2024-03-17" });
        const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60 });
        const body = reply?.body as Record<string, unknown>;
        const series = ["series:s1", "series:s2"].map(id => catalog.route("GET", `/catalog/items/${encodeURIComponent(id)}`, "p-owner")?.body);
        catalog.pageReplies.push({ status: 200, body: { ...body, items: [...series, ...(body.items as unknown[]).slice(0, 4)] } });
        const line = (id: string) => tv.page.locator(`[data-view^="personal:"] [data-focus="${id}"] .browse-card-subtitle`).textContent();
        await openList(tv, "history");
        assert.equal(await line("series:s1"), "2020 – Present");
        assert.equal(await line("series:s2"), "2021 – 2024");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await openList(tv, "favorites");
        await tv.page.locator('[data-focus="filter:series"]').click();
        await tv.page.locator('[data-view="personal:favorites"] [data-focus="series:s2"]').waitFor();
        assert.equal(await line("series:s1"), "2020");
        assert.equal(await line("series:s2"), "2021");
    } finally { await tv.page.context().close(); }
});
for (const source of ["history", "watchlist", "favorites"] as const) test(`${source} card captions start at the poster's leading edge`, async () => {
    const { tv, catalog } = await setup();
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const id = source === "history" ? "series:s2" : "movie:m0001";
        const title = catalog.titles.get(id);
        assert.ok(title !== undefined);
        catalog.add({ ...title, title: "Test", year: 2021, showStatus: "returning" });
        const item = catalog.route("GET", `/catalog/items/${encodeURIComponent(id)}`, "p-owner")?.body;
        catalog.pageReplies.push({ status: 200, body: { window_cursor: "caption-window", items: [item], total: 1, total_exact: true, page: { has_more: false } } });
        await openList(tv, source);
        await tv.page.evaluate(() => document.fonts.ready);
        const card = tv.page.locator(`[data-view="personal:${source}"] .browse-card`);
        assert.equal(await card.count(), 1);
        assert.equal(await card.locator(".browse-card-subtitle").textContent(), source === "history" ? "2021 – Present" : "2021");
        if (source === "history") assert.equal(await tv.page.locator(".personal-count").textContent(), "1 item");
        for (const focused of [false, true]) {
            const frame = await card.evaluate((node, focus) => {
                if (focus) node.focus();
                else node.blur();
                const art = node.querySelector(".browse-art")?.getBoundingClientRect();
                const captions = [...node.querySelectorAll(".browse-card-title, .browse-card-subtitle")].map(line => {
                    const range = document.createRange();
                    range.selectNodeContents(line);
                    return range.getBoundingClientRect().x;
                });
                return { focused: node === document.activeElement, artX: art?.x, artWidth: art?.width, artHeight: art?.height, captions };
            }, focused);
            assert.equal(frame.focused, focused);
            assert.equal(frame.artWidth, source === "history" ? 260 : 176);
            assert.equal(frame.artHeight, source === "history" ? 390 : 264);
            assert.deepEqual(frame.captions, [frame.artX, frame.artX], `${source} title and subtitle align with the poster (${focused ? "focused" : "unfocused"})`);
        }
    } finally { await tv.page.context().close(); }
});
test("native comparison: History title matches the captured system title", async () => {
    const { tv } = await setup();
    try {
        await openList(tv, "history");
        assert.equal((await tv.page.locator(".personal-history > .browse-title").boundingBox())?.y, 65.5);
    } finally { await tv.page.context().close(); }
});
test("native comparison: History scrolls first, middle and last rows to the native focus anchor", async () => {
    const { tv, catalog } = await setup(false, "compact");
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60 });
        const body = reply?.body as { items: Record<string, unknown>[] };
        // Four compact rows end before the fourth poster can reach y554. Six rows leave that scroll room.
        catalog.pageReplies.push({ status: 200, body: { ...body, items: body.items.slice(0, 36), page: { has_more: false } } });
        await openList(tv, "history");
        // The signed compact poster is 224 wide. Its caption is the 22px history gap, 29px title, 4px title margin and 24px subtitle.
        const signedCaption = 22 + 29 + 4 + 24;
        await tv.eventually(async () => Math.abs(await tv.page.locator(".personal-history .browse-art").first().evaluate(node => node.getBoundingClientRect().width) - 224) < 1, "signed 224-wide poster");
        const row = await tv.page.locator(".personal-history").evaluate(node => {
            const cards = [...node.querySelectorAll(".browse-card")];
            const art = cards[0]?.querySelector(".browse-art")?.getBoundingClientRect();
            const first = cards[0]?.getBoundingClientRect().top ?? 0;
            const next = cards[6]?.getBoundingClientRect().top ?? 0;
            return { artWidth: art?.width ?? 0, artHeight: art?.height ?? 0, first, pitch: next - first };
        });
        assert.ok(Math.abs(row.artWidth - 224) < 1, "signed poster is 224 wide");
        assert.ok(Math.abs(row.pitch - (row.artHeight + signedCaption + 60)) < 1, "row height is the 224-wide poster plus its caption, not the taller 529px fake row");
        const geometry = () => tv.page.locator(".personal-history").evaluate(node => {
            const card = node.querySelector(".browse-card:focus");
            const art = card?.querySelector(".browse-art");
            return { card: card?.getBoundingClientRect().top, art: art?.getBoundingClientRect().top, scroll: node.querySelector(".skyline-content")?.scrollTop };
        });
        const applePosterTop = 554;
        assert.deepEqual(await geometry(), { card: 236, art: 236, scroll: 0 });
        for (const index of [1, 2, 3]) {
            await tv.remote(40);
            const got = await geometry();
            const scroll = row.first + index * row.pitch - applePosterTop;
            assert.ok(Math.abs((got.art ?? 0) - applePosterTop) < 1, `row ${index + 1} poster top is Apple's y554, replacing the old y564 anchor`);
            assert.ok(Math.abs((got.card ?? 0) - applePosterTop) < 1, `row ${index + 1} card top matches its poster`);
            assert.ok(Math.abs((got.scroll ?? 0) - scroll) < 1, `row ${index + 1} scroll uses the 224-wide row, replacing the old taller-row scroll`);
        }
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        const lift = row.artHeight * 0.025;
        const contentTop = await tv.page.locator(".personal-history .skyline-content").evaluate(node => node.getBoundingClientRect().top);
        // The focus lift changes the painted frame, never the scroll anchor.
        await tv.eventually(async () => Math.abs(((await geometry()).art ?? 0) - (applePosterTop - lift)) < .2, "focused poster lift of the 224-wide poster; the old 554.25 was the 390px poster parked at y564");
        await tv.remote(38);
        await tv.eventually(async () => Math.abs(((await geometry()).art ?? 0) - (contentTop + 12 - lift)) < 1, "previous row top edge; the old 148.25 was the 390px lift");
        await tv.remote(38);
        await tv.eventually(async () => Math.abs(((await geometry()).art ?? 0) - (contentTop + 12 - lift)) < 1, "second row top edge; the old 148.25 was the 390px lift");
        await tv.remote(38);
        await tv.eventually(async () => (await geometry()).scroll === 0, "first row returns to the top");
    } finally { await tv.page.context().close(); }
});
for (const source of ["watchlist", "favorites"]) for (const gap of [500, 4000]) test(`Down from the retained For You tab opens the menu on Watchlist over ${source} after ${gap}ms`, async () => {
    const { tv } = await setup();
    try {
        await tv.page.locator('[data-focus="for_you"]').click();
        await tv.page.locator('[data-view="for_you"]').waitFor();
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.remote(40);
        await tv.page.locator(`[data-focus="${source}"]`).click();
        const card = tv.page.locator(`[data-view="personal:${source}"] .browse-card`).first();
        await card.waitFor();
        await tv.remote(10009);
        assert.equal(await tv.focused(), "for_you");
        assert.equal(await tv.page.locator(`[data-view="personal:${source}"]`).count(), 1);
        await tv.jump(gap);
        await tv.remote(40);
        assert.equal(await tv.page.locator('.skyline-selector:not([hidden])[data-menu-kind="for_you"]').count(), 1, "Down opens the For You menu over the visible list");
        assert.equal(await tv.focused(), "watchlist", "Apple always enters the menu on Watchlist, including over Favorites");
        assert.equal(await tv.page.locator(`[data-view="personal:${source}"]`).count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "for_you");
        await tv.remote(10009);
        await tv.page.locator('[data-view="for_you"]').waitFor();
        assert.equal(await tv.page.locator(".skyline-selector:not([hidden])").count(), 0);
    } finally { await tv.page.context().close(); }
});
test("pinned History scope distinguishes aggregated media from episode queries", () => {
    const catalog = new PersonalCatalog();
    const query = (type?: string): Record<string, unknown>[] => {
        const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60, ...(type === undefined ? {} : { type }) });
        return (reply?.body as { items: Record<string, unknown>[] }).items;
    };
    assert.ok(query().every(item => item.type !== "episode"));
    assert.ok(query("episode").some(item => item.type === "episode"));
});
test("History matches Apple's unfiltered 60-item query and continuation", () => {
    assert.deepEqual(personalQuery("history", "movie"), { source: "history", limit: 60 });
    assert.deepEqual(personalQuery("history", "movie", "opaque"), { source: "history", limit: 60, cursor: "opaque" });
    assert.deepEqual(availablePersonalFilters("favorites", false), ["movie", "series"]);
    assert.deepEqual(availablePersonalFilters("favorites", true), ["movie", "series", "audiobook"]);
    assert.equal(resolvePersonalFilter("audiobook", false), "movie");
    assert.equal(resolvePersonalFilter("audiobook", true), "audiobook");
    const catalog = new PersonalCatalog();
    const episodeBody = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", type: "episode", limit: 60 })?.body as { items: Record<string, unknown>[] };
    const decoded = readPersonalPage("favorites", "series", undefined).decode({ items: episodeBody.items.slice(0, 1), page: { has_more: false } });
    assert.equal(decoded.items.length, 1);
    assert.equal(decoded.items[0]?.type, "episode");
});

test("History is pushed without shell chrome and Back restores the profile anchor", async () => {
    const { tv } = await setup();
    try {
        await openList(tv, "history");
        assert.equal(await tv.page.locator(".browse-nav").count(), 0);
        assert.equal(await tv.page.locator(".personal-filters, [data-focus=back]").count(), 0);
        assert.equal(await tv.focused(), "movie:m0001");
        const title = tv.page.getByRole("heading", { name: "History", exact: true });
        const box = await title.boundingBox();
        assert.ok(box);
        assert.equal(box.x + box.width / 2, 960);
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "movie:m0001");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

test("History count uses exact totals and ignores server estimates", async () => {
    const { tv, catalog } = await setup();
    try {
        const reply = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60 });
        const body = reply?.body as Record<string, unknown>;
        const items = body.items as Record<string, unknown>[];
        for (const scenario of [
            { total: 784, exact: true, more: true, items, label: "784 items" },
            { total: 999, exact: false, more: true, items, label: "60+ items" },
            { total: 999, exact: false, more: false, items: items.slice(0, 1), label: "1 item" },
        ]) {
            catalog.pageReplies.push({ status: 200, body: { ...body, items: scenario.items, total: scenario.total, total_exact: scenario.exact, page: scenario.more ? { has_more: true, next_cursor: "p-owner:history:undefined:60" } : { has_more: false } } });
            await openList(tv, "history");
            assert.equal(await tv.page.locator(".personal-count").innerText(), scenario.label);
            await tv.remote(10009);
            await tv.page.locator('[data-view="home"]').waitFor();
        }
    } finally { await tv.page.context().close(); }
});
after(async () => { await browser.close(); });
async function setup(record = false, poster: boolean | "compact" = false, configure?: (tv: Tv) => void, allowAudiobooks = false): Promise<{ tv: Tv; catalog: PersonalCatalog }> {
    const tv = await openTv(browser, { app: "browse", ...(!record || process.env.PERSONAL_VIDEO === undefined ? {} : { video: process.env.PERSONAL_VIDEO }) });
    const catalog = new PersonalCatalog();
    tv.fake.catalog = catalog;
    const size = poster === true ? "large" : poster === "compact" ? "compact" : undefined;
    if (size !== undefined) new FakeSettings(tv.fake).profile().set(CARD_PRESENTATION_KEY, { poster_size: size, caption: "title_metadata" });
    configure?.(tv);
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(allow => { window.browseHarness.allowAudiobooks = allow; window.browseHarness.mount(); }, allowAudiobooks);
    await tv.page.locator('[data-view="home"]').waitFor();
    return { tv, catalog };
}
async function openList(tv: Tv, source: string, ready = ".browse-card"): Promise<void> {
    if (source === "history") await tv.page.locator('[data-focus="profiles"]').click();
    else { await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40); }
    await tv.page.locator(`[data-focus="${source}"]`).click({ timeout: 2000 });
    await tv.page.locator(`[data-view="personal:${source}"] ${ready}`).first().waitFor();
}
/** Scroll the last card into the grid's viewport so CatalogGrid's lead asks for the next page. */
async function revealEnd(tv: Tv): Promise<void> {
    await tv.page.locator('[data-view^="personal:"] .browse-card').last().evaluate(node => {
        const viewport = node.closest<HTMLElement>(".skyline-content");
        if (viewport === null) return;
        const card = node.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        viewport.scrollTop += card.top - bounds.top;
    });
}

async function waitForEndCardsToLeave(tv: Pick<Tv, "page" | "eventually">): Promise<void> {
    const state = await tv.page.evaluateHandle(() => {
        const cards = [...document.querySelectorAll<HTMLElement>('[data-view^="personal:"] .browse-card')].slice(-6);
        if (cards.length === 0) throw new Error("no personal cards to observe");
        const state = { done: false, offscreen: new Set<Element>(), observer: undefined as IntersectionObserver | undefined };
        state.observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.isIntersecting) state.offscreen.delete(entry.target);
                else state.offscreen.add(entry.target);
            }
            state.done = cards.every(card => state.offscreen.has(card));
        });
        cards.forEach(card => state.observer?.observe(card));
        return state;
    });
    try {
        await tv.eventually(async () => state.evaluate(current => current.done), "end cards left the screen");
    } finally {
        await state.evaluate(current => current.observer?.disconnect());
        await state.dispose();
    }
}

test("Watchlist controls open and close with the remote without changing the default reads or focus", async () => {
    const { tv } = await setup();
    try {
        await openList(tv, "watchlist");
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(await tv.page.locator(".browse-controls").count(), 1);
        assert.match(await tv.page.locator('[data-focus="sort"]').innerText(), /Recently Saved/);
        assert.equal(await tv.page.locator(".browse-control-detail, .browse-letters, [data-focus=shuffle]").count(), 0);
        assert.deepEqual(listReads(tv).map(read => read.method), ["GET"]);
        assert.equal(tv.fake.requests.filter(read => read.path.startsWith("/catalog/filters")).length, 0);
        await tv.remote(38);
        assert.equal(await tv.focused(), "sort");
        await tv.eventually(() => tv.page.evaluate(() => {
            const pill = document.querySelector('.personal-page [data-focus="sort"]')!, page = document.querySelector(".personal-lists .skyline-content")!;
            return document.activeElement === pill && pill.getBoundingClientRect().left < 79 && pill.getBoundingClientRect().left >= page.getBoundingClientRect().left;
        }), "the page does not cut off the edge of the grown Sort button");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "sort:saved");
        assert.equal(await tv.page.locator('[data-focus="sort:plays"], [data-focus="sort:progress"], [data-focus="sort:date_viewed"]').count(), 0);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "sort");
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "facet:itemType");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "filter");
        await tv.remote(40);
        assert.equal(await tv.focused(), "movie:m0001");
        assert.equal(listReads(tv).length, 1);
    } finally { await tv.page.context().close(); }
});
test("Watchlist controls offer a rating sort once the server says it shows that source", async () => {
    const { tv } = await setup();
    try {
        await tv.page.route("**/api/v2/capabilities/ratings", route => route.fulfill({ json: { state: "available", allowed: true, revision: "r", sources: [{ source: "rt_critic", name: "Rotten Tomatoes" }] } }));
        await openList(tv, "watchlist");
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="sort:rating_rt_critic"]').waitFor({ timeout: 2000 });
        assert.equal(await tv.focused(), "sort:saved", "the late answer leaves focus where it was");
    } finally { await tv.page.context().close(); }
});
test("Watchlist controls retry missing Filter choices on reopening and reuse a successful read", async () => {
    const { tv, catalog } = await setup();
    try {
        catalog.failNext("/catalog/filters", problem(400, "validation_failed", "Unavailable"));
        const reads = () => tv.fake.requests.filter(request => request.path.startsWith("/catalog/filters"));
        await openList(tv, "watchlist");
        await tv.remote(38);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => reads().length === 1 && tv.pendingReplies === 0, "first choice read failed");
        await afterPaint(tv);
        assert.equal(reads()[0]?.path, "/catalog/filters?source=watchlist");
        assert.equal(await tv.page.locator('[data-focus="facet:genre"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="facet:watchStatus"]').count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "filter");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "facet:itemType");
        await tv.eventually(async () => reads().length === 2, "retry on reopening");
        await tv.page.locator('[data-focus="facet:genre"]').waitFor({ timeout: 2000 });
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "value:Drama");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator('[data-focus="facet:genre"]').count(), 1);
        assert.equal(reads().length, 2);
        assert.equal(listReads(tv).length, 1);
    } finally { await tv.page.context().close(); }
});

function watchlistPage(ids: string[], next?: string) {
    const items = ids.map(id => ({ content_id: id, type: id.startsWith("e") ? "episode" : "movie", title: id }));
    return { status: 200, body: { items, window_cursor: "w", total: ids.length, total_exact: false, page: next ? { has_more: true, next_cursor: next } : { has_more: false } } };
}

const watchlistIds = (tv: Tv) => tv.page.locator(".personal-grid .browse-card").evaluateAll(cards => cards.map(card => card.getAttribute("data-focus")));
const queryPath = "/catalog/query?image_size=small";

test("Watchlist controls sort all saved pages by Title and Release Date, keeping omitted episodes last", async () => {
    const { tv, catalog } = await setup();
    try {
        const first = ["e2", ...Array.from({ length: 23 }, (_, i) => `m${i + 10}`)];
        const saved = [...first, "a", "e1", "z"];
        catalog.pageReplies.push(watchlistPage(first, "more-saved"), watchlistPage(["a", "e1", "z"]));
        const sorted = ["a", ...first.slice(1), "z"];
        tv.fake.script(queryPath, watchlistPage(sorted.slice(0, 10), "more-matches"), watchlistPage([...sorted.slice(10), "absent"]), watchlistPage([...sorted].reverse()));
        await openList(tv, "watchlist");
        assert.deepEqual(await watchlistIds(tv), first);
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        assert.equal(await tv.focused(), "sort:title");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "sort");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "a", "title sort across both pages");
        assert.deepEqual(await watchlistIds(tv), [...sorted, "e2", "e1"]);
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "sort:release_date");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "z", "release date sort");
        assert.deepEqual(await watchlistIds(tv), [...sorted.reverse(), "e2", "e1"]);
        await tv.page.keyboard.press("Enter");
        for (let i = 0; i < 3; i++) await tv.remote(38);
        assert.equal(await tv.focused(), "sort:saved");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "e2", "restore Recently Saved");
        assert.deepEqual(await watchlistIds(tv), saved);
        const reads = listReads(tv);
        assert.deepEqual(reads.filter(r => r.method === "GET").map(r => r.body?.cursor), [undefined, "more-saved"]);
        assert.deepEqual(reads.filter(r => r.method === "POST").map(r => r.body), [
            { source: "watchlist", limit: 100, skip_total: true, sort: "title", order: "asc", match: "all" },
            { source: "watchlist", limit: 100, skip_total: true, sort: "title", order: "asc", match: "all", cursor: "more-matches" },
            { source: "watchlist", limit: 100, skip_total: true, sort: "release_date", order: "desc", match: "all" },
        ]);
    } finally { await tv.page.context().close(); }
});

test("Watchlist controls filter Genre and Watch Status in saved order, combine with Title and clear no matches", async () => {
    const { tv, catalog } = await setup();
    try {
        catalog.pageReplies.push(watchlistPage(["e1", "c", "b", "a"]));
        tv.fake.script(queryPath, watchlistPage(["a", "c"]), watchlistPage(["a", "c"]), watchlistPage([]), watchlistPage(["a", "b", "c"]));
        await openList(tv, "watchlist");
        await tv.remote(38);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="facet:genre"]').waitFor();
        assert.deepEqual(await tv.page.locator(".browse-filter-panel").boundingBox(), { x: 620, y: 200, width: 680, height: 680 });
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "value:Drama");
        await tv.page.keyboard.press("Enter");
        await tv.remote(37);
        assert.equal(await tv.focused(), "facet:genre");
        await tv.remote(10009);
        await tv.eventually(async () => (await watchlistIds(tv)).length === 2, "genre matches");
        assert.deepEqual(await watchlistIds(tv), ["c", "a"]);
        assert.equal(await tv.focused(), "filter");
        await tv.remote(37);
        await tv.page.keyboard.press("Enter");
        const sort = await tv.page.locator(".browse-sort-panel").boundingBox();
        assert.ok(sort);
        assert.equal(sort.width, 460);
        assert.equal(sort.y + sort.height / 2, 540);
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "a", "sorted genre matches");
        assert.deepEqual(await watchlistIds(tv), ["a", "c"]);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        for (let i = 0; i < 3; i++) await tv.remote(40);
        assert.equal(await tv.focused(), "facet:watchStatus");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "value:unwatched");
        await tv.page.keyboard.press("Enter");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => (await watchlistIds(tv)).length === 0, "no unwatched dramas");
        assert.equal(await tv.page.locator(".browse-control-count").textContent({ timeout: 1500 }), "2");
        assert.equal(await tv.focused(), "filter");
        await assertNoMatchesLayout(tv, 475);
        await tv.remote(40);
        assert.equal(await tv.focused(), "clear-filters");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv)).length === 4, "clear filters keeps Title");
        assert.deepEqual(await watchlistIds(tv), ["a", "b", "c", "e1"]);
        assert.equal(await tv.focused(), "sort");
        const queries = listReads(tv).filter(r => r.method === "POST").map(r => r.body);
        assert.equal(queries.length, 4);
        assert.equal(queries[0]?.sort, undefined);
        assert.deepEqual(queries[2]?.groups, [
            { match: "any", rules: [{ field: "genre", op: "contains", value: "Drama" }] },
            { match: "all", rules: [{ field: "watched", op: "is", value: false }] },
        ]);
        assert.equal(queries[3]?.sort, "title");
        assert.equal(queries[3]?.groups, undefined);
    } finally { await tv.page.context().close(); }
});

test("Watchlist controls discard late matches and let a failed new sort retry without losing saved titles", async () => {
    const { tv, catalog } = await setup();
    const held = tv.fake.hold(queryPath, true);
    try {
        catalog.pageReplies.push(watchlistPage(["b", "a"]));
        tv.fake.script(queryPath, watchlistPage(["a", "b"], "late"), problem(400, "validation_failed", "Unavailable"), watchlistPage(["a", "b"]));
        await openList(tv, "watchlist");
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.heldReplies === 1, "held title sort");
        assert.deepEqual(await watchlistIds(tv), ["b", "a"]);
        await tv.page.keyboard.press("Enter");
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        held.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "late matches returned");
        await afterPaint(tv);
        assert.deepEqual(await watchlistIds(tv), ["b", "a"]);
        assert.equal(listReads(tv).length, 2);
        await tv.page.keyboard.press("Enter");
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="retry"]').waitFor({ timeout: 2000 });
        assert.equal(await tv.focused(), "sort");
        const controls = await tv.page.locator(".browse-controls").boundingBox();
        const error = await tv.page.locator(".details-failure").boundingBox();
        assert.ok(controls && error && error.y >= controls.y + controls.height, "the failure stays below the controls");
        await tv.remote(40);
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "a", "matches recovered");
        assert.deepEqual(await watchlistIds(tv), ["a", "b"]);
        assert.equal(await tv.focused(), "sort");
        assert.deepEqual(listReads(tv).map(r => r.method), ["GET", "POST", "POST", "POST"]);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Watchlist controls can reset a remembered sort when its catalog read fails on entry", async () => {
    const { tv, catalog } = await setup();
    try {
        catalog.pageReplies.push(watchlistPage(["b", "a"]), watchlistPage(["b", "a"]));
        tv.fake.script(queryPath, watchlistPage(["a", "b"]), problem(400, "validation_failed", "Unavailable"));
        await openList(tv, "watchlist");
        await tv.page.locator('[data-focus="sort"]').click();
        await tv.page.locator('[data-focus="sort:title"]').click();
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "a", "title sort");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await openList(tv, "watchlist", '[data-focus="retry"]');
        assert.equal(await tv.focused(), "sort");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "sort:title");
        await tv.remote(38);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => (await watchlistIds(tv))[0] === "b", "saved order restored");
        assert.deepEqual(listReads(tv).map(r => r.method), ["GET", "POST", "GET", "POST"]);
    } finally { await tv.page.context().close(); }
});

async function loadThrough(tv: Tv, minimum: number): Promise<void> {
    const cards = tv.page.locator('[data-view^="personal:"] .browse-card');
    // IntersectionObserver can prefetch before this helper starts; wait for the required rows.
    await tv.eventually(async () => {
        if (await cards.count() >= minimum) return true;
        await revealEnd(tv);
        return await cards.count() >= minimum;
    }, `${minimum} personal rows loaded`);
}

for (const source of ["watchlist", "favorites", "history"]) test(`review: ${source} matches blank tvOS loading and retains focus`, async () => {
    const { tv } = await setup();
    try {
        const held = holdList(tv, source);
        if (source === "history") await tv.page.locator('[data-focus="profiles"]').click();
        else { await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40); }
        await tv.page.locator(`[data-focus="${source}"]`).click();
        await tv.page.locator(".personal-loading").waitFor();
        const loading = tv.page.locator(".personal-loading");
        assert.equal(await loading.innerText(), "");
        assert.equal(await loading.getAttribute("aria-label"), source === "history" ? null : `Loading ${source}`);
        await loading.focus();
        assert.equal(await tv.focused(), "status");
        assert.equal(await loading.evaluate(node => getComputedStyle(node).outlineStyle), "none");
        held.release();
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites", "history"]) for (const fails of [false, true]) test(`review: ${source} preserves scrolled viewport after page ${fails ? "failure" : "append"}`, async () => {
    const { tv, catalog } = await setup();
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await openList(tv, source);
        const held = holdList(tv, source);
        if (fails) catalog.pageReplies.push(problem(500, "internal_error", "Synthetic failure"));
        const reads = listReads(tv).length;
        const card = tv.page.locator('.browse .browse-card').last();
        const id = await card.getAttribute("data-focus");
        await card.focus();
        await revealEnd(tv);
        await tv.eventually(async () => listReads(tv).length > reads, "held next page");
        const oldPage = await tv.page.locator(".personal-page").elementHandle();
        assert.ok(oldPage);
        const top = await tv.page.locator(".skyline-content").evaluate(node => node.scrollTop);
        assert.ok(top > 0);
        held.release();
        await tv.eventually(async () => await oldPage.evaluate(node => !node.isConnected), "page repaint completed");
        assert.equal(await tv.focused(), id);
        assert.equal(await tv.page.locator(".skyline-content").evaluate(node => node.scrollTop), top);
        const visible = await tv.page.locator(`.browse-card[data-focus="${id}"]`).evaluate(node => {
            const bounds = node.closest(".skyline-content")?.getBoundingClientRect();
            const rect = node.getBoundingClientRect();
            return bounds !== undefined && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
        });
        assert.ok(visible, "selected card stays inside the viewport");
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites", "history"]) test(`review: ${source} keeps card focus after later-page failure`, async () => {
    const { tv, catalog } = await setup();
    try {
        await openList(tv, source);
        const held = holdList(tv, source);
        const before = listReads(tv).length;
        catalog.pageReplies.push(problem(500, "internal_error", "Synthetic failure"));
        await tv.eventually(async () => {
            await revealEnd(tv);
            return listReads(tv).length > before;
        }, "later read");
        await tv.page.locator('.browse [data-focus="movie:m0020"]').focus();
        held.release();
        await tv.page.locator(".section-catalog-loading").waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "movie:m0020");
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites", "history"] as const) test(`review: ${source} 404 is an error rather than empty, with Go Back on History only`, async () => {
    const { tv, catalog } = await setup();
    try {
        catalog.pageReplies.push(problem(404, "not_found", "Synthetic missing catalog"));
        if (source === "history") await tv.page.locator('[data-focus="profiles"]').click();
        else { await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40); }
        await tv.page.locator(`[data-focus="${source}"]`).click();
        await tv.eventually(async () => await tv.page.locator(".personal-failure, .personal-empty").count() > 0, "settled catalog");
        assert.equal(await tv.page.locator(".personal-failure").count(), 1);
        assert.equal(await tv.page.locator('.personal-failure [data-focus="retry"]').count(), 1);
        assert.equal(await tv.page.locator('.personal-failure [data-focus="go-back"]').count(), source === "history" ? 1 : 0);
    } finally { await tv.page.context().close(); }
});

for (const poster of ["compact", false, true] as const) test(`review: History outer posters fit the viewport at ${poster === true ? "large" : poster === false ? "standard" : poster} size`, async () => {
    const { tv } = await setup(false, poster);
    try {
        await openList(tv, "history");
        const columns = poster === true ? 5 : 6;
        const cards = tv.page.locator(".personal-page .browse-card");
        for (const index of [0, columns - 1]) {
            await cards.nth(index).focus();
            await tv.eventually(async () => await cards.nth(index).evaluate(node => {
                const bounds = node.closest(".skyline-content")!.getBoundingClientRect();
                const art = node.querySelector(".browse-art")!.getBoundingClientRect();
                return art.left - 4 >= bounds.left && art.right + 4 <= bounds.right;
            }), "outer poster and focus outline fit the scroll viewport");
        }
    } finally { await tv.page.context().close(); }
});

for (const poster of [false, true] as const) test(`review: History keeps the complete focused card visible at ${poster ? "large" : "standard"} size`, async () => {
    const { tv } = await setup(false, poster);
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await openList(tv, "history");
        await tv.remote(40);
        await tv.remote(40);
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        await tv.eventually(async () => await tv.page.locator(".browse-card:focus").evaluate(node => {
            const viewport = node.closest(".skyline-content")!.getBoundingClientRect();
            return [...node.querySelectorAll(".browse-art, .browse-card-title, .browse-card-subtitle")].every(child => {
                const rect = child.getBoundingClientRect();
                return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
            });
        }), "focused artwork and captions fit the viewport");
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites", "history"]) test(`review: ${source} repaints after delayed presentation preferences`, async () => {
    let release = (): void => {};
    const { tv, catalog } = await setup(false, false, tv => {
        const settings = new FakeSettings(tv.fake);
        settings.overlayConfig = { enabled: false };
        settings.profile().set(CARD_PRESENTATION_KEY, { poster_size: "large", caption: "title_metadata" });
        const badges = tv.fake.hold("/settings/overlay-config", true);
        const posters = tv.fake.hold("/settings/values/effective?keys=ui.card_presentation", true);
        release = () => { badges.release(); posters.release(); };
    });
    try {
        const read = catalog.route.bind(catalog);
        catalog.route = (method, path, profile, body) => {
            const reply = read(method, path, profile, body), response = reply?.body;
            if (reply?.status === 200 && typeof response === "object" && response !== null && "items" in response && Array.isArray(response.items)) {
                return { ...reply, body: { ...response, items: response.items.map((item: unknown) => typeof item === "object" && item !== null ? { ...item, overlay_summary: { resolution: "2160p" } } : item) } };
            }
            return reply;
        };
        await openList(tv, source);
        const identity = await tv.focused();
        const badges = tv.page.locator(".personal-page .card-overlay");
        assert.ok(await badges.count() > 0);
        const reads = listReads(tv).length;
        release();
        await tv.eventually(async () => await badges.count() === 0, "disabled personal-list badges removed");
        assert.equal(await tv.focused(), identity);
        assert.equal(listReads(tv).length, reads);
        if (source === "history") {
            await tv.eventually(async () => await tv.page.locator(".catalog-grid").evaluate(node => node.style.getPropertyValue("--grid-columns")) === "5", "large History columns");
            await tv.remote(40);
            assert.equal(await tv.focused(), await tv.page.locator(".personal-page .browse-card").nth(5).getAttribute("data-focus"));
        }
    } finally { release(); await tv.page.context().close(); }
});

test("review: large History posters fit five columns and remote rows", async () => {
    const { tv } = await setup(false, true);
    try {
        await openList(tv, "history");
        const cards = tv.page.locator(".browse .browse-card");
        await tv.eventually(async () => await cards.first().evaluate(n => n.getBoundingClientRect().width) === 312, "large cards");
        const boxes = await cards.evaluateAll(nodes => nodes.slice(0, 6).map(n => n.getBoundingClientRect().toJSON()));
        assert.ok(boxes[5].top > boxes[0].top);
        assert.ok(boxes[4].right <= 1872);
        await cards.first().focus();
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), await cards.nth(5).getAttribute("data-focus"));
    } finally { await tv.page.context().close(); }
});

test("review: dismissing card actions resumes a cancelled one-row Favorites continuation", async () => {
    const { tv, catalog } = await setup();
    const cursor = "p-owner:favorites:video:24";
    const held = tv.fake.hold(readPersonalPage("favorites", "movie", cursor).path, true);
    try {
        const first = catalog.route("POST", "/catalog/query", "p-owner", { source: "favorites", type: "video", limit: 24 });
        const body = first?.body as { items: Record<string, unknown>[] };
        catalog.pageReplies.push({ status: 200, body: { ...body, items: body.items.slice(0, 8), page: { has_more: true, next_cursor: cursor } } });
        await openList(tv, "favorites");
        await tv.eventually(async () => listReads(tv).some(read => read.body?.cursor === cursor), "continuation is pending");
        await tv.page.locator(".personal-page .browse-card").first().focus();
        const identity = await tv.focused();
        await tv.down(13); await tv.jump(650); await tv.up(13);
        await tv.page.getByRole("menu").waitFor();
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator(".personal-page .browse-card").count() > 8, "dismissal restarts the cancelled continuation");
        assert.equal(await tv.focused(), identity);
    } finally { held.release(); await tv.page.context().close(); }
});

for (const count of [8, 14, 16]) test(`review: a failed continuation with ${count} Favorites has an explicit retry`, async () => {
    const { tv, catalog } = await setup();
    try {
        const first = catalog.route("POST", "/catalog/query", "p-owner", { source: "favorites", type: "video", limit: 24 });
        const body = first?.body as { items: Record<string, unknown>[] };
        const items = body.items.slice(0, count);
        catalog.pageReplies.push({ status: 200, body: { ...body, items, page: { has_more: true, next_cursor: "p-owner:favorites:video:24" } } }, problem(500, "internal_error", "Synthetic failure"));
        await openList(tv, "favorites");
        const retry = tv.page.getByRole("button", { name: "Try Again", exact: true });
        await retry.waitFor();
        const reads = listReads(tv).length;
        assert.equal(await tv.page.locator(".personal-page .browse-card").count(), count);
        await tv.jump(1000);
        assert.equal(listReads(tv).length, reads, "failure does not start an automatic retry loop");
        await tv.page.locator(".personal-page .browse-card").first().focus();
        await tv.remote(40);
        if (count > 8) await tv.remote(40);
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator(".personal-page .browse-card").count() > count, "retry recovers the remaining favorites");
    } finally { await tv.page.context().close(); }
});

test("watchlist, favorites and history are continuous Apple pages", async () => {
    const { tv, catalog } = await setup();
    try {
        await openList(tv, "watchlist");
        assert.equal(await tv.page.locator('[data-focus="next"], [data-focus="previous"], .browse-page-status').count(), 0);
        const before = listReads(tv).length;
        await tv.page.locator(".browse .browse-card").first().focus();
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(listReads(tv).length, before);
        const next = catalog.route("POST", "/catalog/query", "p-owner", { source: "watchlist", type: "video", limit: 24, cursor: "p-owner:watchlist:video:24" });
        assert.ok(next);
        // Queue both outcomes before scrolling can prefetch beyond the next page.
        catalog.pageReplies.push(next, problem(503, "service_unavailable", "Unavailable"), problem(503, "service_unavailable", "Unavailable"));
        await tv.eventually(async () => {
            await revealEnd(tv);
            return await tv.page.locator(".browse .browse-card").count() > 24;
        }, "watchlist appended the next page");
        assert.equal(listReads(tv)[before]?.body?.cursor, "p-owner:watchlist:video:24");
        const shown = await tv.page.locator(".browse .browse-card").count();
        await tv.eventually(async () => {
            await revealEnd(tv);
            return listReads(tv).length > before + 1;
        }, "failed later page was attempted");
        await tv.jump(1000);
        assert.equal(await tv.page.locator(".browse .browse-card").count(), shown);
        assert.equal(await tv.page.getByRole("heading", { name: "Something went wrong" }).count(), 0);
        assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0);
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        catalog.pageReplies.push(problem(503, "service_unavailable", "Unavailable"), problem(503, "service_unavailable", "Unavailable"));
        await tv.page.locator('[data-focus="watchlist"]').click();
        await tv.page.getByRole("heading", { name: "Something went wrong", exact: true }).waitFor();
        await tv.page.getByText("The server ran into a problem. Try again in a moment.", { exact: true }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="retry"]').innerText(), "Try Again");
        for (const id of catalog.titles.keys()) catalog.excluded.add(id);
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        await tv.page.locator('[data-focus="favorites"]').click();
        await tv.page.getByText("No favorites", { exact: true }).waitFor();
        assert.equal(await tv.page.locator(".personal-empty-subtitle").innerText(), "Add favorites from a detail page and they will appear here.");
        assert.equal(await tv.page.locator('[data-focus="filter:movie"]').count(), 0);
        catalog.excluded.clear();
        await openList(tv, "history");
        assert.equal(await tv.page.locator('[data-focus="back"], [data-focus="filter:episode"]').count(), 0);
        const history = await tv.page.locator('[data-view="personal:history"]').evaluate(view => {
            const grid = view.querySelector<HTMLElement>(".browse-grid");
            const art = view.querySelector<HTMLElement>(".browse-art");
            const title = view.querySelector<HTMLElement>(".browse-title");
            const count = view.querySelector<HTMLElement>(".personal-count");
            const gridStyle = grid === null ? undefined : getComputedStyle(grid);
            const titleStyle = title === null ? undefined : getComputedStyle(title);
            const countStyle = count === null ? undefined : getComputedStyle(count);
            return {
                columns: gridStyle?.gridTemplateColumns.split(" ").length ?? 0,
                columnGap: gridStyle?.columnGap ?? "",
                rowGap: gridStyle?.rowGap ?? "",
                art: { width: art?.offsetWidth ?? 0, height: art?.offsetHeight ?? 0 },
                title: title?.textContent ?? "",
                titleSize: titleStyle?.fontSize ?? "",
                titleWeight: titleStyle?.fontWeight ?? "",
                count: count?.textContent ?? "",
                countSize: countStyle?.fontSize ?? "",
            };
        });
        assert.equal(history.columns, 6);
        assert.equal(history.columnGap, "40px");
        assert.equal(history.rowGap, "60px");
        assert.deepEqual(history.art, { width: 260, height: 390 });
        assert.equal(history.title, "History");
        assert.equal(history.titleSize, "56px");
        assert.equal(history.titleWeight, "700");
        assert.match(history.count, /^\d+ items$/);
        assert.equal(history.countSize, "22px");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="for_you"]').focus();
        await tv.jump(250);
        await tv.page.locator('.skyline-selector [data-focus="watchlist"]').click();
        await tv.page.locator('[data-view="personal:watchlist"] .browse-card').first().waitFor();
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "sort");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

test("watchlist and favorites use Apple's 8-column 176px grid without a Back button", async () => {
    const { tv } = await setup();
    try {
        const frameOf = (source: string): Promise<{ columns: number; columnGap: string; rowGap: string; art: { width: number; height: number }; title: { size: string; weight: string; top: number; left: number }; content: { top: number; left: number; width: number }; back: number }> => tv.page.locator(`[data-view="personal:${source}"]`).evaluate(view => {
            const grid = view.querySelector<HTMLElement>(".browse-grid");
            const art = view.querySelector<HTMLElement>(".browse-art");
            const title = view.querySelector<HTMLElement>(".browse-title");
            const content = view.closest<HTMLElement>(".browse")?.querySelector<HTMLElement>(".skyline-content");
            const gridStyle = grid === null ? undefined : getComputedStyle(grid);
            const titleStyle = title === null ? undefined : getComputedStyle(title);
            const titleBox = title?.getBoundingClientRect();
            const contentBox = content?.getBoundingClientRect();
            return {
                columns: gridStyle?.gridTemplateColumns.split(" ").length ?? 0,
                columnGap: gridStyle?.columnGap ?? "",
                rowGap: gridStyle?.rowGap ?? "",
                art: { width: art?.offsetWidth ?? 0, height: art?.offsetHeight ?? 0 },
                title: { size: titleStyle?.fontSize ?? "", weight: titleStyle?.fontWeight ?? "", top: titleBox?.top ?? -1, left: titleBox?.left ?? -1 },
                content: { top: contentBox?.top ?? -1, left: contentBox?.left ?? -1, width: contentBox?.width ?? 0 },
                back: view.querySelectorAll('[data-focus="back"]').length,
            };
        });
        await openList(tv, "watchlist");
        const watchlist = await frameOf("watchlist");
        assert.equal(watchlist.back, 0);
        assert.equal(watchlist.columns, 8);
        assert.equal(watchlist.columnGap, "40px");
        assert.equal(watchlist.rowGap, "60px");
        assert.deepEqual(watchlist.art, { width: 176, height: 264 });
        assert.equal(watchlist.title.size, "64px");
        assert.equal(watchlist.title.weight, "700");
        assert.equal(watchlist.content.top, 188);
        assert.equal(watchlist.content.left, 68, "12px of room for a focused control to grow");
        assert.equal(watchlist.content.width, 1784);
        assert.equal(watchlist.title.top, 188);
        assert.equal(watchlist.title.left, 80);
        for (let step = 0; step < 7; step++) await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "movie:m0008");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "movie:m0008");
        for (let step = 0; step < 7; step++) await tv.page.keyboard.press("ArrowLeft");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "sort");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "home");
        await openList(tv, "favorites");
        assert.equal(await tv.focused(), "filter:movie");
        const favorites = await frameOf("favorites");
        assert.equal(favorites.back, 0);
        assert.equal(favorites.columns, 8);
        assert.deepEqual(favorites.art, { width: 176, height: 264 });
        const pill = await tv.page.locator('[data-focus="filter:movie"]').evaluate(node => {
            const style = getComputedStyle(node);
            const row = node.parentElement === null ? undefined : getComputedStyle(node.parentElement);
            return { size: style.fontSize, weight: style.fontWeight, padding: style.padding, gap: row?.gap ?? "" };
        });
        assert.deepEqual(pill, { size: "24px", weight: "600", padding: "12px 28px", gap: "14px" });
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "movie:m0001");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "filter:movie");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites"]) test(`card quick-actions remove from ${source} on the committed third page with nearby focus`, async () => {
    const { tv } = await setup();
    try {
        await openList(tv, source);
        await loadThrough(tv, 60);
        const card = tv.page.locator('[data-focus="movie:m0050"]');
        await card.focus();
        await tv.down(13); await tv.jump(650); await tv.up(13);
        const remove = source === "watchlist" ? "Remove from Watchlist" : "Remove from Favorites";
        await tv.page.getByRole("menu").getByRole("menuitem", { name: remove, exact: true }).click();
        await tv.eventually(async () => await card.count() === 0 && await tv.focused() === "movie:m0051", "nearby removal focus");
        const last = listReads(tv).slice(-1)[0];
        assert.equal(last?.body?.cursor, `p-owner:${source}:video:48`);
        assert.equal(last?.body?.source, source);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
for (const destination of ["unchanged", "navigation", "profile menu"]) test(`initial personal-list completion preserves ${destination} focus`, async () => {
    const { tv } = await setup();
    try {
        const held = holdList(tv);
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        await tv.page.locator('[data-focus="watchlist"]').click();
        await tv.eventually(async () => listReads(tv).length > 0, "initial personal read held");
        assert.equal(await tv.focused(), "status");
        assert.equal(await tv.page.locator('[data-focus="status"]').getAttribute("aria-label"), "Loading watchlist");
        if (destination === "navigation") {
            await tv.page.keyboard.press("ArrowUp");
            await tv.page.keyboard.press("ArrowLeft");
        } else if (destination === "profile menu") {
            await tv.page.locator('[data-focus="profiles"]').click();
            await tv.page.keyboard.press("ArrowDown");
            await tv.page.keyboard.press("ArrowDown");
        }
        const focus = await tv.focused();
        if (destination !== "unchanged") assert.notEqual(focus, "status");
        held.release();
        await tv.page.locator('[data-view="personal:watchlist"] .browse-card').first().waitFor();
        assert.equal(await tv.focused(), destination === "unchanged" ? "movie:m0001" : focus);
        assert.equal(listReads(tv).length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

// Watchlist and Favorites replace each other (Apple's showPersonalRoot), but History opened from the profile menu stacks over either.
for (const source of ["watchlist", "favorites"]) test(`uncovering ${source} after History reconciles membership changed through History`, async () => {
    const { tv, catalog } = await setup();
    try {
        await openList(tv, source);
        await loadThrough(tv, 60);
        await tv.page.locator('.browse [data-focus="movie:m0050"]').focus();
        await openList(tv, "history");
        await loadThrough(tv, 60);
        await tv.page.locator('.browse [data-focus="movie:m0050"]').click();
        if (source === "favorites") await tv.page.locator('[data-focus="more"]').click();
        await tv.page.getByRole("button", { name: source === "favorites" ? "Remove from Favorites" : "Remove from watchlist", exact: true }).click();
        if (source === "favorites") await tv.page.locator('[data-focus="more"]').click();
        await tv.page.getByRole("button", { name: source === "favorites" ? "Add to Favorites" : "Add to watchlist", exact: true }).waitFor();
        const innerRefresh = holdList(tv, "history");
        if (source === "favorites") await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="personal:history"]').waitFor();
        const cached = await tv.page.locator('.browse [data-focus="movie:m0050"]').elementHandle();
        assert.ok(cached);
        innerRefresh.release();
        await tv.eventually(async () => await cached.evaluate(node => !node.isConnected), "History refresh rendered");
        await tv.eventually(async () => await tv.focused() === "movie:m0050", "History retains the title");
        // History may still be paging, so count only the uncovered list's own reads.
        const sourceReads = (): number => listReads(tv).filter(request => request.path.startsWith(`/${source}?`)).length;
        const queries = sourceReads();
        const held = holdList(tv, source);
        await tv.remote(10009);
        await tv.page.locator(`[data-view="personal:${source}"]`).waitFor();
        held.release();
        await tv.eventually(async () => await tv.page.locator('.browse [data-focus="movie:m0050"]').count() === 0, "uncovered list reconciles confirmed removal");
        assert.equal(sourceReads(), queries + 3);
        assert.equal(catalog.mutations.length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Details return discards an abandoned personal-page turn", async () => {
    const { tv } = await setup();
    try {
        holdList(tv).release();
        holdList(tv).release();
        const held = holdList(tv);
        await openList(tv, "watchlist");
        await loadThrough(tv, 48);
        await revealEnd(tv);
        await tv.eventually(async () => listReads(tv).some(request => request.body?.cursor === "p-owner:watchlist:video:48"), "pending later page");
        await tv.page.locator('[data-focus="movie:m0026"]').click();
        await tv.page.locator('[data-view="item:movie:m0026"]').waitFor();
        const refresh = holdList(tv);
        await tv.remote(10009);
        const cached = await tv.page.locator('.browse [data-focus="movie:m0026"]').elementHandle();
        assert.ok(cached);
        held.release();
        refresh.release();
        await tv.eventually(async () => await cached.evaluate(node => !node.isConnected), "personal-page refresh rendered");
        assert.equal(await tv.page.locator(".browse-page-status").count(), 0);
        assert.equal(await tv.focused(), "movie:m0026");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const source of ["watchlist", "favorites"]) test(`integrated Details removes ${source} membership without changing the other list`, async () => {
    const { tv, catalog } = await setup();
    try {
        await openList(tv, source);
        await loadThrough(tv, 60);
        await tv.page.locator('.browse [data-focus="movie:m0050"]').click();
        await tv.page.locator('[data-view="item:movie:m0050"]').waitFor();
        if (source === "favorites") await tv.page.locator('[data-focus="more"]').click();
        const remove = tv.page.getByRole("button", { name: source === "favorites" ? "Remove from Favorites" : "Remove from watchlist", exact: true });
        await tv.eventually(async () => await remove.count() === 1, "Details exposes authoritative list membership");
        const held = tv.fake.hold(`/${source}/movie%3Am0050/membership`, true);
        await remove.click();
        if (source === "favorites") await tv.page.locator('[data-focus="more"]').click();
        await tv.eventually(async () => catalog.mutations.length === 1, "Details removal committed");
        // Apple's Watchlist circle never disables; its icon shows the requested state while the change is in flight.
        if (source === "watchlist") assert.equal(await tv.page.locator('[data-focus="watchlist"]').getAttribute("aria-pressed"), "false");
        else assert.equal(await tv.page.locator('[data-focus="favorites"]').getAttribute("aria-disabled"), "true");
        held.release();
        await tv.page.getByRole("button", { name: source === "favorites" ? "Add to Favorites" : "Add to watchlist", exact: true }).waitFor();
        if (source === "favorites") await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => await tv.page.locator('.browse [data-focus="movie:m0050"]').count() === 0, "confirmed removal reconciles the current page");
        assert.equal(await tv.focused(), "movie:m0051");
        assert.equal(catalog.mutations.length, 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "home");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await openList(tv, source === "watchlist" ? "favorites" : "watchlist");
        await loadThrough(tv, 60);
        assert.equal(await tv.page.locator('.browse [data-focus="movie:m0050"]').count(), 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const removed of [false, true]) test(`later-page Details return ${removed ? "removes the item with nearby fallback" : "keeps unchanged page and identity"}`, async () => {
    const { tv, catalog } = await setup();
    try {
        await openList(tv, "watchlist");
        await loadThrough(tv, 60);
        await tv.page.locator('.browse [data-focus="movie:m0050"]').click();
        await tv.page.locator('[data-view="item:movie:m0050"]').waitFor();
        if (removed) catalog.excluded.add("movie:m0050");
        const held = holdList(tv);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "movie:m0050");
        const cached = await tv.page.locator('.browse [data-focus="movie:m0050"]').elementHandle();
        assert.ok(cached);
        held.release();
        await tv.eventually(async () => listReads(tv).length >= 4, "refresh sent");
        await tv.eventually(async () => await cached.evaluate(node => !node.isConnected), "personal-page refresh rendered");
        assert.equal(await tv.focused(), removed ? "movie:m0051" : "movie:m0050");
        assert.equal(await tv.page.locator('.browse [data-focus="movie:m0050"]').count(), removed ? 0 : 1);
    } finally { await tv.page.context().close(); }
});
test("personal destinations page on the server, restore Details focus and reconcile changed membership", async () => {
    const { tv, catalog } = await setup();
    try {
        for (const source of ["watchlist", "favorites", "history"]) {
            await openList(tv, source);
            assert.equal(await tv.page.locator(".browse .browse-card").count(), source === "history" ? 60 : 24);
            const reads = tv.fake.requests.length;
            await tv.page.locator(".browse .browse-card").first().focus();
            await tv.page.keyboard.press("ArrowRight");
            assert.equal(tv.fake.requests.length, reads);
            await loadThrough(tv, 48);
            const id = await tv.page.locator(".browse .browse-card").last().getAttribute("data-focus");
            assert.ok(id);
            // Prefetch can change the last card between selecting an identity and clicking it.
            await loadThrough(tv, 60);
            await tv.page.locator(`.browse .browse-card[data-focus="${id}"]`).click();
            await tv.page.locator('[data-view^="item:"]').waitFor();
            await tv.remote(10009);
            await tv.page.locator('[data-view^="personal:"]').waitFor();
            await tv.eventually(async () => await tv.focused() === id, "unchanged later page identity");
            await tv.page.locator(".browse .browse-card").first().click();
            await tv.page.locator('[data-view^="item:movie:"]').waitFor();
            catalog.excluded.add(id);
            await tv.remote(10009);
            await tv.eventually(async () => await tv.page.locator(`.browse-card[data-focus="${id}"]`).count() === 0, "membership refresh");
            catalog.excluded.clear();
            if (source !== "history") {
                await tv.remote(10009);
                assert.equal(await tv.focused(), "home");
                assert.equal(await tv.page.locator(`[data-view="personal:${source}"]`).count(), 1);
            }
            await tv.remote(10009);
            try { await tv.page.locator('[data-view="home"]').waitFor(); }
            catch (error: unknown) {
                const state = await tv.page.evaluate(() => ({ view: document.querySelector('.browse')?.getAttribute('data-view'), focus: document.activeElement?.getAttribute('data-focus'), alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent), targets: [...document.querySelectorAll('.browse [data-focus]')].map(node => node.getAttribute('data-focus')) }));
                throw new Error(`${String(error)}; source=${source}; state=${JSON.stringify(state)}`);
            }
            assert.equal(await tv.focused(), "home");
        }
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Favorites filters the whole result before paging and retains opaque continuation", async () => {
    const { tv } = await setup();
    try {
        await openList(tv, "favorites");
        await loadThrough(tv, 60);
        const seen = await tv.page.locator(".browse .browse-card").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus") ?? ""));
        assert.equal(new Set(seen).size, 60);
        assert.ok(seen.every(id => id.startsWith("movie:")));
        await tv.page.locator('[data-focus="filter:series"]').click();
        await tv.eventually(async () => await tv.page.locator(".browse .browse-card").count() === 3, "server series filter");
        assert.deepEqual(await tv.page.locator(".browse .browse-card").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["series:s1", "series:s2", "series:s3"]);
        const query = listReads(tv).pop();
        assert.equal(query?.method, "GET");
        assert.ok(query?.path.startsWith("/favorites?"));
        assert.equal(await tv.focused(), "filter:series");
    } finally { await tv.page.context().close(); }
});

test("a failed later page keeps the rows, and an invalid cursor restarts from the first page", async () => {
    const { tv, catalog } = await setup();
    const invalidPath = readPersonalPage("watchlist", "movie", "p-owner:watchlist:video:48").path;
    const invalid = tv.fake.hold(invalidPath, true);
    // The observer can prefetch as soon as 48 cards paint, before the host resumes.
    tv.fake.script(invalidPath, problem(400, "invalid_cursor", "Invalid cursor"));
    try {
        await openList(tv, "watchlist");
        const initialRows = await tv.page.locator(".browse .browse-card").evaluateAll(cards => cards.map(card => card.getAttribute("data-focus")));
        const initialFocus = await tv.focused();
        assert.equal(initialFocus, "movie:m0001");
        const failures = await trackReplyBodies(tv, "/watchlist", 503);
        catalog.pageReplies.push(problem(503, "service_unavailable", "Unavailable"), problem(503, "service_unavailable", "Unavailable"));
        const before = listReads(tv).length;
        await tv.eventually(async () => {
            await revealEnd(tv);
            return listReads(tv).length > before;
        }, "later page attempted");
        // The safe read retries after a 1 s page-clock sleep that exists only once the first 503 has
        // arrived; a single jump on a slow runner fires nothing and the retry never happens.
        // The feed also re-arms only on the end leaving and re-entering view, which it ignores while
        // the read is in flight, so both attempts must have been answered before the test scrolls.
        await jumpUntil(tv, 1000, async () => listReads(tv).length >= before + 2 && tv.pendingReplies === 0, "failed read retried and answered");
        await tv.eventually(async () => await failures() === 2, "both failed Watchlist replies read before scrolling");
        const failedCursor = "p-owner:watchlist:video:24";
        assert.equal(listReads(tv).filter(request => request.body?.cursor === failedCursor).length, 2);
        assert.equal(await tv.page.locator(".browse .browse-card").count(), 24);
        assert.deepEqual(await tv.page.locator(".browse .browse-card").evaluateAll(cards => cards.map(card => card.getAttribute("data-focus"))), initialRows);
        assert.equal(await tv.focused(), initialFocus);
        assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0);
        assert.equal(await tv.page.getByRole("heading", { name: "Something went wrong" }).count(), 0);
        await tv.page.locator(".skyline-content").evaluate(node => { node.scrollTop = 0; });
        await waitForEndCardsToLeave(tv);
        await loadThrough(tv, 48);
        assert.deepEqual(await tv.page.locator(".browse .browse-card").evaluateAll(cards => cards.slice(0, 24).map(card => card.getAttribute("data-focus"))), initialRows);
        assert.equal(await tv.focused(), initialFocus);
        assert.equal(await tv.page.locator('.browse [data-focus="movie:m0025"]').count(), 1);
        assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0);
        assert.equal(await tv.page.getByRole("heading", { name: "Something went wrong" }).count(), 0);
        assert.equal(listReads(tv).filter(request => request.body?.cursor === failedCursor).length, 3);
        const mark = listReads(tv).length;
        invalid.release();
        await tv.eventually(async () => {
            await revealEnd(tv);
            return listReads(tv).slice(mark).some(request => request.body?.cursor === undefined);
        }, "invalid cursor restarted");
        assert.equal(await tv.page.locator('.browse [data-focus="movie:m0001"]').count(), 1);
        assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0);
    } finally { invalid.release(); await tv.page.context().close(); }
});

test("Watchlist and Favorites read without /capabilities/personal-lists, recover via ErrorView without Go Back, and keep empty navigable", async () => {
    const { tv, catalog } = await setup();
    try {
        catalog.unavailable = true;
        catalog.pageReplies.push(problem(404, "not_found", "Missing"));
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        await tv.page.locator('[data-focus="watchlist"]').click();
        await tv.page.locator(".personal-failure").waitFor();
        assert.equal(tv.fake.requests.filter(request => request.path === "/capabilities/personal-lists").length, 0);
        assert.equal(await tv.page.getByText("Watchlist is unavailable.").count(), 0);
        assert.equal(await tv.page.locator('[data-focus="go-back"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 1);
        await tv.page.locator('[data-focus="retry"]').click();
        await tv.page.locator('[data-view="personal:watchlist"] .browse-card').first().waitFor();
        await tv.remote(10009);
        await tv.remote(10009);
        for (const id of catalog.titles.keys()) catalog.excluded.add(id);
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        await tv.page.locator('[data-focus="watchlist"]').click();
        await tv.page.getByText("Watchlist is empty", { exact: true }).waitFor();
        assert.equal(await tv.page.locator(".personal-empty-subtitle").innerText(), "Add titles from a detail page and they will appear here.");
        assert.equal(await tv.focused(), "status");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});

for (const allowAudiobooks of [false, true]) test(`History ${allowAudiobooks ? "shows" : "drops"} an audiobook the server returns ${allowAudiobooks ? "with" : "without"} allowAudiobooks (#1079)`, async () => {
    const { tv, catalog } = await setup(false, false, active => {
        (active.fake.catalog as PersonalCatalog).add({ id: "audiobook:ab1", type: "audiobook", title: "Northern Drift", libraryId: "14", year: 2024 });
    }, allowAudiobooks);
    try {
        const body = catalog.route("POST", "/catalog/query", "p-owner", { source: "history", limit: 60 })?.body as Record<string, unknown>;
        const book = catalog.route("GET", `/catalog/items/${encodeURIComponent("audiobook:ab1")}`, "p-owner")?.body;
        catalog.pageReplies.push({ status: 200, body: { ...body, items: [book, ...(body.items as unknown[])] } });
        await openList(tv, "history");
        assert.equal(await tv.page.locator('[data-view="personal:history"] [data-focus="audiobook:ab1"]').count(), allowAudiobooks ? 1 : 0);
    } finally { await tv.page.context().close(); }
});
test("Favorites adds an Audiobooks filter with book.closed empty state when audiobooks are enabled", async () => {
    const { tv, catalog } = await setup(false, false, active => {
        const fakeCatalog = active.fake.catalog as PersonalCatalog;
        fakeCatalog.add({ id: "audiobook:ab1", type: "audiobook", title: "Northern Drift", libraryId: "14", year: 2024 });
        fakeCatalog.excluded.add("audiobook:ab1");
    }, true);
    try {
        // With Show Audiobooks off, only Movies and TV Shows appear in Favorites.
        await openList(tv, "favorites");
        assert.deepEqual(await tv.page.locator(".personal-filters .browse-button").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["filter:movie", "filter:series"]);
        await tv.remote(10009);
        await tv.remote(10009);

        // Turn Show Audiobooks on via Settings, then open Favorites.
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        await tv.page.locator('[data-focus="show-audiobooks"]').click();
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();

        await openList(tv, "favorites");
        assert.deepEqual(await tv.page.locator(".personal-filters .browse-button").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["filter:movie", "filter:series", "filter:audiobook"]);
        assert.equal(await tv.page.locator('[data-focus="filter:audiobook"]').innerText(), "Audiobooks");
        await tv.page.locator('[data-focus="filter:audiobook"]').click();
        await tv.page.locator(".personal-section-empty").waitFor();
        assert.equal(await tv.page.locator(".personal-section-icon").evaluate(node => node.tagName.toLowerCase()), "svg");
        assert.equal(await tv.page.locator(".personal-section-title").innerText(), "No favorite audiobooks");
        assert.equal(await tv.page.locator(".personal-section-subtitle").innerText(), "Add favorites from any detail page and they will appear here.");

        // Favorites containing only an audiobook keeps the filter pills (elsewhere) and renders square covers.
        await tv.remote(10009);
        await tv.remote(10009);
        for (const id of catalog.titles.keys()) catalog.excluded.add(id);
        catalog.excluded.delete("audiobook:ab1");
        await tv.page.locator('[data-focus="for_you"]').focus(); await tv.remote(40);
        await tv.page.locator('[data-focus="favorites"]').click();
        await tv.page.locator('[data-focus="filter:movie"]').waitFor();
        await tv.page.locator('[data-focus="filter:audiobook"]').click();
        await tv.page.locator('.browse-card-square[data-focus="audiobook:ab1"]').waitFor();
        const box = await tv.page.locator('.browse-card-square[data-focus="audiobook:ab1"] .browse-art').evaluate(node => {
            const rect = node.getBoundingClientRect();
            return { width: Math.round(rect.width), height: Math.round(rect.height) };
        });
        assert.deepEqual(box, { width: 176, height: 176 });
    } finally { await tv.page.context().close(); }
});

test("profile change drops late personal answers and PIN-scopes the replacement list", async () => {
    const { tv } = await setup();
    try {
        const held = holdList(tv, "history");
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="history"]').click();
        await tv.eventually(async () => listReads(tv).length > 0, "held personal read");
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        held.release();
        await tv.jump(0);
        assert.equal(await tv.page.locator(".browse").count(), 0);
        assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"]').waitFor();
        await openList(tv, "watchlist");
        assert.equal(await tv.page.locator(".browse .browse-card").count(), 8);
        const read = listReads(tv).pop();
        assert.equal(read?.headers["x-profile-id"], "p-kid");
        assert.ok(read?.headers["x-profile-token"]?.startsWith("pvt-"));
        assert.ok((await tv.page.locator(".browse .browse-card").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus") ?? ""))).every(id => id.startsWith("movie:k")));
    } finally { await tv.page.context().close(); }
});

test("remote personal journey keeps scrolled focus visible with Reduced Motion and restores Details identity", async () => {
    const { tv } = await setup(true);
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const step = async (key: string): Promise<void> => {
            await tv.page.keyboard.press(key);
            if (process.env.PERSONAL_VIDEO !== undefined) await tv.page.waitForTimeout(350);
        };
        // A late answer repaints the page and moves what the keys land on; press once the answers have landed and painted.
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "answers delivered");
        await afterPaint(tv);
        await step("ArrowUp");
        for (let i = 0; i < 3; i++) await step("ArrowRight");
        await step("ArrowDown");
        const output = process.env.PERSONAL_CAPTURE;
        if (output !== undefined) {
            await mkdir(output, { recursive: true });
            await tv.page.screenshot({ path: `${output}/for-you-after.png` });
        }
        assert.equal(await tv.focused(), "watchlist");
        await step("Enter");
        await tv.page.locator('[data-view="personal:watchlist"] .browse-card').first().waitFor();
        if (output !== undefined) await tv.page.screenshot({ path: `${output}/watchlist.png` });
        for (let i = 0; i < 2; i++) await step("ArrowDown");
        for (let i = 0; i < 7; i++) await step("ArrowRight");
        assert.equal(await tv.focused(), "movie:m0024");
        const focus = await tv.page.evaluate(() => {
            const rect = document.activeElement?.getBoundingClientRect();
            return { top: rect?.top ?? -1, bottom: rect?.bottom ?? 2000, transition: getComputedStyle(document.activeElement ?? document.body).transitionDuration };
        });
        assert.ok(focus.top >= 0 && focus.bottom <= 1080, JSON.stringify(focus));
        assert.ok(focus.transition.split(",").every(s => s.trim() === "0s"));
        if (output !== undefined) await tv.page.screenshot({ path: `${output}/watchlist-scrolled.png` });
        await step("Enter");
        await tv.page.locator('[data-view="item:movie:m0024"]').waitFor();
        await tv.remote(10009);
        await tv.page.locator('[data-view="personal:watchlist"] .browse-card').first().waitFor();
        await tv.eventually(async () => await tv.focused() === "movie:m0024", "restored card identity");
        assert.ok(await tv.page.locator(".browse .browse-card").count() >= 24);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("History includes episodes and cached Details return remains visible during reconciliation", async () => {
    const { tv } = await setup();
    try {
        await openList(tv, "history");
        assert.equal(listReads(tv).pop()?.body?.type, undefined);
        await tv.page.locator('.browse [data-focus="movie:m0002"]').click();
        await tv.page.locator('[data-view="item:movie:m0002"]').waitFor();
        const held = holdList(tv, "history");
        await tv.remote(10009);
        await tv.page.locator('[data-view="personal:history"]').waitFor();
        assert.equal(await tv.page.locator(".browse .browse-card").count(), 60);
        assert.equal(await tv.focused(), "movie:m0002");
        held.release();
        await tv.eventually(async () => await tv.focused() === "movie:m0002", "refresh kept the open card");
        await loadThrough(tv, 63);
        assert.ok(await tv.page.locator('.browse .browse-card[data-focus^="series:"]').count() > 0);
        assert.equal(await tv.page.getByRole("button", { name: "Episodes", exact: true }).count(), 0);
        assert.equal(listReads(tv).every(request => request.body?.type !== "episode"), true);
    } finally { await tv.page.context().close(); }
});

test("delayed library load adds Audiobooks filter without dropping Favorites grid or focus", async () => {
    let removedAudiobookLibrary: { id: string; name: string; type: string; sort_order: number }[] = [];
    const { tv, catalog } = await setup(false, false, active => {
        const fakeCatalog = active.fake.catalog as PersonalCatalog;
        fakeCatalog.add({ id: "audiobook:ab1", type: "audiobook", title: "Northern Drift", libraryId: "14", year: 2024 });
        const ownerLibraries = fakeCatalog.households.get("p-owner")?.libraries;
        assert.ok(ownerLibraries !== undefined);
        const index = ownerLibraries.findIndex(library => library.type === "audiobooks");
        assert.ok(index >= 0);
        removedAudiobookLibrary = ownerLibraries.splice(index, 1);
    }, true);
    try {
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        await tv.page.locator('[data-focus="show-audiobooks"]').click();
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();

        const ownerLibraries = catalog.households.get("p-owner")?.libraries;
        assert.ok(ownerLibraries !== undefined);
        ownerLibraries.push(...removedAudiobookLibrary);
        const heldLibraries = tv.fake.hold("/user/libraries", true);
        try {
            await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
            await tv.page.locator('[data-view="home"]').waitFor();
            await openList(tv, "favorites");
            await tv.page.locator('[data-view="personal:favorites"] [data-focus="movie:m0002"]').focus();
            assert.equal(await tv.focused(), "movie:m0002");
            assert.deepEqual(await tv.page.locator(".personal-filters .browse-button").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["filter:movie", "filter:series"]);
            const readsBeforeRelease = listReads(tv).length;

            heldLibraries.release();
            await tv.page.locator('[data-focus="filter:audiobook"]').waitFor();
            assert.deepEqual(await tv.page.locator(".personal-filters .browse-button").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["filter:movie", "filter:series", "filter:audiobook"]);
            assert.equal(await tv.focused(), "movie:m0002");
            assert.equal(listReads(tv).length, readsBeforeRelease);

            await tv.page.locator('[data-focus="filter:audiobook"]').click();
            await tv.page.locator('.browse-card-square[data-focus="audiobook:ab1"]').waitFor();
        } finally { heldLibraries.release(); }
    } finally { await tv.page.context().close(); }
});
