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

test("an unconfirmed change with no earlier value leaves room for a late read", () => {
    const flags = new CardFlags();
    const before = flags.stamp();
    const finish = flags.changing("episode", "watched");
    finish();
    flags.read({ id: "episode", played: true }, before);
    assert.deepEqual(flags.known({ id: "episode" }), { id: "episode", played: true });
});

test("a listing fills gaps but cannot undo a later write or cross a Profile change", () => {
    const flags = new CardFlags();
    const first = flags.listing();
    const finish = flags.changing("episode", "favorites");
    const during = flags.listing();
    finish(true);
    during([{ id: "episode", favorite: false, played: true }]);
    first([{ id: "episode", favorite: false, played: false, watchlist: false }]);
    assert.deepEqual(flags.known({ id: "episode" }), { id: "episode", favorite: true, played: true, watchlist: false });
    flags.listing()([{ id: "episode", favorite: false }]);
    assert.deepEqual(flags.known({ id: "episode" }), { id: "episode", favorite: false, played: true, watchlist: false });
    const oldProfile = flags.listing();
    const lateWrite = flags.changing("episode", "watchlist");
    flags.clear();
    oldProfile([{ id: "episode", favorite: true }]);
    lateWrite(true);
    assert.deepEqual(flags.known({ id: "episode" }), { id: "episode" });
});

test("a change that was not confirmed leaves the old value open to any read newer than it", () => {
    const flags = new CardFlags();
    flags.read({ id: "movie", played: false }, flags.stamp());
    const fresher = flags.listing();
    const finish = flags.changing("movie", "watched");
    const during = flags.listing();
    finish();
    assert.deepEqual(flags.known({ id: "movie" }), { id: "movie", played: false });
    fresher([{ id: "movie", played: true }]);
    assert.deepEqual(flags.known({ id: "movie" }), { id: "movie", played: true });
    during([{ id: "movie", played: false }]);
    assert.deepEqual(flags.known({ id: "movie" }), { id: "movie", played: false });
});
