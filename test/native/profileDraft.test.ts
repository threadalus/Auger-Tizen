import assert from "node:assert/strict";
import { test } from "node:test";
import { ProfileDraft } from "../../src/session/profileDraft.ts";

test("a new Child draft restricts libraries and keeps separate access snapshots", () => {
    const draft = new ProfileDraft();
    draft.access.allowed.add("adult");

    draft.isChild = true;
    assert.equal(draft.access.restricted, true);
    assert.equal(draft.access.rating, "PG");
    assert.equal(draft.access.requests, true);
    draft.access.allowed.delete("adult");
    draft.access.allowed.add("child");
    draft.access.restricted = false;

    draft.isChild = false;
    assert.equal(draft.access.restricted, false);
    assert.deepEqual([...draft.access.allowed], ["adult"]);
    draft.access.allowed.add("adult-only");

    draft.isChild = true;
    assert.equal(draft.access.restricted, false);
    assert.deepEqual([...draft.access.allowed], ["child"]);
});
