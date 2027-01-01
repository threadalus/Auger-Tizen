import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem, type Reply } from "../native/support/fakeSilo.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

function settingsBody(): unknown {
    const row = (id: string, title: string, position: number, extra: Record<string, unknown> = {}) => ({
        id, section_type: id, title, default_title: title, featured: false, item_limit: 20, hidden: false, is_custom: false, customized: false, position, ...extra,
    });
    return { items: [
        row("continue_watching", "Continue Watching", 0),
        row("books", "Books for you", 1),
        row("recently_added", "Recently Added", 2),
        row("trending", "Trending", 3, { hidden: true, customized: true }),
        row("mine", "My Picks", 4, { section_type: "collection", is_custom: true, customized: true, config: { user_collection_id: "col-1" } }),
    ] };
}

const SAVED = { items: [
    { id: "ovr-trending", section_id: "trending", position: null, hidden: true, removed: false, section_type: "", title: "", featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "" },
    { id: "mine", section_id: "", position: 4, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: 20, is_user_added: true, user_section_type: "collection", user_title: "My Picks", user_config: { user_collection_id: "col-1" } },
] };

interface Sections { settingsReply: () => Reply; putReply: () => Reply; readonly puts: { readonly path: string; readonly body: unknown }[]; readonly deletes: string[] }

const SCOPE = /^\?scope=(home|library&library_id=\d+)$/;

async function setup(withSettings?: (settings: FakeSettings) => void): Promise<{ tv: Tv; sections: Sections }> {
    const tv = await openTv(browser, { app: "browse" });
    tv.fake.catalog = new FakeCatalog();
    if (withSettings !== undefined) withSettings(new FakeSettings(tv.fake));
    const sections: Sections = { settingsReply: () => ({ status: 200, body: settingsBody() }), putReply: () => ({ status: 204 }), puts: [], deletes: [] };
    tv.fake.extraRoutes.push((method, path, _headers, body) => {
        const [route, query = ""] = path.split(/(?=\?)/);
        if (method === "GET" && path === "/sections/recipes") return { status: 200, body: fixture("list_section_recipes_ok") };
        if (method === "GET" && path === "/collections") return { status: 200, body: fixture("list_collections_ok") };
        if (!SCOPE.test(query)) return undefined;
        if (method === "DELETE" && route === "/profile/sections") { sections.deletes.push(path); return { status: 204 }; }
        if (method === "GET" && route === "/profile/sections/settings") return sections.settingsReply();
        if (method === "GET" && route === "/profile/sections") return { status: 200, body: SAVED };
        if (method === "PUT" && route === "/profile/sections") { sections.puts.push({ path, body }); return sections.putReply(); }
        return undefined;
    });
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in", "sign in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(() => window.browseHarness.mount(true));
    await tv.page.locator('[data-view="home"] [data-focus]').first().waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "Home settled");
    return { tv, sections };
}

/** `settingsLoaded`: wait for Settings' own read to finish (its Title Art row draws only then), as Home Options use that read. */
async function openEditor(tv: Tv, page = "home", settingsLoaded = false): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="appearance"]').click();
    if (settingsLoaded) await tv.page.getByRole("switch", { name: "Show Title Art", exact: true }).waitFor();
    const entry = tv.page.locator(`[data-focus="customize-rows:${page}"]`);
    await entry.waitFor();
    await entry.focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator(".rows-editor").waitFor();
}

const focusedKey = (tv: Tv): Promise<string | null> => tv.page.evaluate(() => document.activeElement?.getAttribute("data-focus") ?? null);

/** Down past the last visible row into the footer, then Right to the pill. Home's footer: Add Row, Hidden Rows (1), Home Options, Done. */
async function footer(tv: Tv, pill: "add-row" | "options" | "done"): Promise<void> {
    for (let step = 0; step < 4; step++) await tv.page.keyboard.press("ArrowDown");
    for (let step = 0; step < { "add-row": 0, options: 2, done: 3 }[pill]; step++) await tv.page.keyboard.press("ArrowRight");
    assert.equal(await focusedKey(tv), pill);
}

const added = (body: unknown): unknown[] => (body as { overrides: { is_user_added: boolean; section_id?: string; id: string }[] }).overrides.filter(entry => entry.is_user_added && entry.id !== "mine");
const rowTitles = (tv: Tv): Promise<string[]> => tv.page.locator(".rows-editor-row .rows-editor-row-title").allTextContents();
const positions = (body: unknown): [string, unknown, unknown][] =>
    (body as { overrides: { id: string; section_id?: string; position: unknown; hidden: unknown }[] }).overrides.map(entry => [entry.section_id ?? entry.id, entry.position, entry.hidden]);

test("Appearance offers Customize Rows for Home and each visible library, and the editor lists Home's rows with artwork", async () => {
    const { tv } = await setup();
    try {
        const capabilities = (): number => tv.fake.paths().filter(path => path === "GET /settings/contract/capabilities").length;
        const beforeSettings = capabilities();
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.page.locator('[data-focus="appearance"]').click();
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        const group = await tv.page.locator('[data-focus^="customize-rows:"]').evaluateAll(nodes => nodes.map(node => [node.getAttribute("data-focus"), node.querySelector(".settings-row-title")?.textContent, node.querySelector(".settings-row-value")?.textContent]));
        assert.deepEqual(group, [
            ["customize-rows:home", "Home screen", "Customize rows"],
            ["customize-rows:12", "Movies", "Customize rows"],
            ["customize-rows:13", "Shows", "Customize rows"],
        ], "neither the hidden Archive library nor, with audiobooks hidden, the Audiobooks library is offered");
        assert.equal(await tv.page.locator(".settings-section-header", { hasText: "HOME" }).count(), 1);
        // Settings checks capabilities, then refreshes the app language with a second check.
        await tv.eventually(async () => capabilities() === beforeSettings + 2 && tv.pendingReplies === 0, "Settings and app language loaded");
        const before = tv.fake.requests.length;
        await tv.page.locator('[data-focus="customize-rows:home"]').focus();
        assert.equal(tv.fake.requests.length, before, "focus reads nothing");
        assert.equal(await tv.page.locator(".settings-help-text").textContent(), "Reorder, hide, and add rows on Home and library pages.");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator(".rows-editor-row").first().waitFor();
        assert.equal(await tv.page.locator(".rows-editor-title").textContent(), "Customize Home");
        assert.deepEqual(await rowTitles(tv), ["Continue Watching", "Books for you", "Recently Added", "My Picks"]);
        assert.equal(await focusedKey(tv), "continue_watching");
        assert.ok(await tv.page.locator('.rows-editor-row[data-focus="recently_added"] .rows-editor-poster').count() > 0, "a row with cached cards shows posters");
        assert.equal(await tv.page.locator('.rows-editor-row[data-focus="mine"] .rows-editor-filmstrip.is-empty').count(), 1, "a row with nothing cached shows its symbol");
        assert.deepEqual(await tv.page.locator(".rows-editor-row .rows-editor-badge").allTextContents(), ["Server", "Server", "Server", "Yours"]);
        assert.deepEqual(await tv.page.locator(".rows-editor-pill").allTextContents(), ["Add Row", "Hidden Rows (1)", "Home Options", "Done"]);
        assert.equal(await tv.page.locator(".browse.settings").isHidden(), true, "the editor is an opaque page over Settings");
        assert.equal(await tv.page.locator(".rows-editor-page").getAttribute("dir"), null, "the editor follows the page direction, so Arabic mirrors it");
        for (let step = 0; step < 4; step++) await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "add-row");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await focusedKey(tv), "hidden-rows");
        await tv.page.keyboard.press("Enter");
        assert.equal(await focusedKey(tv), "trending");
        assert.equal(await tv.page.locator(".rows-editor-hidden-header").textContent(), "Hidden Rows (1)");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.equal(await focusedKey(tv), "customize-rows:home");
        assert.equal(await tv.page.locator(".rows-editor").count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a grabbed row moves with Up and Down and saves on drop; Done waits for the save, then Home reads its rows again", async () => {
    const { tv, sections } = await setup();
    try {
        await openEditor(tv);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.locator(".rows-editor-row.is-grabbed").getAttribute("data-focus"), "continue_watching");
        assert.equal(await tv.page.locator(".rows-editor-title").textContent(), "Reorder Continue Watching");
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("ArrowDown");
        assert.deepEqual(await rowTitles(tv), ["Books for you", "Recently Added", "Continue Watching", "My Picks"]);
        assert.equal(sections.puts.length, 0, "nothing saves while the row moves");
        await tv.page.keyboard.press("ArrowUp");
        const hold = tv.fake.hold("/profile/sections");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 1, "drop saves");
        assert.deepEqual(positions(sections.puts[0]?.body), [["books", 0, false], ["continue_watching", 1, false], ["recently_added", 2, false], ["trending", 3, true], ["mine", 4, false]]);
        assert.equal(await focusedKey(tv), "continue_watching");
        await tv.page.locator(".rows-editor-saving").waitFor();
        await footer(tv, "done");
        await tv.page.keyboard.press("Enter");
        await tv.jump(500);
        assert.equal(await tv.page.locator(".rows-editor").count(), 1, "still open while the save is out");
        hold.release();
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.equal(await focusedKey(tv), "customize-rows:home");
        const reads = () => tv.fake.requests.filter(request => request.path.startsWith("/home/sections")).length;
        const before = reads();
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await tv.eventually(async () => reads() > before, "Home rereads its rows");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Play/Pause opens Row Options with focus; a refused hide restores the rows and shows the error, keeping a grab where it was slid", async () => {
    const { tv, sections } = await setup();
    try {
        sections.putReply = () => problem(403, "permission_denied", "This profile cannot change its rows");
        await openEditor(tv);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("MediaPlayPause");
        const panel = tv.page.locator(".rows-editor-options-panel");
        await panel.waitFor();
        assert.deepEqual(await panel.locator(".browse-button").allTextContents(), ["Hide Row", "Move to Top", "Move to Bottom"]);
        assert.equal(await focusedKey(tv), "toggle-visibility");
        assert.equal(await tv.page.locator(".rows-editor-page").getAttribute("aria-hidden"), "true");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "move-top");
        await tv.remote(10009);
        await panel.waitFor({ state: "detached" });
        assert.equal(await focusedKey(tv), "books", "closing returns focus to the row");
        await tv.page.keyboard.press("MediaPlayPause");
        await panel.waitFor();
        const hold = tv.fake.hold("/profile/sections");
        await tv.page.keyboard.press("Enter");
        await panel.waitFor({ state: "detached" });
        await tv.eventually(async () => sections.puts.length === 1, "hide saves");
        assert.equal(await focusedKey(tv), "continue_watching");
        await tv.page.keyboard.press("Enter");
        await tv.page.keyboard.press("ArrowDown");
        assert.deepEqual(await rowTitles(tv), ["Recently Added", "Continue Watching", "My Picks"]);
        hold.release();
        await tv.page.locator(".rows-editor-error").waitFor();
        assert.equal(await tv.page.locator(".rows-editor-error").textContent(), "You don't have permission to do this. Ask your server admin if you need access.");
        assert.deepEqual(await rowTitles(tv), ["Books for you", "Recently Added", "Continue Watching", "My Picks"], "the grab stays below Recently Added, where it was slid, over the restored rows");
        assert.equal(await tv.page.locator(".rows-editor-row.is-grabbed").getAttribute("data-focus"), "continue_watching");
        assert.equal(await focusedKey(tv), "continue_watching");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 2, "drop saves");
        assert.deepEqual(positions(sections.puts[1]?.body), [["books", 0, false], ["recently_added", 1, false], ["continue_watching", 2, false], ["trending", 3, true], ["mine", 4, false]]);
        await tv.eventually(async () => (await rowTitles(tv))[0] === "Continue Watching", "the refused drop is undone");
        assert.deepEqual(await rowTitles(tv), ["Continue Watching", "Books for you", "Recently Added", "My Picks"], "the refused hide is undone");
        await footer(tv, "done");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.pendingReplies === 0, "settled");
        assert.equal(await tv.page.locator(".rows-editor").count(), 1);
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Done and Back keep a newer edit through a pending and failed reload, then Retry saves it once", async () => {
    const { tv, sections } = await setup();
    try {
        await openEditor(tv);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        const layoutReads = () => tv.fake.paths().filter(path => path === "GET /profile/sections/settings?scope=home").length;
        const save = tv.fake.hold("/profile/sections");
        sections.putReply = () => ({ status: 200, text: "{" });
        const hide = async () => {
            await tv.page.keyboard.press("MediaPlayPause");
            await tv.page.keyboard.press("Enter");
        };
        await hide();
        await tv.eventually(async () => sections.puts.length === 1, "first hide sent");
        assert.equal(await focusedKey(tv), "books");
        await hide();
        assert.deepEqual(await rowTitles(tv), ["Recently Added", "My Picks"]);
        const reload = tv.fake.hold("/profile/sections/settings");
        sections.settingsReply = () => problem(500, "internal", "Unavailable");
        save.release();
        await tv.eventually(async () => layoutReads() === 2 && tv.fake.heldReplies === 1, "reload held");
        const tryLeaving = async () => {
            await tv.page.locator('.rows-editor [data-focus="done"]').click();
            await tv.page.keyboard.press("Enter");
            await tv.remote(10009);
            assert.equal(await tv.page.locator(".rows-editor").count(), 1);
            assert.equal(layoutReads(), 2);
            assert.equal(sections.puts.length, 1);
        };
        await tryLeaving();
        reload.release();
        await tv.page.locator(".rows-editor-failed").waitFor();
        assert.equal(await focusedKey(tv), "retry");
        await tryLeaving();
        sections.settingsReply = () => ({ status: 200, body: settingsBody() });
        sections.putReply = () => ({ status: 204 });
        await tv.page.locator('.rows-editor [data-focus="retry"]').click();
        await tv.eventually(async () => sections.puts.length === 2 && !tv.pendingReplies, "replayed hide saved");
        assert.deepEqual(positions(sections.puts[1]?.body), [["books", null, true], ["trending", null, true], ["mine", 4, false]]);
        assert.deepEqual(await rowTitles(tv), ["Continue Watching", "Recently Added", "My Picks"]);
        await tv.page.locator('[data-focus="done"]').click();
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.equal(layoutReads(), 3);
        assert.equal(tv.fake.paths().filter(path => path === "GET /profile/sections?scope=home").length, 3);
        assert.equal(sections.puts.length, 2);
    } finally { await tv.page.context().close(); }
});

for (const panel of ["options", "next-up-mode", "reset"]) test(`a failed reload dismisses ${panel} and keeps the earlier save error separate`, async () => {
    const { tv, sections } = await setup(settings => { settings.homeOptionRows = true; });
    try {
        await openEditor(tv, "home", true);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        const save = tv.fake.hold("/profile/sections");
        sections.putReply = () => ({ status: 200, text: "{" });
        await tv.page.keyboard.press("MediaPlayPause");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 1, "save held");
        await tv.page.locator('[data-focus="options"]').click();
        if (panel !== "options") await tv.page.locator(`[data-focus="${panel}"]`).click();
        assert.equal(await focusedKey(tv), panel === "options" ? "next-up-mode" : panel === "reset" ? "confirm-reset" : "nextup:combined");
        sections.settingsReply = () => problem(500, "internal", "Unavailable");
        save.release();
        await tv.page.locator(".rows-editor-failed").waitFor();
        assert.equal(await tv.page.locator(".rows-editor-options-panel").count(), 0);
        assert.equal(await focusedKey(tv), "retry");
        const message = "The server ran into a problem. Try again in a moment.";
        assert.equal(await tv.page.getByText(message, { exact: true }).count(), 1);
        const saveError = tv.page.locator(".rows-editor-error");
        assert.equal(await saveError.textContent(), "The server response was in an unexpected format.");
        sections.settingsReply = () => ({ status: 200, body: settingsBody() });
        await tv.page.keyboard.press("Enter");
        await tv.page.locator(".rows-editor-row").first().waitFor();
        assert.equal(await tv.page.getByText(message, { exact: true }).count(), 0);
        assert.equal(await saveError.textContent(), "The server response was in an unexpected format.");
        assert.equal(sections.puts.length, 1);
    } finally { await tv.page.context().close(); }
});

test("a failed load shows the error with Retry and Done, and Retry loads the rows", async () => {
    const { tv, sections } = await setup();
    try {
        sections.settingsReply = () => problem(500, "internal", "Rows are unavailable");
        await openEditor(tv);
        await tv.page.locator(".rows-editor-failed").waitFor();
        assert.equal(await tv.page.locator(".rows-editor-failed p").textContent(), "The server ran into a problem. Try again in a moment.");
        assert.deepEqual(await tv.page.locator(".rows-editor-pill").allTextContents(), ["Retry", "Done"]);
        assert.equal(await focusedKey(tv), "retry");
        sections.settingsReply = () => ({ status: 200, body: settingsBody() });
        await tv.page.keyboard.press("Enter");
        await tv.page.locator(".rows-editor-row").first().waitFor();
        assert.equal(await focusedKey(tv), "continue_watching");
        assert.equal(await tv.page.locator(".rows-editor-error").count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a library's editor reads and saves that library's rows only, and returns to its Settings row", async () => {
    const { tv, sections } = await setup();
    try {
        const before = tv.fake.requests.length;
        await openEditor(tv, "12");
        await tv.page.locator(".rows-editor-row").first().waitFor();
        assert.equal(await tv.page.locator(".rows-editor-title").textContent(), "Customize Movies");
        const reads = tv.fake.requests.slice(before).map(request => request.path).filter(path => path.startsWith("/profile/sections"));
        assert.deepEqual(reads.sort(), ["/profile/sections/settings?scope=library&library_id=12", "/profile/sections?scope=library&library_id=12"]);
        await tv.page.keyboard.press("MediaPlayPause");
        await tv.page.locator(".rows-editor-options-panel").waitFor();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 1, "hide saves");
        assert.equal(sections.puts[0]?.path, "/profile/sections?scope=library&library_id=12");
        assert.deepEqual(positions(sections.puts[0]?.body).find(([id]) => id === "continue_watching"), ["continue_watching", null, true]);
        await tv.eventually(async () => tv.pendingReplies === 0, "settled");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="customize-rows:12"]').waitFor();
        assert.equal(await focusedKey(tv), "customize-rows:12");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Add Row adds a row from each source, each saved at once, and Back returns focus to Add Row", async () => {
    const { tv, sections } = await setup();
    try {
        await openEditor(tv);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await footer(tv, "add-row");
        await tv.page.keyboard.press("Enter");
        const modal = tv.page.locator(".rows-editor-add");
        await modal.waitFor();
        assert.equal(await focusedKey(tv), "recipes", "the modal takes focus on its first tab");
        assert.equal(await tv.page.locator(".rows-editor-page").count(), 0, "a full-screen cover");
        assert.deepEqual(await modal.locator(".rows-editor-add-tab").allTextContents(), ["Rows", "Your Collections", "Server Collections"]);
        await modal.locator('[data-focus="cozy"]').waitFor();
        assert.deepEqual(await modal.locator(".rows-editor-add-group-title").allTextContents(), ["Moods & Discovery"]);
        assert.deepEqual(await modal.locator(".rows-editor-add-card-title").allTextContents(), ["Cozy night in", "Bare"]);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "cozy");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 1, "the recipe saves");
        const [cozy] = added(sections.puts[0]?.body) as { id: string }[];
        assert.ok(cozy !== undefined);
        assert.deepEqual(added(sections.puts[0]?.body), [{ id: cozy.id, position: 5, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: 20, is_user_added: true, user_section_type: "mood", user_title: "Cozy night in", user_config: { genres: ["comedy"], mood: "cozy" } }]);
        await modal.locator('.rows-editor-add-card.is-added[data-focus="cozy"]').waitFor();
        assert.equal(await focusedKey(tv), "cozy", "focus stays on the added card");

        await tv.page.keyboard.press("ArrowUp");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await focusedKey(tv), "personal");
        await tv.page.keyboard.press("Enter");
        await modal.locator('[data-focus="user:c1"]').waitFor();
        assert.equal(await focusedKey(tv), "personal", "a tab keeps focus when chosen");
        assert.equal(await modal.locator('[data-focus="personal"]').getAttribute("aria-pressed"), "true");
        assert.deepEqual(await modal.locator(".rows-editor-add-card-title").allTextContents(), ["Rainy days", "Family night"]);
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "user:c1");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 2, "the personal collection saves");
        assert.deepEqual(added(sections.puts[1]?.body).map(entry => (entry as { user_config: unknown }).user_config), [{ genres: ["comedy"], mood: "cozy" }, { user_collection_id: "c1" }]);

        await tv.page.keyboard.press("ArrowUp");
        await tv.page.keyboard.press("ArrowRight");
        await tv.page.keyboard.press("Enter");
        assert.equal(await focusedKey(tv), "server");
        await modal.locator('[data-focus="lib:highlights"]').waitFor();
        assert.match(await modal.locator('[data-focus="lib:highlights"] .rows-editor-add-card-subtitle').textContent() ?? "", /^Movies · \d+ items$/);
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => sections.puts.length === 3, "the server collection saves");
        assert.deepEqual(added(sections.puts[2]?.body).map(entry => { const { user_title, user_config, position } = entry as { user_title: string; user_config: unknown; position: number }; return [user_title, user_config, position]; }), [
            ["Cozy night in", { genres: ["comedy"], mood: "cozy" }, 5], ["Rainy days", { user_collection_id: "c1" }, 6], ["Library Highlights", { library_collection_id: "highlights" }, 7],
        ]);
        await tv.eventually(async () => tv.pendingReplies === 0, "saves settled");

        await tv.remote(10009);
        await modal.waitFor({ state: "detached" });
        assert.equal(await focusedKey(tv), "add-row", "closing returns focus to Add Row");
        assert.deepEqual(await rowTitles(tv), ["Continue Watching", "Books for you", "Recently Added", "My Picks", "Cozy night in", "Rainy days", "Library Highlights"]);
        assert.deepEqual(await tv.page.locator('.rows-editor-row[data-focus="' + cozy.id + '"] .rows-editor-badge').allTextContents(), ["Yours"]);
        for (let step = 0; step < 3; step++) await tv.page.keyboard.press("ArrowRight");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Home Options read the profile's settings, write each change at the profile scope, and return focus to Options", async () => {
    let settings: FakeSettings | undefined;
    const { tv } = await setup(fake => { fake.homeOptionRows = true; settings = fake; });
    try {
        assert.ok(settings !== undefined);
        await openEditor(tv, "home", true);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await footer(tv, "options");
        await tv.page.keyboard.press("Enter");
        const panel = tv.page.locator(".rows-editor-options-panel");
        await panel.waitFor();
        assert.equal(await panel.locator(".browse-section-title").textContent(), "OPTIONS");
        assert.deepEqual(await panel.locator(".details-option-title").allTextContents(), ["Next Up Mode", "New Releases First", "Hide Watched Items", "Reset to Server Default"]);
        assert.deepEqual(await panel.locator(".details-option-subtext").allTextContents(), ["With Continue Watching", "Off", "Off", "Removes your custom order, hidden rows, and pinned rows for this page."]);
        assert.equal(await focusedKey(tv), "next-up-mode");
        const writes = (): [string, unknown][] => tv.fake.requests.filter(request => request.method === "PUT" && request.path.startsWith("/settings/values/")).map(request => [request.path, request.body]);

        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await panel.locator(".browse-section-title").textContent(), "NEXT UP MODE");
        assert.equal(await focusedKey(tv), "nextup:combined", "the submenu opens on the chosen mode");
        await tv.page.keyboard.press("ArrowLeft");
        assert.equal(await focusedKey(tv), "next-up-mode", "Left leaves the submenu onto its row");
        await tv.page.keyboard.press("Enter");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "nextup:separate");
        await tv.page.keyboard.press("Enter");
        await panel.waitFor({ state: "detached" });
        assert.equal(await focusedKey(tv), "options", "choosing a mode closes Options onto their pill");
        await tv.eventually(async () => writes().length === 1, "the mode saves");
        assert.deepEqual(writes(), [["/settings/values/ui.next_up_mode?scope=profile", { value: "separate" }]]);
        // Settings confirms a write by reading it back, and its rows (these too) wait for that.
        const confirmed = async (key: string): Promise<boolean> => tv.pendingReplies === 0 && tv.fake.requests.at(-1)?.path === `/settings/values/effective?keys=${key}`;
        await tv.eventually(() => confirmed("ui.next_up_mode"), "the mode is confirmed");

        await tv.page.keyboard.press("Enter");
        await panel.waitFor();
        await tv.eventually(async () => await panel.locator('[data-focus="next-up-mode"] .details-option-subtext').textContent() === "Separate Row", "Options show the mode the server confirmed");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "new-releases-first");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await panel.locator('[data-focus="new-releases-first"]').getAttribute("aria-checked") === "true", "New Releases First turns on");
        assert.equal(await focusedKey(tv), "new-releases-first", "a switch keeps Options open on it");
        await tv.eventually(() => confirmed("ui.next_up_new_releases_first"), "New Releases First is confirmed");
        await tv.page.keyboard.press("ArrowDown");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await panel.locator('[data-focus="hide-watched"] .details-option-subtext').textContent() === "On", "Hide Watched Items turns on");
        assert.deepEqual(writes().slice(1), [["/settings/values/ui.next_up_new_releases_first?scope=profile", { value: true }], ["/settings/values/home.hide_watched_items?scope=profile", { value: true }]]);
        assert.deepEqual([...settings.profile()].filter(([key]) => !key.startsWith("ui.disabled")), [["ui.next_up_mode", "separate"], ["ui.next_up_new_releases_first", true], ["home.hide_watched_items", true]]);
        await tv.remote(10009);
        await panel.waitFor({ state: "detached" });
        assert.equal(await focusedKey(tv), "options");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await focusedKey(tv), "done");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        const reads = () => tv.fake.requests.filter(request => request.path.startsWith("/home/sections")).length;
        const before = reads();
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
        await tv.eventually(async () => reads() > before, "Home reads its rows again after a Home Options change");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Options opened while a Home Options write is out open on Next Up Mode, and their rows stay focusable as Settings rows do", async () => {
    const { tv } = await setup(fake => { fake.homeOptionRows = true; });
    try {
        await openEditor(tv, "home", true);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await footer(tv, "options");
        await tv.page.keyboard.press("Enter");
        const panel = tv.page.locator(".rows-editor-options-panel");
        await panel.waitFor();
        await tv.page.keyboard.press("ArrowRight");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "nextup:separate");
        const write = tv.fake.hold("/settings/values/ui.next_up_mode");
        await tv.page.keyboard.press("Enter");
        await panel.waitFor({ state: "detached" });
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "PUT" && request.path.startsWith("/settings/values/ui.next_up_mode")), "the mode write is out");
        await tv.page.keyboard.press("Enter");
        await panel.waitFor();
        assert.equal(await focusedKey(tv), "next-up-mode", "opening while the write is out does not skip to Reset");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await focusedKey(tv), "new-releases-first", "rows ignore presses while saving, but focus still moves");
        write.release();
        await tv.eventually(async () => await panel.locator('[data-focus="next-up-mode"] .details-option-subtext').textContent() === "Separate Row", "the write lands");
        assert.equal(await focusedKey(tv), "new-releases-first");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Reset to Server Default asks first, deletes the page's overrides and reads its rows again; Options rows the profile cannot edit are dimmed", async () => {
    const { tv, sections } = await setup(() => undefined);
    try {
        await openEditor(tv, "home", true);
        await tv.page.locator(".rows-editor-row").first().waitFor();
        await footer(tv, "options");
        await tv.page.keyboard.press("Enter");
        const panel = tv.page.locator(".rows-editor-options-panel");
        await panel.waitFor();
        assert.deepEqual(await panel.locator(".browse-button").evaluateAll(nodes => nodes.map(node => [node.getAttribute("data-focus"), node.getAttribute("aria-disabled")])),
            [["next-up-mode", "true"], ["new-releases-first", "true"], ["hide-watched", "true"], ["reset", null]], "a server without the keys leaves them dimmed");
        assert.equal(await focusedKey(tv), "reset");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await panel.locator(".browse-section-title").textContent(), "RESET TO SERVER DEFAULT");
        assert.equal(await focusedKey(tv), "confirm-reset");
        assert.deepEqual(await panel.locator(".details-option-title, .details-option-subtext").allTextContents(), ["Reset Layout", "This restores the server’s default rows and order for your profile."]);
        await tv.remote(10009);
        assert.equal(await focusedKey(tv), "reset", "Back returns to the row that asked");
        assert.equal(sections.deletes.length, 0);
        await tv.page.keyboard.press("Enter");
        assert.equal(await focusedKey(tv), "confirm-reset");
        sections.settingsReply = () => ({ status: 200, body: { items: (settingsBody() as { items: { id: string }[] }).items.filter(row => row.id !== "mine").map(row => ({ ...row, hidden: false, customized: false })) } });
        await tv.page.keyboard.press("Enter");
        await panel.waitFor({ state: "detached" });
        await tv.eventually(async () => sections.deletes.length === 1, "the reset is sent");
        assert.deepEqual(sections.deletes, ["/profile/sections?scope=home"]);
        await tv.eventually(async () => (await rowTitles(tv)).includes("Trending"), "the rows are read again");
        assert.deepEqual(await rowTitles(tv), ["Continue Watching", "Books for you", "Recently Added", "Trending"]);
        assert.deepEqual(await tv.page.locator(".rows-editor-pill").allTextContents(), ["Add Row", "Home Options", "Done"]);
        assert.equal(await focusedKey(tv), "options", "focus returns to Options");
        assert.equal(sections.puts.length, 0, "a reset sends no layout");
        await tv.page.keyboard.press("ArrowRight");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="customize-rows:home"]').waitFor();
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a library's Options offer only Reset", async () => {
    const { tv } = await setup();
    try {
        await openEditor(tv, "12");
        await tv.page.locator(".rows-editor-row").first().waitFor();
        assert.deepEqual(await tv.page.locator(".rows-editor-pill").allTextContents(), ["Add Row", "Hidden Rows (1)", "Options", "Done"]);
        await footer(tv, "options");
        await tv.page.keyboard.press("Enter");
        const panel = tv.page.locator(".rows-editor-options-panel");
        await panel.waitFor();
        assert.deepEqual(await panel.locator(".details-option-title").allTextContents(), ["Reset to Server Default"]);
        assert.equal(await focusedKey(tv), "reset");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
