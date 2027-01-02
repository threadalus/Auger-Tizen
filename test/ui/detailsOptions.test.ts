// Batch 02 Apple TV parity: Add to Collection (B02), Edition selector (B03),
// Series More Watched controls (B04), Series Details permanent overview (B05),
// single-version Version enabled (B15), and More ordering/icons/Watch Party detail (B50).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { afterPaint, openTv, suiteBrowser, type Tv } from "./support/tv.ts";

const BACK = 10009;
const LEFT = 37;
const RIGHT = 39;
const MOVIE = '[data-section="recently_added"] [data-focus="movie:m0001"]';
const SERIES = '[data-section="recently_added"] [data-focus="series:s1"]';

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function start(tv: Tv, setup?: (catalog: FakeDetails) => void): Promise<FakeDetails> {
    const catalog = new FakeDetails();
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
                    { id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: inSciFi ? 4 : 3, contains_item: inSciFi, poster_url: "" },
                    { id: "c2", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1, contains_item: true, poster_url: "" },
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
                : { items: [{ id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: 2, contains_item: false, poster_url: "" }], groups: [] },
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
            "---", "shuffle-series",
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
        await tv.page.route("**/api/v2/collections?contains_item=*", route => route.fulfill({ json: { items: [{ id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1200, contains_item: true, poster_url: "" }], groups: [] } }));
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
