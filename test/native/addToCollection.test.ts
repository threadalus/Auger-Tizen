import assert from "node:assert/strict";
import { test } from "node:test";
import { AddToCollectionModel } from "../../src/ui/addToCollection.ts";
import { connected, signIn } from "./support/harness.ts";
import { problem } from "./support/fakeSilo.ts";

const CAPS = "/collections/capabilities";
const SEARCH_CAPS = "/catalog/search/capabilities";
const LIST = "/collections";
const LIST_CONTAINS = "/collections?contains_item=movie%3Am1";
const ITEM_COLS = "/catalog/items/movie%3Am1/collections?image_size=medium";

async function setup(contentId = "movie:m1") {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select((await h.core.profiles.list()).find(profile => profile.id === "p-owner")!);
    let notifications = 0;
    const mutated: string[] = [];
    const model = new AddToCollectionModel(h.core.session, contentId, () => { notifications++; }, id => mutated.push(id));
    h.fake.requests.length = 0;
    return { ...h, model, notifications: () => notifications, mutated };
}

test("B02: uses contains_item when supported, filters manual + owned, and toggles membership with PUT {position: 0} / DELETE", async () => {
    const { fake, model, mutated } = await setup();
    fake.script(CAPS, { status: 200, body: { state: "available", allowed: true, login_sharing: true, contains_item: true } });
    fake.script(LIST_CONTAINS, {
        status: 200,
        body: {
            items: [
                { id: "c1", name: "Sci-Fi", collection_type: "manual", creator_profile_id: "p-owner", item_count: 3, contains: true, poster_url: "" },
                { id: "c2", name: "Weekend", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1, contains: false, poster_url: "" },
                { id: "c3", name: "Smart List", collection_type: "smart", creator_profile_id: "p-owner", item_count: 10, contains: false, poster_url: "" },
                { id: "c4", name: "Other Profile Shared", collection_type: "manual", creator_profile_id: "p-kid", item_count: 5, contains: false, poster_url: "" },
            ],
            groups: [],
        },
    });
    fake.script("/collections/c2/items/movie%3Am1", { status: 204 });
    fake.script("/collections/c1/items/movie%3Am1", { status: 204 });

    await model.load();
    assert.equal(model.hasLoaded, true);
    assert.deepEqual(model.entries.map(e => ({ id: e.id, name: e.name, contains: e.containsItem, count: e.itemCount })), [
        { id: "c1", name: "Sci-Fi", contains: true, count: 3 },
        { id: "c2", name: "Weekend", contains: false, count: 1 },
    ]);

    await model.toggle("c2");
    assert.equal(model.entries.find(e => e.id === "c2")?.containsItem, true);
    assert.equal(model.entries.find(e => e.id === "c2")?.itemCount, 2);
    const putReq = fake.requests.find(r => r.method === "PUT");
    assert.equal(putReq?.path, "/collections/c2/items/movie%3Am1");
    assert.deepEqual(putReq?.body, { position: 0 });
    assert.deepEqual(mutated, ["c2"]);

    await model.toggle("c1");
    assert.equal(model.entries.find(e => e.id === "c1")?.containsItem, false);
    assert.equal(model.entries.find(e => e.id === "c1")?.itemCount, 2);
    const delReq = fake.requests.find(r => r.method === "DELETE");
    assert.equal(delReq?.path, "/collections/c1/items/movie%3Am1");
    assert.deepEqual(mutated, ["c2", "c1"]);
});

test("B02: falls back to catalog item collections when contains_item is absent, and to add-only when both are absent", async () => {
    const first = await setup();
    first.fake.script(CAPS, { status: 200, body: { state: "available", allowed: true, login_sharing: true, contains_item: false } });
    first.fake.script(SEARCH_CAPS, { status: 200, body: { state: "available", allowed: true, revision: "r1", item_collections: true } });
    first.fake.script(LIST, { status: 200, body: { items: [
        { id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 2, poster_url: "" },
        { id: "c2", name: "B", collection_type: "manual", creator_profile_id: "p-owner", item_count: 0, poster_url: "" },
    ] } });
    first.fake.script(ITEM_COLS, { status: 200, body: { items: [{ id: "c1", source: "user", title: "A", item_count: 2, poster_url: "" }], preview_items: [] } });
    await first.model.load();
    assert.deepEqual(first.model.entries.map(e => [e.id, e.containsItem]), [["c1", true], ["c2", false]]);

    const second = await setup();
    second.fake.script(CAPS, problem(404, "not_found", "no caps"));
    second.fake.script(SEARCH_CAPS, { status: 200, body: { state: "available", allowed: true, revision: "r1", item_collections: false } });
    second.fake.script(LIST,
        { status: 200, body: { items: [{ id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 2, poster_url: "" }] } },
        { status: 200, body: { items: [{ id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 3, poster_url: "" }] } },
    );
    second.fake.script("/collections/c1/items/movie%3Am1", { status: 204 });
    await second.model.load();
    assert.equal(second.model.entries[0]?.containsItem, undefined, "add-only when neither lookup capability exists");
    await second.model.toggle("c1");
    assert.equal(second.model.entries[0]?.containsItem, true);
    assert.equal(second.model.entries[0]?.itemCount, 3, "count refreshed after add-only mutation");
});

test("B02: rejects paginated collection lists (page.has_more === true) and rolls back refused writes with Auger error copy", async () => {
    const { fake, model, mutated } = await setup();
    fake.script(CAPS,
        { status: 200, body: { state: "available", allowed: true, contains_item: true } },
        { status: 200, body: { state: "available", allowed: true, contains_item: true } },
    );
    fake.script(LIST_CONTAINS,
        { status: 200, body: { items: [{ id: "c1", name: "A", item_count: 1, poster_url: "" }], page: { has_more: true } } },
        { status: 200, body: { items: [{ id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1, contains: false, poster_url: "" }], page: { has_more: false } } },
    );
    fake.script("/collections/c1/items/movie%3Am1", problem(422, "validation_failed", "Secret server raw detail"));

    await model.load();
    assert.equal(model.hasLoaded, false);
    assert.ok(model.loadErrorMessage !== undefined);
    assert.doesNotMatch(model.loadErrorMessage, /Secret server/i);

    await model.load();
    assert.equal(model.hasLoaded, true);
    await model.toggle("c1");
    assert.equal(model.entries[0]?.containsItem, false, "rolled back on 422 refusal");
    assert.equal(model.entries[0]?.itemCount, 1);
    assert.equal(model.hasMutationError, true);
    assert.ok(model.errorMessage !== undefined);
    assert.doesNotMatch(model.errorMessage, /Secret server raw detail/, "never echoes raw server problem detail (P37)");
    assert.equal(model.unconfirmedIds.size, 0);
    assert.deepEqual(mutated, ["c1"], "notifies affected collection on refused rollback so cached pages recheck server truth");
});

test("B02: marks unconfirmed on network/timeout loss, reconciles, and clears on authoritative confirmation", async () => {
    const { fake, model, mutated } = await setup();
    fake.script(CAPS,
        { status: 200, body: { state: "available", allowed: true, contains_item: true } },
        { status: 200, body: { state: "available", allowed: true, contains_item: true } },
        { status: 200, body: { state: "available", allowed: true, contains_item: true } },
    );
    fake.script(LIST_CONTAINS,
        { status: 200, body: { items: [{ id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 1, contains: false, poster_url: "" }] } },
        problem(400, "bad_request", "Reconciliation read failed"),
        { status: 200, body: { items: [{ id: "c1", name: "A", collection_type: "manual", creator_profile_id: "p-owner", item_count: 2, contains: true, poster_url: "" }] } },
    );
    fake.script("/collections/c1/items/movie%3Am1", { status: 204, cut: true, text: "" });

    await model.load();
    await model.toggle("c1");
    assert.equal(model.hasMutationError, true);
    assert.equal(model.unconfirmedIds.has("c1"), true, "kept disabled while reconciliation also failed");
    assert.deepEqual(mutated, ["c1"], "invalidates affected collection on uncertain network loss");

    await model.load();
    assert.equal(model.hasLoaded, true);
    assert.equal(model.unconfirmedIds.has("c1"), false, "unlocked once authoritative read confirms");
    assert.equal(model.entries[0]?.containsItem, true);
    assert.equal(model.entries[0]?.itemCount, 2);
});
