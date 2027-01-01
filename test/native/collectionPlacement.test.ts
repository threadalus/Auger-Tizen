import assert from "node:assert/strict";
import { test } from "node:test";
import { HOME_SCOPE, type ProfileSectionsScope } from "../../src/contracts/v2/profileSections.ts";
import { CollectionPlacement, type CollectionPageSource } from "../../src/ui/collectionPlacement.ts";
import { connected, signIn } from "./support/harness.ts";
import { problem } from "./support/fakeSilo.ts";

const HOME = "/profile/sections/settings?scope=home";
const OVERRIDES = "/profile/sections?scope=home";
const EDITOR = "/collections/mine";
const CAPS = "/collections/capabilities";
const personal = { id: "mine", title: "Sunday", personal: true, libraryId: "" };
const editor = { id: "mine", name: "Weekend", description: "Films to revisit", creator_profile_id: "p-owner", is_shared: false };
const capabilities = { status: 200, body: { allowed: true, state: "available", login_sharing: true } };
const items = (...rows: object[]) => ({ status: 200, body: { items: rows } });
const row = { id: "original", section_type: "collection", title: "Weekend", default_title: "", featured: false,
    item_limit: 20, is_custom: false, customized: false, position: 6, hidden: false, config: { user_collection_id: "mine" } };

async function setup(source: CollectionPageSource = personal) {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list()).find(profile => profile.id === "p-owner")!);
    const changes: (ProfileSectionsScope | undefined)[] = [];
    const focus: ("menu" | "more" | undefined)[] = [];
    const model = new CollectionPlacement(h.core.session, source, () => [
        { id: "2", name: "Shows", type: "series", sortOrder: 0 },
        { id: "1", name: "Movies", type: "movies", sortOrder: 1 },
        { id: "3", name: "Books", type: "audiobooks", sortOrder: 2 },
        { id: "4", name: "Archive", type: "mixed", sortOrder: 3 },
    ], target => focus.push(target), scope => changes.push(scope));
    h.fake.requests.length = 0;
    return { ...h, model, changes, focus };
}

test("the creator sees confirmed Home and sharing, then only video libraries on opening More", async () => {
    const { fake, model, changes } = await setup();
    fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } },
        { status: 200, body: { ...editor, is_shared: true }, headers: { ETag: '"v2"' } });
    fake.script(CAPS, capabilities);
    fake.script(HOME, items(row));
    for (const id of ["1", "2", "4"]) fake.script("/profile/sections/settings?scope=library&library_id=" + id, items());
    await model.load();
    assert.equal(model.details?.description, "Films to revisit");
    assert.equal(model.home, true);
    assert.equal(model.shared, false);
    assert.deepEqual(fake.requests.map(r => r.path).sort(), [HOME, CAPS, EDITOR].sort());
    await model.open();
    assert.deepEqual(model.libraries.map(l => l.name), ["Shows", "Movies", "Archive"]);
    assert.equal(fake.requests.length, 6);
    assert.ok(fake.requests.every(r => r.headers["x-profile-id"] === "p-owner"));
    const write = model.toggle({ kind: "share" });
    assert.equal(model.shared, false);
    await model.toggle({ kind: "share" });
    await write;
    assert.equal(model.shared, true);
    assert.deepEqual(fake.requests.filter(r => r.method === "PATCH").map(r => [r.body, r.headers["if-match"]]), [[{ is_shared: true }, '"v1"']]);
    assert.deepEqual(changes, [undefined]);
});

test("curated placement reuses the opening tab and reads the source library first, then only allowed siblings", async () => {
    const { fake, model } = await setup({ ...personal, libraryId: "1", personal: false, curated: {
        id: "mine", title: "Weekend", posterUrl: "", itemCount: 1, posterIsCollage: false, collectionType: "manual",
        libraryId: "1", libraryIds: ["2", "1"], groupId: null, description: "Festival", backdropUrl: "/art",
    } });
    fake.script(HOME, items(row));
    for (const id of ["1", "2"]) fake.script("/profile/sections/settings?scope=library&library_id=" + id, items());
    await model.load();
    assert.equal(model.home, false, "a personal collection with the same id is not a match");
    assert.deepEqual(fake.requests.map(r => r.path), [HOME]);
    await model.open();
    assert.deepEqual(model.libraries.map(l => l.id), ["1", "2"]);
    model.close();
    await model.open();
    assert.equal(fake.requests.length, 3);
    assert.equal(model.details?.description, "Festival");
    assert.equal(model.shared, undefined);
});

test("a library's personal card loads only details, and a missing curated record keeps the opener's artwork", async () => {
    const personalTab = await setup({ ...personal, libraryId: "1" });
    personalTab.fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } });
    await personalTab.model.load();
    assert.equal(personalTab.model.offersMore, false);
    assert.equal(personalTab.model.details?.description, editor.description);
    assert.deepEqual(personalTab.fake.requests.map(r => r.path), [EDITOR]);
    const { fake, model } = await setup({ ...personal, libraryId: "1", personal: false, opener: { backdropUrl: "/card" } });
    await model.load();
    assert.equal(model.details?.backdropUrl, "/card");
    assert.equal(model.offersMore, true);
    assert.equal(model.home, undefined);
    assert.deepEqual(fake.requests.map(r => r.path).sort(), [HOME, "/library/1/collections"].sort());
});

test("sharing requires both the active creator and a strong editor version, even for an admin", async () => {
    for (const [creator, tag] of [["another", '"v1"'], ["p-owner", 'W/"v1"'], ["p-owner", "*"]] as const) {
        const { fake, model } = await setup();
        fake.script(EDITOR, { status: 200, body: { ...editor, creator_profile_id: creator }, headers: { ETag: tag } });
        fake.script(CAPS, capabilities);
        await model.load();
        assert.equal(model.offersMore, true);
        assert.equal(model.shared, undefined);
        assert.equal(fake.requests.some(r => r.path === CAPS), false);
    }
});

test("a creator keeps Home placement but cannot share when the Server denies sharing", async () => {
    const { fake, model } = await setup();
    fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } });
    fake.script(HOME, items(row));
    fake.script(CAPS, { status: 200, body: { ...capabilities.body, allowed: false } });
    await model.load();
    assert.equal(fake.requests.filter(r => r.path === CAPS).length, 1);
    assert.equal(model.home, true);
    assert.equal(model.offersMore, true);
    assert.equal(model.shared, undefined);
    await model.open();
    await model.toggle({ kind: "share" });
    assert.equal(fake.requests.some(r => r.method === "PATCH"), false);
});

test("a missing placement endpoint leaves Home disabled and sharing unavailable", async () => {
    const { fake, model } = await setup();
    fake.script(EDITOR, problem(422, "invalid_request", "private editor"));
    await model.load();
    assert.equal(model.offersMore, true);
    assert.equal(model.home, undefined);
    assert.equal(model.shared, undefined);
    assert.deepEqual(fake.requests.map(r => r.path).sort(), [EDITOR, HOME].sort());
});

const saved = { id: "override", section_id: "original", position: 6, hidden: true, removed: false, section_type: "", title: "",
    featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "" };
const hidden = { ...row, hidden: true };

test("a pending sharing check does not block the hero, nor expose an incomplete menu", async () => {
    const { fake, model, clock } = await setup();
    fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } });
    fake.script(HOME, items(row));
    fake.script(CAPS, capabilities);
    const held = fake.hold(CAPS, true);
    const pending = model.load();
    try {
        await clock.advance(0);
        assert.equal(fake.heldReplies, 1);
        assert.equal(model.resolved, true);
        assert.equal(model.details?.description, editor.description);
        assert.equal(model.offersMore, false);
    } finally { held.release(); await pending; }
    assert.equal(model.shared, false);
    assert.equal(model.offersMore, true);
});

test("a refused Home scope does not hide an allowed Library or enable denied ones", async () => {
    const { fake, model } = await setup();
    fake.script(HOME, problem(403, "forbidden", "private title"));
    fake.script("/profile/sections/settings?scope=library&library_id=1", items(row));
    await model.load();
    assert.equal(model.home, undefined);
    assert.equal(model.offersMore, true);
    await model.open();
    assert.deepEqual(model.libraries, [
        { id: "2", name: "Shows", pinned: undefined }, { id: "1", name: "Movies", pinned: true },
        { id: "4", name: "Archive", pinned: undefined },
    ]);
    await model.toggle({ kind: "library", libraryId: "2" });
    assert.equal(model.error, undefined);
    await model.toggle(HOME_SCOPE);
    assert.equal(fake.requests.length, 5);
    assert.ok(fake.requests.every(r => r.method === "GET"));
});

test("closing More aborts the remaining Library checks, then a fresh pin detected on preflight needs no PUT", async () => {
    const { fake, model, clock, changes } = await setup();
    fake.script(HOME, items(), items(row));
    fake.script(OVERRIDES, items());
    await model.load();
    const held = fake.hold("/profile/sections/settings?scope=library&library_id=2", true);
    const pending = model.open();
    await clock.advance(0);
    assert.equal(fake.heldReplies, 1);
    model.close();
    held.release();
    await pending;
    assert.equal(model.phase, "closed");
    assert.equal(fake.requests.length, 3);
    await model.open();
    await model.toggle(HOME_SCOPE);
    assert.equal(model.home, true);
    assert.deepEqual(changes, [HOME_SCOPE], "the retained Home still predates the already-applied pin");
    assert.ok(fake.requests.every(r => r.method === "GET"));
});

test("pin uses the fresh hidden match and preserves unrelated overrides, unpin hides admin and removes all custom matches", async () => {
    const { fake, model, changes } = await setup();
    const custom = { ...row, id: "copy", is_custom: true, position: 7 };
    const other = { ...saved, id: "extra", section_id: "elsewhere", position: null };
    fake.script(HOME, items(), items(hidden), items(row), items(hidden, custom, { ...row, id: "admin" }), items(hidden));
    fake.script(OVERRIDES, items(saved, other), { status: 204 }, items(saved, other), { status: 204 });
    await model.load();
    await model.open();
    await model.toggle(HOME_SCOPE);
    assert.equal(model.home, true);
    const puts = () => fake.requests.filter(r => r.method === "PUT").map(r => r.body?.overrides);
    assert.deepEqual(puts(), [[{ ...saved, hidden: false, position: 0 }, other]]);
    await model.open();
    await model.toggle(HOME_SCOPE);
    assert.equal(model.home, false);
    const removed = puts()[1] as { section_id: string; hidden: boolean }[];
    assert.deepEqual(removed.map(o => [o.section_id, o.hidden]), [["original", true], ["admin", true], ["elsewhere", true]]);
    assert.deepEqual(changes, [HOME_SCOPE, HOME_SCOPE]);
});

test("a Library pin sends the curated key at the next sparse position and accepts only the read-back", async () => {
    const { fake, changes, model } = await setup({ ...personal, personal: false, libraryId: "2" });
    const scope = { kind: "library", libraryId: "2" } as const;
    const query = "?scope=library&library_id=2";
    fake.script(HOME, items());
    fake.script("/profile/sections/settings" + query, items(), items(row), items(row));
    fake.script("/profile/sections" + query, items(), { status: 204 });
    await model.load();
    await model.open();
    await model.toggle(scope);
    assert.deepEqual(changes, [scope]);
    const sent = fake.requests.find(r => r.method === "PUT");
    assert.equal(sent?.path, "/profile/sections" + query);
    const overrides = sent?.body?.overrides as { id: string }[];
    assert.equal(overrides.length, 1);
    const { id, ...fields } = overrides[0]!;
    assert.ok(id);
    assert.deepEqual(fields, { position: 7, hidden: false, removed: false, section_type: "", title: "", featured: null,
        item_limit: 20, is_user_added: true, user_section_type: "collection", user_title: "Sunday", user_config: { library_collection_id: "mine" } });
    assert.equal(model.libraries[0]?.pinned, false);
    assert.ok(model.error, "a successful write did not actually pin the Library row");
});

test("Retry checks just the failed Library, even when Home is unavailable, and never repeats a lost PUT", async () => {
    const { model, fake } = await setup();
    const scope = { kind: "library", libraryId: "1" } as const;
    const settings = "/profile/sections/settings?scope=library&library_id=1";
    const overrides = "/profile/sections?scope=library&library_id=1";
    const denied = problem(403, "forbidden", "private reason");
    fake.script(HOME, denied);
    fake.script(settings, items(), items(), denied, denied, items(row));
    fake.script(overrides, items(), { status: 200, cut: true, text: "{" });
    await model.load();
    await model.open();
    await model.toggle(scope);
    const pin = () => model.libraries.find(entry => entry.id === "1");
    assert.deepEqual(pin(), { id: "1", name: "Movies", pinned: undefined });
    const before = fake.requests.length;
    await model.toggle(scope);
    assert.equal(fake.requests.length, before);
    await model.retry();
    assert.equal(model.menuVisible, true);
    assert.ok(model.error);
    assert.doesNotMatch(model.error, /private reason/);
    await model.retry();
    assert.equal(model.phase, "closed");
    assert.equal(pin()?.pinned, true);
    assert.deepEqual(fake.requests.slice(before).map(r => [r.method, r.path]), [["GET", settings], ["GET", settings]]);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
});

test("a lost PUT reconciles the affected scope without repeating the edit", async () => {
    const { model, changes, fake } = await setup();
    fake.script(HOME, items(), items(), items(row));
    fake.script(OVERRIDES, items(), { status: 200, cut: true, text: "{" });
    await model.load();
    await model.open();
    await model.toggle(HOME_SCOPE);
    assert.deepEqual(changes, [HOME_SCOPE]);
    assert.equal(model.home, true);
    assert.ok(model.error);
    assert.equal(fake.requests.filter(r => r.method === "PUT").length, 1);
});

test("failed status retries return focus to the menu until Home recovers without replaying the pin", async () => {
    const { model, fake, focus, changes } = await setup();
    const failed = problem(422, "invalid_request", "private section title");
    fake.script(HOME, items(), items(), failed, failed, items());
    fake.script(OVERRIDES, items(), failed);
    await model.load();
    await model.open();
    await model.toggle(HOME_SCOPE);
    assert.ok(model.error);
    for (const reads of [3, 4]) {
        await model.retry();
        assert.ok(model.error);
        assert.doesNotMatch(model.error, /private section title/);
        assert.equal(model.home, undefined);
        assert.equal(model.menuVisible, true);
        assert.equal(focus.at(-1), "menu");
        assert.equal(fake.requests.filter(r => r.path === HOME).length, reads);
    }
    await model.retry();
    assert.equal(model.error, undefined);
    assert.equal(model.home, false);
    assert.equal(model.phase, "closed");
    assert.equal(fake.requests.filter(r => r.path === HOME).length, 5);
    assert.deepEqual(fake.requests.filter(r => r.path === OVERRIDES).map(r => r.method), ["GET", "PUT"]);
    assert.deepEqual(changes, []);
});

test("a lost sharing reply refreshes the version, reports local copy, and retry never replays a write", async () => {
    const { model, changes, fake } = await setup();
    const refreshed = { status: 200, body: { ...editor, is_shared: true }, headers: { ETag: '"new"' } };
    fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"old"' } }, { status: 200, cut: true, text: "{" },
        refreshed, refreshed, problem(422, "invalid_request", "private title"), refreshed);
    fake.script(CAPS, capabilities, capabilities);
    await model.load();
    await model.open();
    await model.toggle({ kind: "share" });
    assert.deepEqual(changes, [undefined]);
    assert.equal(model.shared, true);
    assert.ok(model.error);
    await model.retry();
    assert.equal(fake.requests.filter(r => r.method === "PATCH").length, 1);
    assert.equal(model.error, undefined);
    await model.open();
    await model.toggle({ kind: "share" });
    assert.deepEqual(fake.requests.filter(r => r.method === "PATCH").map(r => r.headers["if-match"]), ['"old"', '"new"']);
    assert.ok(model.error);
    assert.doesNotMatch(model.error, /private title/);
    assert.equal(model.shared, true);
    assert.equal(changes.length, 1);
});

for (const leave of ["Back", "authority"] as const) test(leave + " cancels a held editor and prevents follow-up reads", async () => {
    const { model, fake, clock, core } = await setup();
    const held = fake.hold(EDITOR, true);
    fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } });
    const loading = model.load();
    await clock.advance(0);
    assert.equal(fake.heldReplies, 1);
    if (leave === "Back") model.stop(); else core.profiles.clear();
    held.release();
    await loading;
    assert.equal(model.details, undefined);
    assert.equal(fake.requests.some(r => r.path === CAPS), false);
});

test("Back during a preflight prevents PUT, and Back after dispatch invalidates without accepting a late PATCH", async () => {
    const { model, fake, clock, changes } = await setup();
    fake.script(HOME, items(), items());
    fake.script(OVERRIDES, items());
    await model.load();
    await model.open();
    const held = fake.hold(OVERRIDES, true);
    const pending = model.toggle(HOME_SCOPE);
    await clock.advance(0);
    assert.equal(fake.heldReplies, 1);
    model.stop();
    held.release();
    await pending;
    assert.equal(fake.requests.some(r => r.method === "PUT"), false);
    assert.deepEqual(changes, []);

    const share = await setup();
    share.fake.script(CAPS, capabilities);
    share.fake.script(EDITOR, { status: 200, body: editor, headers: { ETag: '"v1"' } },
        { status: 200, body: { ...editor, is_shared: true }, headers: { ETag: '"v2"' } });
    await share.model.load();
    await share.model.open();
    const patch = share.fake.hold(EDITOR, true);
    const saving = share.model.toggle({ kind: "share" });
    await share.clock.advance(0);
    assert.equal(share.fake.heldReplies, 1);
    share.model.stop();
    patch.release();
    await saving;
    assert.deepEqual(share.changes, [undefined]);
    assert.equal(share.model.shared, false);
});
