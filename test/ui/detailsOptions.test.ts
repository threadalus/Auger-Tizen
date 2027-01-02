// Batch 02 Apple TV parity: Add to Collection (B02), Edition selector (B03),
// Series More Watched controls (B04), Series Details permanent overview (B05),
// single-version Version enabled (B15), and More ordering/icons/Watch Party detail (B50).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { selectLibraryMode } from "./support/library.ts";
import { afterPaint, openTv, suiteBrowser, type Tv } from "./support/tv.ts";

const BACK = 10009;
const LEFT = 37;
const RIGHT = 39;
const MOVIE = '[data-section="recently_added"] [data-focus="movie:m0001"]';
const SERIES = '[data-section="recently_added"] [data-focus="series:s1"]';

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function start(tv: Tv, setup?: (catalog: FakeDetails) => void, count = 52): Promise<FakeDetails> {
    const catalog = new FakeDetails(count);
    catalog.sendsNotInterested = true;
    setup?.(catalog);
    tv.fake.catalog = catalog;
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.page.locator(MOVIE).first().waitFor();
    return catalog;
}

test("B03 & B15: Edition selector appears before Version for multi-edition movies, scopes Version, and keeps single-version Version enabled", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, catalog => { catalog.progress.set("movie:m0001", 900); });
        const base = tv.fake.catalog?.route("GET", "/catalog/items/movie%3Am0001", "p-owner")?.body as Record<string, unknown>;
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", route => route.fulfill({
            json: {
                ...base,
                versions: [
                    { file_id: "10", duration: 5400, resolution: "2160p", codec_video: "hevc", codec_audio: "aac", hdr: true, edition_key: "directors_cut", edition_raw: "Director's Cut", audio_tracks: [{ default: true, language: "en", codec: "aac", channels: 2 }] },
                    { file_id: "11", duration: 5400, resolution: "1080p", codec_video: "h264", codec_audio: "aac", hdr: false, edition_key: "directors_cut", edition_raw: "Director's Cut", audio_tracks: [{ default: true, language: "en", codec: "aac", channels: 2 }] },
                    { file_id: "20", duration: 5100, resolution: "2160p", codec_video: "hevc", codec_audio: "aac", hdr: false, audio_tracks: [{ default: true, language: "en", codec: "aac", channels: 2 }] },
                ],
                playback_variants: [
                    { variant_id: "v0", edition_key: "", parts: [{ part_index: 1, versions: [{ file_id: "20" }] }] },
                    { variant_id: "v1", edition_key: "directors_cut", edition_raw: "Director's Cut", parts: [{ part_index: 1, versions: [{ file_id: "10" }, { file_id: "11" }] }] },
                ],
                user_data: { played: false, position_seconds: 900, last_file_id: "20", last_edition_key: "" },
            },
        }));
        await tv.page.locator(MOVIE).first().click();
        await tv.page.locator('[data-focus="edition"]').waitFor();
        const keys = await tv.page.locator('.details-editorial .browse-actions > [data-focus]').evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus")));
        assert.equal(keys.indexOf("edition") + 1, keys.indexOf("version"), "Edition sits immediately before Version");
        assert.equal(await tv.page.locator('[data-focus="edition"] svg').getAttribute("data-symbol"), "rectangle.stack");
        // Standard edition has 1 version, yet Version is STILL enabled (B15).
        assert.equal(await tv.page.locator('[data-focus="version"]').getAttribute("aria-disabled"), "false");
        await tv.page.locator('[data-focus="version"]').click();
        const stdVersions = await tv.page.locator('.details-track-popover [data-focus]').evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus")));
        assert.deepEqual(stdVersions, ["version:auto", "version:20"], "Version is scoped to Standard edition");
        await tv.remote(BACK);

        // Open Edition popover: lists Standard (1 version) and Director's Cut (2 versions).
        await tv.page.locator('[data-focus="edition"]').click();
        const editionRows = await tv.page.locator('.details-track-popover [data-focus]').evaluateAll(nodes => nodes.map(n => ({
            key: n.getAttribute("data-focus"),
            title: n.querySelector(".action-popover-title")?.textContent,
            detail: n.querySelector(".action-popover-detail")?.textContent,
            checked: n.getAttribute("aria-checked"),
        })));
        assert.deepEqual(editionRows, [
            { key: "edition:", title: "Standard", detail: "1 version", checked: "true" },
            { key: "edition:directors_cut", title: "Director's Cut", detail: "2 versions", checked: "false" },
        ]);
        // Pick Director's Cut: Resume disappears (saved position belonged to Standard), Version scopes to files 10 & 11.
        await tv.page.locator('[data-focus="edition:directors_cut"]').click();
        await tv.page.locator('[data-focus="play"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="resume"]').count(), 0);
        await tv.page.locator('[data-focus="version"]').click();
        const dcVersions = await tv.page.locator('.details-track-popover [data-focus]').evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus")));
        assert.deepEqual(dcVersions, ["version:auto", "version:10", "version:11"]);
        await tv.remote(BACK);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B02: Add to Collection submenu loads, toggles membership, refreshes Also in, and handles empty & error states", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, catalog => {
            catalog.searchCapabilities = { ...catalog.searchCapabilities, item_collections: true };
        });
        let inSciFi = false;
        let itemColsReads = 0;
        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, login_sharing: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => route.fulfill({
            json: {
                items: [
                    { id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: inSciFi ? 4 : 3, contains: inSciFi, poster_url: "" },
                    { id: "c2", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1, contains: true, poster_url: "" },
                ],
                groups: [],
            },
        }));
        await tv.page.route("**/api/v2/collections/c1/items/*", route => {
            inSciFi = route.request().method() === "PUT";
            return route.fulfill({ status: 204 });
        });
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001/collections?**", route => {
            itemColsReads++;
            return route.fulfill({ json: { items: inSciFi ? [{ id: "c1", source: "user", title: "Sci-Fi", item_count: 4, poster_url: "" }, { id: "c2", source: "user", title: "Weekend", item_count: 1, poster_url: "" }] : [{ id: "c2", source: "user", title: "Weekend", item_count: 1, poster_url: "" }], preview_items: [] } });
        });
        await tv.page.locator(MOVIE).first().click();
        await tv.page.locator('[data-focus="more"]').click();
        const addRow = tv.page.locator('[data-focus="add-to-collection-submenu"]');
        await addRow.waitFor();
        assert.equal(await addRow.locator('.action-popover-icon svg').first().getAttribute("data-symbol"), "folder.badge.plus");
        // Enter submenu with Right arrow.
        await addRow.focus();
        await tv.remote(RIGHT);
        await tv.page.locator('.action-popover-header-title', { hasText: "Add to Collection" }).waitFor();
        await tv.page.locator('[data-focus="col:c1"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="col:c2"]').getAttribute("aria-checked"), "true");
        // Left arrow pops back to More root on add-to-collection-submenu.
        await tv.remote(LEFT);
        assert.equal(await tv.focused(), "add-to-collection-submenu");
        // Re-enter with click and add to Sci-Fi -> closes More and refreshes Also in row.
        await addRow.click();
        const readsBefore = itemColsReads;
        await tv.page.locator('[data-focus="col:c1"]').click();
        await tv.page.locator('.details-more-popover').waitFor({ state: "detached" });
        await tv.eventually(async () => inSciFi && itemColsReads > readsBefore, "collection added and Also in refreshed");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B02: Add to Collection empty list shows No Personal Collections hint and Back row; refused write shows Couldn't Update Item alert", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        let mode: "empty" | "failWrite" = "empty";
        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => route.fulfill({
            json: mode === "empty"
                ? { items: [], groups: [] }
                : { items: [{ id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: 2, contains: false, poster_url: "" }], groups: [] },
        }));
        await tv.page.route("**/api/v2/collections/c1/items/*", route => route.fulfill({ status: 422, json: problem(422, "validation_failed", "Raw server error").body }));
        await tv.page.locator(MOVIE).first().click();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"] .action-popover-detail', { hasText: "No Personal Collections" }).waitFor();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:empty"][aria-disabled="true"]').waitFor();
        await tv.page.locator('[data-focus="col:close"]').click();
        assert.equal(await tv.focused(), "add-to-collection-submenu");
        await tv.remote(BACK);

        mode = "failWrite";
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:c1"]').click();
        await tv.page.locator('.signin-alert-title', { hasText: "Couldn’t Update Item" }).waitFor();
        assert.doesNotMatch(await tv.page.locator('.signin-alert-text').textContent() ?? "", /Raw server error/);
        await tv.page.locator('[data-focus="alert-ok"]').click();
        await tv.page.locator('.signin-alert').waitFor({ state: "detached" });
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B04, B05 & B50: Series More has 1-click episode watched, Watched submenu, section dividers, no Show Series Info, and permanent Details overview", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = await start(tv);
        await tv.page.route("**/api/v2/shuffles/capabilities", route => route.fulfill({ json: { allowed: true, state: "available", scope_kinds: ["series", "season"] } }));
        await tv.page.route("**/api/v2/capabilities/metadata-ai", route => route.fulfill({ json: { allowed: true, on_view: "button", revision: "test", state: "available" } }));
        const seriesBody = catalog.route("GET", "/catalog/items/series%3As1", "p-owner")?.body as Record<string, unknown>;
        await tv.page.route("**/api/v2/catalog/items/series%3As1?**", route => route.fulfill({
            json: {
                ...seriesBody,
                overview: "Permanent series synopsis in the Details section.",
                studios: ["North Studio"],
                pending_translation_language: "de",
                user_state: { ...(seriesBody.user_state as Record<string, unknown> | undefined), played: false, not_interested: false },
            },
        }));
        await tv.page.locator(SERIES).first().click();
        await tv.page.locator('[data-focus="episode:s1e11"]').waitFor();
        await tv.eventually(async () => await tv.page.locator('[data-focus="next-episode"]').getAttribute("aria-disabled") === "false", "series Play ready");
        // B15: single-version episode keeps Version enabled.
        assert.equal(await tv.page.locator('[data-focus="version"]').getAttribute("aria-disabled"), "false");

        // B05: Permanent series overview inside .details-facts-table with 1px divider before facts.
        await tv.page.locator('.details-facts-overview-text', { hasText: "Permanent series synopsis in the Details section." }).waitFor();
        const overviewStyle = await tv.page.locator('.details-facts-overview-text').evaluate(node => {
            const style = getComputedStyle(node);
            const divider = document.querySelector(".details-facts-divider");
            return { fontSize: style.fontSize, hasDivider: divider !== null && getComputedStyle(divider).height === "1px" };
        });
        assert.equal(overviewStyle.hasDivider, true);

        // Open Series More: verify B04 + B05 + B50 order, dividers, icons, no Show Series Info.
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="not-interested"]').waitFor();
        const items = await tv.page.locator('.details-more-popover .action-popover-list > *').evaluateAll(nodes => nodes.map(n => n.classList.contains("action-popover-divider")
            ? { kind: "divider" }
            : {
                kind: "row",
                key: n.getAttribute("data-focus"),
                title: n.querySelector(".action-popover-title")?.textContent,
                detail: n.querySelector(".action-popover-detail")?.textContent ?? null,
                icon: n.querySelector(".action-popover-icon svg")?.getAttribute("data-symbol"),
                submenu: n.getAttribute("data-submenu") === "true",
            }));
        assert.equal(items.some(i => i.kind === "row" && i.key === "series-overview"), false, "B05: Show Series Info removed");
        assert.deepEqual(items.map(i => i.kind === "divider" ? "---" : i.key), [
            "episode-watched", "watched-submenu",
            "---", "shuffle-season", "shuffle-series",
            "---", "favorites", "add-to-collection-submenu", "find-trailers", "translate-description", "not-interested",
        ]);
        const epRow = items[0] as { title: string; detail: string; icon: string };
        assert.equal(epRow.title, "Mark Episode Unwatched");
        assert.match(epRow.detail, /^S1·E1 · /);
        assert.equal(epRow.icon, "checkmark.circle.fill");
        const watchedSub = items[1] as { title: string; detail: string; icon: string; submenu: boolean };
        assert.deepEqual({ title: watchedSub.title, detail: watchedSub.detail, icon: watchedSub.icon, submenu: watchedSub.submenu }, {
            title: "Watched", detail: "Season 1 · Series", icon: "checklist", submenu: true,
        });
        const niRow = items.at(-1) as { icon: string };
        assert.equal(niRow.icon, "hand.thumbsdown");

        // Enter Watched submenu and verify named season + series toggles with episode counts.
        await tv.page.locator('[data-focus="watched-submenu"]').click();
        await tv.page.locator('.action-popover-header-title', { hasText: "Watched" }).waitFor();
        const subRows = await tv.page.locator('.details-more-popover [data-focus]').evaluateAll(nodes => nodes.map(n => ({
            key: n.getAttribute("data-focus"),
            title: n.querySelector(".action-popover-title")?.textContent,
            detail: n.querySelector(".action-popover-detail")?.textContent,
        })));
        assert.equal(subRows[0]?.key, "season-watched");
        assert.equal(subRows[0]?.title, "Mark Season 1 Unwatched");
        assert.match(subRows[0]?.detail ?? "", /\d+ episodes?/);
        assert.equal(subRows[1]?.key, "watched");
        assert.equal(subRows[1]?.title, "Mark Series Watched");
        assert.match(subRows[1]?.detail ?? "", /\d+ episodes?/);
        // Back pops submenu to root More.
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "watched-submenu");

        // 1-click Mark Episode Unwatched marks episode:s1e11 unwatched.
        await tv.page.locator('[data-focus="episode-watched"]').click();
        await tv.eventually(async () => catalog.mutations.includes("DELETE /watched/episode%3As1e11") && tv.pendingReplies === 0, "episode marked unwatched");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B50: Movie More matches Apple TV order, dividers, and Not interested thumb icon, plus RTL submenu chevrons", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        const settings = new FakeSettings(tv.fake);
        settings.profile().set(APP_LANGUAGE_KEY, "en");
        await tv.page.route("**/api/v2/capabilities/metadata-ai", route => route.fulfill({ json: { allowed: true, on_view: "button", revision: "test", state: "available" } }));
        const movieBody = tv.fake.catalog?.route("GET", "/catalog/items/movie%3Am0001", "p-owner")?.body as Record<string, unknown>;
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", route => route.fulfill({
            json: {
                ...movieBody,
                pending_translation_language: "de",
                user_state: { ...(movieBody.user_state as Record<string, unknown> | undefined), played: false, not_interested: false },
            },
        }));
        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => route.fulfill({ json: { items: [{ id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1200, contains: true, poster_url: "" }], groups: [] } }));
        await tv.page.locator(MOVIE).first().click();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="not-interested"]').waitFor();
        const items = await tv.page.locator('.details-more-popover .action-popover-list > *').evaluateAll(nodes => nodes.map(n => n.classList.contains("action-popover-divider")
            ? "---"
            : `${n.getAttribute("data-focus")}:${n.querySelector(".action-popover-icon svg")?.getAttribute("data-symbol")}`));
        assert.deepEqual(items, [
            "watched:checkmark.circle",
            "favorites:heart",
            "add-to-collection-submenu:folder.badge.plus",
            "---",
            "find-trailers:film.stack",
            "translate-description:translate",
            "not-interested:hand.thumbsdown",
        ]);
        // RTL: Left enters submenu, Right exits submenu, and submenu chevron flips direction.
        await tv.page.evaluate(() => { document.documentElement.dir = "rtl"; });
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').focus();
        await tv.remote(LEFT);
        await tv.page.locator('.action-popover-header-title', { hasText: "Add to Collection" }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="col:c1"] .action-popover-detail').textContent(), "1,200 items", "groupedCount formats collection item counts");
        await tv.remote(RIGHT);
        assert.equal(await tv.focused(), "add-to-collection-submenu");
        await tv.remote(BACK);
        await afterPaint(tv);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B02: Add to Collection invalidates cached popped collection without reloading unrelated Home or collections", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv, catalog => {
            catalog.searchCapabilities = { ...catalog.searchCapabilities, item_collections: true };
            // Home shows only unrelated personal collection u2 (not u1).
            catalog.households.get("p-owner")!.sections.push({
                id: "mine",
                sectionType: "collection_posters",
                title: "My picks",
                items: [],
                collections: [{ id: "u2", source: "user", title: "Classics", poster_url: "", item_count: 4, creator_profile_id: "p-owner" }],
            });
        });

        let u1Items = ["movie:m0002", "movie:m0003", "movie:m0004"];
        const u2Items = ["movie:m0010", "movie:m0011", "movie:m0012", "movie:m0013"];
        const cardOf = (contentId: string) => ({ content_id: contentId, type: "movie", title: `Title ${contentId.slice(-4)}` });
        let releaseU1: (() => void) | undefined;
        let holdU1 = false;
        let heldU1 = 0;
        let releaseU2: (() => void) | undefined;
        let holdU2 = false;
        let heldU2 = 0;

        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, login_sharing: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => route.fulfill({
            json: {
                items: [
                    { id: "u1", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: u1Items.length, contains: u1Items.includes("movie:m0001"), poster_url: "" },
                    { id: "u2", name: "Classics", collection_type: "manual", creator_profile_id: "p-owner", item_count: u2Items.length, contains: false, poster_url: "" },
                ],
                groups: [],
            },
        }));
        await tv.page.route("**/api/v2/collections/u1/items/*", route => {
            if (route.request().method() === "PUT" && !u1Items.includes("movie:m0001")) u1Items = ["movie:m0001", ...u1Items];
            return route.fulfill({ status: 204 });
        });
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001/collections?**", route => route.fulfill({
            json: {
                items: [
                    { id: "u1", source: "user", title: "Weekend", item_count: u1Items.length, poster_url: "" },
                    { id: "u2", source: "user", title: "Classics", item_count: u2Items.length, poster_url: "" },
                ],
                preview_items: [],
            },
        }));
        await tv.page.route("**/api/v2/catalog/query?**", async route => {
            const body = route.request().postDataJSON() as Record<string, unknown> | null;
            if (body?.source === "user_collection" && body.collection_id === "u1") {
                if (holdU1) {
                    heldU1++;
                    await new Promise<void>(resolve => { releaseU1 = resolve; });
                }
                return route.fulfill({ json: { window_cursor: "w1", items: u1Items.map(cardOf), total: u1Items.length, total_exact: true, page: { has_more: false } } });
            }
            if (body?.source === "user_collection" && body.collection_id === "u2") {
                if (holdU2) {
                    heldU2++;
                    await new Promise<void>(resolve => { releaseU2 = resolve; });
                }
                return route.fulfill({ json: { window_cursor: "w2", items: u2Items.map(cardOf), total: u2Items.length, total_exact: true, page: { has_more: false } } });
            }
            return route.fallback();
        });

        // Visit unrelated u2 and pop it so collectionPages caches u2's page 1.
        await tv.page.locator('[data-focus="collection:user:u2"]').click();
        await tv.page.locator(".collection-detail-grid .browse-card").nth(3).waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        // Open movie:m0001 -> visit u1 from Also in -> pop u1 so collectionPages caches u1's old page 1.
        await tv.page.locator(MOVIE).first().click();
        await tv.page.locator('[data-detail-section="collections"] [data-focus="collection:user:u1"]').click();
        await tv.page.locator(".collection-detail-grid .browse-card").nth(2).waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();

        const homeReadsBefore = tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).length;

        // Add movie:m0001 to u1 via More -> Add to Collection.
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:u1"]').click();
        await tv.page.locator(".details-more-popover").waitFor({ state: "detached" });
        await tv.eventually(async () => u1Items.includes("movie:m0001") && tv.pendingReplies === 0, "u1 mutated");

        // Reopen u1 while holding its query: stale cached cards must NOT flash before fresh data lands.
        holdU1 = true;
        try {
            await tv.page.locator('[data-detail-section="collections"] [data-focus="collection:user:u1"]').click();
            await tv.eventually(async () => heldU1 === 1, "u1 fresh query in flight");
            assert.equal(await tv.page.locator(".collection-detail-grid .browse-card").count(), 0, "stale cached page for u1 was invalidated");
        } finally {
            holdU1 = false;
            releaseU1?.();
        }
        await tv.page.locator(".collection-detail-grid .browse-card").nth(3).waitFor();
        assert.deepEqual(
            await tv.page.locator(".collection-detail-grid .browse-card").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-focus"))),
            ["movie:m0001", "movie:m0002", "movie:m0003", "movie:m0004"],
        );

        // Return to unrelated Home (which does not display u1): must NOT reload /home/sections.
        await tv.remote(BACK);
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        await afterPaint(tv);
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).length, homeReadsBefore, "unrelated Home was not reloaded");

        // Reopen unrelated u2 while holding its query: u2 kept its cached page 1 untouched.
        holdU2 = true;
        try {
            await tv.page.locator('[data-focus="collection:user:u2"]').click();
            await tv.eventually(async () => heldU2 === 1, "u2 check query in flight");
            assert.equal(await tv.page.locator(".collection-detail-grid .browse-card").count(), 4, "unrelated u2 kept its cached page");
        } finally {
            holdU2 = false;
            releaseU2?.();
        }
        await tv.eventually(async () => tv.pendingReplies === 0, "u2 settled");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B02: Add to Collection refreshes stacked multi-page collection on remove, rollback, uncertain failure, and in-flight Back while keeping focus and scroll", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv, catalog => {
            catalog.households.get("p-owner")!.sections.push({
                id: "mine",
                sectionType: "collection_posters",
                title: "My picks",
                items: [],
                collections: [
                    { id: "u1", source: "user", title: "Weekend", poster_url: "", item_count: 120, creator_profile_id: "p-owner" },
                    { id: "u2", source: "user", title: "Classics", poster_url: "", item_count: 3, creator_profile_id: "p-owner" },
                ],
            });
        }, 120);

        const movieId = (i: number) => `movie:m${String(i).padStart(4, "0")}`;
        const cardOf = (contentId: string) => ({ content_id: contentId, type: "movie", title: `Title ${contentId.slice(-4)}` });
        let u1Items = Array.from({ length: 120 }, (_, idx) => movieId(idx + 1));
        const u2Items = [movieId(1), movieId(2), movieId(3)];
        let u1Queries: (string | undefined)[] = [];
        let mutationMode: "fail422" | "ok" | "fail503Applied" | "holdOk" = "fail422";
        let releaseDelete: (() => void) | undefined;
        let heldDelete = 0;
        let holdU2 = false;
        let heldU2 = 0;
        let releaseU2: (() => void) | undefined;

        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, login_sharing: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => {
            const url = new URL(route.request().url());
            const itemId = url.searchParams.get("contains_item") ?? "";
            return route.fulfill({
                json: {
                    items: [
                        { id: "u1", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: u1Items.length, contains: u1Items.includes(itemId), poster_url: "" },
                        { id: "u2", name: "Classics", collection_type: "manual", creator_profile_id: "p-owner", item_count: u2Items.length, contains: u2Items.includes(itemId), poster_url: "" },
                    ],
                    groups: [],
                },
            });
        });
        await tv.page.route("**/api/v2/collections/u1/items/*", async route => {
            const targetId = decodeURIComponent(route.request().url().split("/").at(-1) ?? "");
            if (mutationMode === "fail422") {
                return route.fulfill({ status: 422, json: problem(422, "validation_failed", "Refused").body });
            }
            if (mutationMode === "fail503Applied") {
                u1Items = u1Items.filter(id => id !== targetId);
                return route.fulfill({ status: 503, json: problem(503, "service_unavailable", "Upstream dropped").body });
            }
            if (mutationMode === "holdOk") {
                heldDelete++;
                await new Promise<void>(resolve => { releaseDelete = resolve; });
            }
            u1Items = u1Items.filter(id => id !== targetId);
            return route.fulfill({ status: 204 });
        });
        await tv.page.route("**/api/v2/catalog/query?**", async route => {
            const body = route.request().postDataJSON() as Record<string, unknown> | null;
            if (body?.source === "user_collection" && body.collection_id === "u1") {
                const cursor = typeof body.cursor === "string" ? body.cursor : undefined;
                u1Queries.push(cursor);
                const startIdx = cursor === "cursor-60" ? 60 : 0;
                const slice = u1Items.slice(startIdx, startIdx + 60);
                const hasMore = startIdx + 60 < u1Items.length;
                return route.fulfill({
                    json: {
                        window_cursor: "w1",
                        items: slice.map(cardOf),
                        total: u1Items.length,
                        // Exact total so a non-stale ("check") read would skip page 2 on unchanged page 1 + total (e.g. 422 rollback).
                        total_exact: true,
                        page: hasMore ? { has_more: true, next_cursor: "cursor-60" } : { has_more: false },
                    },
                });
            }
            if (body?.source === "user_collection" && body.collection_id === "u2") {
                if (holdU2) {
                    heldU2++;
                    await new Promise<void>(resolve => { releaseU2 = resolve; });
                }
                return route.fulfill({ json: { window_cursor: "w2", items: u2Items.map(cardOf), total: u2Items.length, total_exact: true, page: { has_more: false } } });
            }
            return route.fallback();
        });

        const gridCards = tv.page.locator(".collection-detail-grid .browse-card");
        const scrollTop = () => tv.page.locator(".browse").evaluate(node => node.scrollTop);

        // Cache unrelated u2 first.
        await tv.page.locator('[data-focus="collection:user:u2"]').click();
        await gridCards.nth(2).waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        // Open u1, load page 2 (120 items), focus movie:m0078 and record scrollTop.
        await tv.page.locator('[data-focus="collection:user:u1"]').click();
        await gridCards.nth(59).waitFor();
        await gridCards.nth(55).focus();
        await gridCards.nth(119).waitFor({ timeout: 5000 });
        await gridCards.nth(77).focus();
        await afterPaint(tv);
        const y = await scrollTop();
        assert.ok(y > 0, "grid scrolled to page 2");
        assert.equal(await tv.focused(), movieId(78));

        // 1. Definite failure & rollback (422): Back to u1 still reloads BOTH pages, keeping focus & scroll.
        mutationMode = "fail422";
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0078"]').waitFor();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:u1"]').click();
        await tv.page.locator('.signin-alert-title', { hasText: "Couldn’t Update Item" }).waitFor();
        await tv.page.locator('[data-focus="alert-ok"]').click();
        await tv.page.locator('.signin-alert').waitFor({ state: "detached" });
        u1Queries = [];
        await tv.remote(BACK);
        await tv.eventually(async () => u1Queries.length === 2 && tv.pendingReplies === 0, "422 rollback refreshed both pages");
        await afterPaint(tv);
        assert.deepEqual(u1Queries, [undefined, "cursor-60"]);
        assert.equal(await gridCards.count(), 120);
        assert.equal(await tv.focused(), movieId(78));
        assert.equal(await scrollTop(), y);

        // 2. Remove focused movie:m0078 from page 2 (page 1 unchanged): refreshes both pages, focuses neighbor m0079, keeps scroll.
        mutationMode = "ok";
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0078"]').waitFor();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        const deleteSettled = tv.page.waitForResponse(res => res.request().method() === "DELETE" && res.url().includes("/collections/u1/items/"));
        await tv.page.locator('[data-focus="col:u1"]').click();
        await deleteSettled;
        await tv.page.locator(".details-more-popover").waitFor({ state: "detached" });
        await afterPaint(tv);
        u1Queries = [];
        await tv.remote(BACK);
        await tv.eventually(async () => await gridCards.count() === 119 && u1Queries.length === 2 && tv.pendingReplies === 0, "removal refreshed both pages");
        await afterPaint(tv);
        assert.deepEqual(u1Queries, [undefined, "cursor-60"]);
        assert.equal(await tv.page.locator(`.collection-detail-grid [data-focus="${movieId(78)}"]`).count(), 0);
        assert.equal(await tv.focused(), movieId(79));
        assert.equal(await scrollTop(), y);

        // 3. Uncertain failure (503) where server applied removal of m0079: refreshes both pages, focuses m0080, keeps scroll.
        mutationMode = "fail503Applied";
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0079"]').waitFor();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:u1"]').click();
        await tv.page.locator('.signin-alert-title', { hasText: "Couldn’t Update Item" }).waitFor();
        await tv.page.locator('[data-focus="alert-ok"]').click();
        await tv.page.locator('.signin-alert').waitFor({ state: "detached" });
        u1Queries = [];
        await tv.remote(BACK);
        await tv.eventually(async () => await gridCards.count() === 118 && u1Queries.length === 2 && tv.pendingReplies === 0, "503 uncertain failure refreshed both pages");
        await afterPaint(tv);
        assert.deepEqual(u1Queries, [undefined, "cursor-60"]);
        assert.equal(await tv.page.locator(`.collection-detail-grid [data-focus="${movieId(79)}"]`).count(), 0);
        assert.equal(await tv.focused(), movieId(80));
        assert.equal(await scrollTop(), y);

        // 4. In-flight DELETE settles AFTER user presses Back to u1: visible u1 refreshes in place, focuses m0081, keeps scroll.
        mutationMode = "holdOk";
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-view="item:movie:m0080"]').waitFor();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        await tv.page.locator('[data-focus="col:u1"]').click();
        await tv.eventually(async () => heldDelete === 1, "DELETE in flight");
        u1Queries = [];
        await tv.remote(BACK);
        await tv.eventually(async () => u1Queries.length === 1 && tv.pendingReplies === 0, "initial Back check ran before DELETE settled");
        await afterPaint(tv);
        u1Queries = [];
        releaseDelete?.();
        await tv.eventually(async () => await gridCards.count() === 117 && u1Queries.length === 2 && tv.pendingReplies === 0, "visible u1 refreshed after late DELETE");
        await afterPaint(tv);
        assert.deepEqual(u1Queries, [undefined, "cursor-60"]);
        assert.equal(await tv.page.locator(`.collection-detail-grid [data-focus="${movieId(80)}"]`).count(), 0);
        assert.equal(await tv.focused(), movieId(81));
        assert.equal(await scrollTop(), y);

        // Unrelated u2 still keeps its cached page 1 when reopened from Home.
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        holdU2 = true;
        try {
            await tv.page.locator('[data-focus="collection:user:u2"]').click();
            await tv.eventually(async () => heldU2 === 1, "u2 check query in flight");
            assert.equal(await gridCards.count(), 3, "unrelated u2 kept its cached page");
        } finally {
            holdU2 = false;
            releaseU2?.();
        }
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("B02: Add to Collection refreshes library-scoped personal collection and Collections tab without reloading unrelated Browse tab", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await start(tv);
        let u1Items = ["movie:m0002", "movie:m0003", "movie:m0004"];
        const cardOf = (contentId: string) => ({ content_id: contentId, type: "movie", title: `Title ${contentId.slice(-4)}` });
        let seriesBrowseQueries = 0;

        await tv.page.route("**/api/v2/collections/capabilities", route => route.fulfill({ json: { state: "available", allowed: true, login_sharing: true, contains_item: true } }));
        await tv.page.route("**/api/v2/collections?contains_item=*", route => {
            const url = new URL(route.request().url());
            const itemId = url.searchParams.get("contains_item") ?? "";
            return route.fulfill({
                json: {
                    items: [{ id: "u1", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: u1Items.length, contains: u1Items.includes(itemId), poster_url: "" }],
                    groups: [],
                },
            });
        });
        await tv.page.route("**/api/v2/collections/u1/items/*", route => {
            const targetId = decodeURIComponent(route.request().url().split("/").at(-1) ?? "");
            u1Items = u1Items.filter(id => id !== targetId);
            return route.fulfill({ status: 204 });
        });
        await tv.page.route("**/api/v2/library/12/collections", route => route.fulfill({
            json: {
                library_id: "12",
                collections: [],
                groups: [{
                    id: "mine",
                    name: "My Collections",
                    kind: "user_collections",
                    sort_mode: "name_asc",
                    sort_order: 0,
                    collections: [{ id: "u1", title: "Weekend", item_count: u1Items.length, poster_url: "", poster_is_collage: false }],
                }],
            },
        }));
        await tv.page.route("**/api/v2/catalog/query?**", route => {
            const body = route.request().postDataJSON() as Record<string, unknown> | null;
            if (body?.source === "user_collection" && body.collection_id === "u1") {
                return route.fulfill({ json: { window_cursor: "w1", items: u1Items.map(cardOf), total: u1Items.length, total_exact: true, page: { has_more: false } } });
            }
            if (body?.library_id === "13") seriesBrowseQueries++;
            return route.fallback();
        });

        // Visit unrelated Series -> Browse tab so it sits in roots.
        await tv.page.locator('.skyline-roots [data-focus="series"]').click();
        await tv.page.locator('[data-view="library:13"]').waitFor();
        await selectLibraryMode(tv, "Browse");
        await tv.page.locator(".catalog-grid .browse-card").first().waitFor();
        const seriesQueriesBefore = seriesBrowseQueries;

        // Open Movies -> Collections -> open personal collection u1 -> open movie:m0002 -> remove from u1.
        await tv.page.locator('.skyline-roots [data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"]').waitFor();
        await selectLibraryMode(tv, "Collections");
        await tv.page.locator('[data-focus="collection:u1"]').waitFor();
        assert.match(await tv.page.locator('[data-focus="collection:u1"] .browse-card-subtitle').innerText(), /3/i);
        await tv.page.locator('[data-focus="collection:u1"]').click();
        await tv.page.locator('.collection-detail-grid [data-focus="movie:m0002"]').click();
        await tv.page.locator('[data-view="item:movie:m0002"]').waitFor();
        await tv.page.locator('[data-focus="more"]').click();
        await tv.page.locator('[data-focus="add-to-collection-submenu"]').click();
        const deleteSettled = tv.page.waitForResponse(res => res.request().method() === "DELETE" && res.url().includes("/collections/u1/items/"));
        await tv.page.locator('[data-focus="col:u1"]').click();
        await deleteSettled;
        await afterPaint(tv);

        // Back to library-scoped u1 refreshes to 2 items and moves focus to neighbor movie:m0003.
        await tv.remote(BACK);
        await tv.eventually(async () => await tv.page.locator(".collection-detail-grid .browse-card").count() === 2, "library-scoped u1 refreshed");
        assert.equal(await tv.focused(), "movie:m0003");

        // Back to Movies -> Collections refreshes u1's count badge to 2 while keeping focus on collection:u1.
        await tv.remote(BACK);
        await tv.eventually(async () => /2/i.test(await tv.page.locator('[data-focus="collection:u1"] .browse-card-subtitle').innerText()), "Collections tab count refreshed");
        assert.equal(await tv.focused(), "collection:u1");

        // Switching back to unrelated Series -> Browse tab must NOT reload it.
        await tv.page.locator('.skyline-roots [data-focus="series"]').click();
        await tv.page.locator('[data-view="library:13"]').waitFor();
        await afterPaint(tv);
        assert.equal(seriesBrowseQueries, seriesQueriesBefore, "unrelated Series Browse tab was not reloaded");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
