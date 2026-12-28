import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProfileSectionSetting, SectionConfig, SectionOverride } from "../../src/contracts/v2/profileSections.ts";
import { layoutOverrides, makeCollectionRow, matchingCollectionRow, nextAppendPosition, pinnedCollectionRow, rowShuffleScope } from "../../src/ui/profileHomeLayout.ts";

// Ported from silo-apple b4da090b iosApp/Tests/ProfileHomeLayoutTests.swift.
function row(id: string, options: { readonly type?: string; readonly title?: string; readonly featured?: boolean; readonly itemLimit?: number; readonly hidden?: boolean; readonly isCustom?: boolean; readonly position?: number; readonly config?: SectionConfig } = {}): ProfileSectionSetting {
    const title = options.title ?? "Recently Added";
    const hidden = options.hidden ?? false;
    const isCustom = options.isCustom ?? false;
    return {
        id, sectionType: options.type ?? "recently_added", title, defaultTitle: title, featured: options.featured ?? false,
        itemLimit: options.itemLimit ?? 20, hidden, isCustom, customized: isCustom || hidden, position: options.position ?? 0, config: options.config,
    };
}

test("a row shuffles the visible Collection in its effective settings, personal first", () => {
    const config = { user_collection_id: "personal/+one", library_collection_id: "server/two" };
    const rows = [
        row("other", { type: "collection", config: { library_collection_id: "wrong" } }),
        row("mine", { type: "collection", config }),
        row("server", { type: "collection", config: { ...config, user_collection_id: "" } }),
        row("mixed-case", { type: "Collection", config: { library_collection_id: "Server/ABC" } }),
        row("hidden", { type: "collection", config, hidden: true }),
        row("malformed", { type: "collection", config: { user_collection_id: 1, library_collection_id: " " } }),
        row("ordinary", { config }),
        row("posters", { type: "collection_posters", config }),
    ];
    assert.deepEqual(rowShuffleScope("mine", rows), { kind: "user_collection", id: "personal/+one" });
    assert.deepEqual(rowShuffleScope("server", rows), { kind: "library_collection", id: "server/two" });
    assert.deepEqual(rowShuffleScope("mixed-case", rows), { kind: "library_collection", id: "Server/ABC" });
    for (const id of ["hidden", "malformed", "ordinary", "posters", "absent"]) assert.equal(rowShuffleScope(id, rows), undefined, id);
});

function override(id: string, sectionId: string, position: number | null, hidden: boolean, extra: Partial<SectionOverride> = {}): SectionOverride {
    return { id, sectionId, position, hidden, removed: false, sectionType: "", title: "", featured: null, itemLimit: null, isUserAdded: false, userSectionType: "", userTitle: "", ...extra };
}

function counter(): () => string {
    let count = 0;
    return () => `ovr-${++count}`;
}

const unused = (): string => assert.fail("no new id expected");

test("hiding an admin row on an unordered page writes visibility only", () => {
    const a = row("sec-a", { title: "Continue Watching", position: 0 });
    const b = row("sec-b", { position: 1 });
    assert.deepEqual(layoutOverrides([a, { ...b, hidden: true }], [a, b], [], () => "ovr-1"), [override("ovr-1", "sec-b", null, true)]);
});

test("showing a row again on an unordered page keeps its saved override and writes visibility only", () => {
    const a = row("sec-a", { position: 0 });
    const b = row("sec-b", { position: 1 });
    const saved = [override("ovr-a", "sec-a", null, true, { title: "Mine" })];
    assert.deepEqual(layoutOverrides([a, b], [{ ...a, hidden: true }, b], saved, unused), [override("ovr-a", "sec-a", null, false, { title: "Mine" })]);
});

test("reordering admin rows pins every position", () => {
    const a = row("sec-a", { position: 0 });
    const b = row("sec-b", { position: 1 });
    assert.deepEqual(layoutOverrides([b, a], [a, b], [], counter()), [override("ovr-1", "sec-b", 0, false), override("ovr-2", "sec-a", 1, false)]);
});

test("an added profile row keeps its featured flag, item limit and config without pinning the admin order", () => {
    const admin = row("sec-a", { position: 0 });
    const custom = row("custom-1", { type: "format_showcase", title: "Dolby Vision Picks", featured: true, itemLimit: 30, isCustom: true, position: 1, config: { format: "dolby_vision" } });
    assert.deepEqual(layoutOverrides([admin, custom], [admin], [], unused), [override("custom-1", "", 1, false, {
        featured: true, itemLimit: 30, isUserAdded: true, userSectionType: "format_showcase", userTitle: "Dolby Vision Picks", userConfig: { format: "dolby_vision" },
    })]);
});

test("removing a profile row drops its override while removed admin overrides are kept", () => {
    const admin = row("sec-a", { position: 0 });
    const custom = row("custom-1", { isCustom: true, position: 1 });
    const removed = override("ovr-removed", "sec-removed", null, false, { removed: true });
    const saved = [override("custom-1", "", 1, false, { isUserAdded: true, userSectionType: "hidden_gems", userTitle: "Hidden Gems" }), removed];
    assert.deepEqual(layoutOverrides([admin], [admin, custom], saved, unused), [removed]);
});

test("adding a profile row after a hidden admin row does not pin the admin order", () => {
    const a = row("sec-a", { position: 0 });
    const h = row("sec-h", { hidden: true, position: 1 });
    const b = row("sec-b", { position: 2 });
    const custom = row("custom-1", { isCustom: true, position: 3 });
    const result = layoutOverrides([a, h, b, custom], [a, h, b], [override("ovr-h", "sec-h", null, true)], unused);
    assert.deepEqual(result.map(entry => [entry.id, entry.sectionId, entry.position, entry.hidden]), [["ovr-h", "sec-h", null, true], ["custom-1", "", 3, false]]);
});

test("removing one profile row keeps the other's position between sparse admin rows", () => {
    const a = row("admin-a", { position: 0 });
    const x = row("custom-x", { isCustom: true, position: 1 });
    const b = row("admin-b", { position: 2 });
    const y = row("custom-y", { isCustom: true, position: 3 });
    const c = row("admin-c", { position: 4 });
    const savedY = override("custom-y", "", 3, false, { isUserAdded: true, userSectionType: "collection", userTitle: "Y" });
    const saved = [override("custom-x", "", 1, false, { isUserAdded: true, userSectionType: "collection", userTitle: "X" }), savedY];
    assert.deepEqual(layoutOverrides([a, b, y, c], [a, x, b, y, c], saved), [savedY]);
});

test("a row appended on sparse admin positions lands below every row", () => {
    const baseline = [row("admin-a", { position: 0 }), row("admin-b", { position: 10 }), row("admin-c", { position: 20 })];
    assert.equal(nextAppendPosition(baseline), 21);
    assert.equal(nextAppendPosition([]), 0);
    const x = row("custom-x", { isCustom: true, position: nextAppendPosition(baseline) });
    assert.deepEqual(layoutOverrides([...baseline, x], baseline, []).map(entry => [entry.id, entry.position]), [["custom-x", 21]]);
});

test("moving a new profile row above an admin row orders the page", () => {
    const a = row("admin-a", { position: 0 });
    const b = row("admin-b", { position: 10 });
    const x = row("custom-x", { isCustom: true, position: 11 });
    const result = layoutOverrides([a, x, b], [a, b], [], counter());
    assert.deepEqual(result.map(entry => [entry.sectionId === "" ? entry.id : entry.sectionId, entry.position]), [["admin-a", 0], ["custom-x", 1], ["admin-b", 2]]);
});

test("hiding an admin row keeps a saved profile row's position", () => {
    const adminA = row("sec-a", { position: 0 });
    const custom = row("ov-custom-1", { type: "collection", title: "My Picks", isCustom: true, position: 10, config: { user_collection_id: "col-1" } });
    const adminB = row("sec-b", { type: "trending", title: "Trending", position: 20 });
    const saved = [override("ov-custom-1", "", 10, false, { itemLimit: 20, isUserAdded: true, userSectionType: "collection", userTitle: "My Picks", userConfig: { user_collection_id: "col-1" } })];
    const result = layoutOverrides([{ ...adminA, hidden: true }, custom, adminB], [adminA, custom, adminB], saved, () => "new-ov");
    assert.deepEqual(result, [override("new-ov", "sec-a", null, true), saved[0]]);
});

test("a saved admin position already orders the page", () => {
    const a = row("sec-a", { position: 0 });
    const b = row("sec-b", { position: 1 });
    const result = layoutOverrides([a, { ...b, hidden: true }], [a, b], [override("ovr-a", "sec-a", 5, false)], counter());
    assert.deepEqual(result, [override("ovr-a", "sec-a", 0, false), override("ovr-1", "sec-b", 1, true)]);
});

test("the last of duplicate saved overrides for a section wins and the earlier one is dropped", () => {
    const a = row("sec-a", { position: 0 });
    const saved = [override("o-1", "sec-a", null, true), override("o-2", "sec-a", null, true, { title: "Mine" })];
    assert.deepEqual(layoutOverrides([a], [{ ...a, hidden: true }], saved, unused), [override("o-2", "sec-a", null, false, { title: "Mine" })]);
});

test("collection rows tell a personal collection from a server one, and pinned skips hidden rows", () => {
    const personal = makeCollectionRow({ id: "row-u", title: "My Sci-Fi", collectionId: "col-1", isUserCollection: true, position: 0, itemLimit: 25, featured: true });
    const server = { ...makeCollectionRow({ id: "row-l", title: "Marvel", collectionId: "col-1", isUserCollection: false, position: 1 }), hidden: true };
    const rows = [personal, server];
    assert.deepEqual(personal, {
        id: "row-u", sectionType: "collection", title: "My Sci-Fi", defaultTitle: "My Sci-Fi", featured: true, itemLimit: 25,
        hidden: false, isCustom: true, customized: true, position: 0, config: { user_collection_id: "col-1" },
    });
    assert.equal(server.itemLimit, 20);
    assert.equal(pinnedCollectionRow("col-1", true, rows)?.id, "row-u");
    assert.equal(pinnedCollectionRow("col-1", false, rows), undefined);
    assert.equal(matchingCollectionRow("col-1", false, rows)?.id, "row-l");
    assert.equal(matchingCollectionRow("col-2", true, rows), undefined);
});

test("a saved profile row without a position keeps its place on an unordered page", () => {
    const custom = row("c", { isCustom: true, position: 7 });
    const saved = [override("c", "", null, false, { isUserAdded: true, userSectionType: "recently_added" })];
    const result = layoutOverrides([{ ...custom, hidden: true }], [custom], saved, unused);
    assert.deepEqual(result.map(entry => [entry.id, entry.position, entry.hidden]), [["c", 7, true]]);
});

test("a saved override with an empty id is given a new one", () => {
    const a = row("sec-a", { position: 0 });
    const result = layoutOverrides([a], [{ ...a, hidden: true }], [override("", "sec-a", null, true)], () => "N");
    assert.deepEqual(result, [override("N", "sec-a", null, false)]);
});

test("new rows in falling position order count as the profile ordering the page", () => {
    const a = row("sec-a", { position: 0 });
    const falling = layoutOverrides([a, row("n1", { isCustom: true, position: 5 }), row("n2", { isCustom: true, position: 3 })], [a], [], () => "N");
    assert.deepEqual(falling.map(entry => [entry.id, entry.position]), [["N", 0], ["n1", 1], ["n2", 2]]);
    const rising = layoutOverrides([a, row("n1", { isCustom: true, position: 5 }), row("n2", { isCustom: true, position: 6 })], [a], [], unused);
    assert.deepEqual(rising.map(entry => [entry.id, entry.position]), [["n1", 5], ["n2", 6]]);
});

test("an empty collection id matches no row", () => {
    const blank = makeCollectionRow({ id: "row-b", title: "Blank", collectionId: "", isUserCollection: true, position: 0 });
    assert.equal(matchingCollectionRow("", true, [blank]), undefined);
});
