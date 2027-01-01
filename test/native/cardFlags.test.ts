import assert from "node:assert/strict";
import test from "node:test";
import { CardFlags } from "../../src/ui/cardFlags.ts";

test("card flags evict the oldest settled item, skip empty answers and keep pending changes", () => {
    const flags = new CardFlags();
    const known = (id: string) => flags.known({ id, favorite: undefined }).favorite;
    flags.read({ id: "pending", favorite: false }, flags.stamp());
    const finish = flags.changing("pending", "favorites");
    for (let i = 1; i < 2048; i++) flags.read({ id: String(i), favorite: true }, flags.stamp());
    for (let i = 0; i < 2048; i++) flags.read({ id: "empty" + i }, flags.stamp());
    assert.equal(known("1"), true);
    flags.read({ id: "new", favorite: true }, flags.stamp());
    assert.equal(known("1"), undefined);
    assert.equal(known("2"), true);
    assert.equal(known("pending"), false);
    finish(true);
    assert.equal(known("pending"), true);
    assert.equal(known("new"), true);
});
