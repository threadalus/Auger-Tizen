import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import type { Card, CatalogPage } from "../../src/contracts/v2/catalog.ts";
import { readSectionCatalog, sectionCountLabel } from "../../src/ui/sectionCatalogState.ts";

const card = (id: string): Card => ({ id, title: id, type: "movie", year: undefined, posterUrl: undefined, seriesId: undefined, seriesTitle: undefined, seasonNumber: undefined, episodeNumber: undefined });
const page = (ids: string[], nextCursor?: string, totalExact = false): CatalogPage => ({ items: ids.map(card), nextCursor, total: 99, totalExact });
const signal = (): AbortSignal => new AbortController().signal;

test("section count uses exact totals or the final unique loaded count", () => {
    assert.equal(sectionCountLabel(page(["a"], "next")), undefined);
    assert.equal(sectionCountLabel(page(["a"], "next", true)), "99 items");
    assert.equal(sectionCountLabel(page(["a"])), "1 item");
});

test("a filtered earlier page cannot regain an unfiltered exact total on append", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "second"), signal());
    const result = await readSectionCatalog(before, true, async () => page(["g"], undefined, true), signal());
    assert.equal(result.page.totalExact, false);
    assert.equal(sectionCountLabel(result.page), "7 items");
});

test("a section starts with 60 and reads thin pages until six cards arrive", async () => {
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(undefined, false, async (cursor, limit) => {
        calls.push(cursor);
        assert.equal(limit, 60);
        return cursor === undefined ? page(["a", "b"], "second") : page(["c", "d", "e", "f"], "third");
    }, signal());
    assert.deepEqual(calls, [undefined, "second"]);
    assert.equal(result.page.items.length, 6);
    assert.equal(result.page.nextCursor, "third");
});

test("thin pages stop after four reads once visible cards have arrived", async () => {
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(undefined, false, async cursor => {
        calls.push(cursor);
        const index = calls.length;
        return page(index === 1 ? ["a"] : [], `next-${index}`);
    }, signal());
    assert.deepEqual(calls, [undefined, "next-1", "next-2", "next-3"]);
    assert.deepEqual(result.page.items.map(item => item.id), ["a"]);
    assert.equal(result.page.nextCursor, "next-4");
});

test("refreshing a five-page full section restores all five pages without tripping the thin-page cap", async () => {
    const batch = (index: number): string[] => Array.from({ length: 6 }, (_, offset) => `m${index}-${offset}`);
    const previous = {
        page: page(Array.from({ length: 30 }, (_, index) => `old-${index}`), "p5"),
        cursors: new Set(["p1", "p2", "p3", "p4"]),
        unavailable: false,
    };
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(previous, false, async cursor => {
        calls.push(cursor);
        const index = calls.length;
        return page(batch(index), index < 6 ? `p${index}` : undefined);
    }, signal());
    assert.deepEqual(calls, [undefined, "p1", "p2", "p3", "p4"]);
    assert.equal(result.page.items.length, 30);
    assert.equal(result.page.nextCursor, "p5");
});

test("duplicate-only pages cannot stall the load-more trigger", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "second"), signal());
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(before, true, async cursor => {
        calls.push(cursor);
        return cursor === "second" ? page(["a", "a"], "third") : page(["g", "g", "h"]);
    }, signal());
    assert.deepEqual(calls, ["second", "third"]);
    assert.deepEqual(result.page.items.map(item => item.id), ["a", "b", "c", "d", "e", "f", "g", "h"]);
    assert.equal(result.page.items[0], before.page.items[0]);
});

test("a repeated cursor fails without following a loop", async () => {
    let reads = 0;
    await assert.rejects(readSectionCatalog(undefined, false, async () => {
        reads++;
        return page([String(reads)], "repeat");
    }, signal()), error => error instanceof ApiError && error.failure.kind === "invalid_response");
    assert.equal(reads, 2);
});

test("an invalid cursor restarts once and replaces the old sequence", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "old"), signal());
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(before, true, async cursor => {
        calls.push(cursor);
        if (cursor === "old") throw new ApiError({ kind: "problem", problem: { id: "invalid_cursor", title: "Invalid cursor", status: 400, instance: "test", errors: [] }, retryAfterSeconds: undefined });
        return page(["replacement"]);
    }, signal());
    assert.deepEqual(calls, ["old", undefined]);
    assert.deepEqual(result.page.items.map(item => item.id), ["replacement"]);
    assert.deepEqual(before.page.items.map(item => item.id), ["a", "b", "c", "d", "e", "f"]);
});

test("refresh starts at the first cursor and restores loaded depth", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"]), signal());
    const calls: (string | undefined)[] = [];
    const result = await readSectionCatalog(before, false, async cursor => {
        calls.push(cursor);
        return cursor === undefined ? page(["g", "h"], "next") : page(["i", "j", "k", "l"]);
    }, signal());
    assert.deepEqual(calls, [undefined, "next"]);
    assert.equal(result.page.items.length, before.page.items.length);
});

test("invalid-cursor recovery cannot restart indefinitely", async () => {
    let reads = 0;
    await assert.rejects(readSectionCatalog(undefined, false, async () => {
        reads++;
        throw new ApiError({ kind: "problem", problem: { id: "invalid_cursor", title: "Invalid cursor", status: 400, instance: "test", errors: [] }, retryAfterSeconds: undefined });
    }, signal()), error => error instanceof ApiError && error.failure.kind === "invalid_response");
    assert.equal(reads, 2);
});

test("a later-page failure leaves the previous snapshot unchanged", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "second"), signal());
    await assert.rejects(readSectionCatalog(before, true, async cursor => {
        if (cursor === "second") return page(["g"], "third");
        throw new ApiError({ kind: "network" });
    }, signal()));
    assert.equal(before.page.items.length, 6);
    assert.equal(before.page.items[0]?.id, "a");
});

test("a removed row is distinct from a valid empty row", async () => {
    const removed = await readSectionCatalog(undefined, false, async () => { throw new ApiError({ kind: "http", status: 404, retryAfterSeconds: undefined }); }, signal());
    const empty = await readSectionCatalog(undefined, false, async () => page([]), signal());
    assert.equal(removed.unavailable, true);
    assert.equal(empty.unavailable, false);
});

test("a refused list of allowed titles fails instead of reading as an empty one", async () => {
    await assert.rejects(readSectionCatalog(undefined, false, async () => {
        throw new ApiError({ kind: "http", status: 404, retryAfterSeconds: undefined });
    }, signal(), "titles"), error => error instanceof ApiError && error.status === 404);
});

test("a removed row during append leaves the loaded snapshot usable", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "second"), signal());
    await assert.rejects(readSectionCatalog(before, true, async () => {
        throw new ApiError({ kind: "http", status: 404, retryAfterSeconds: undefined });
    }, signal()), error => error instanceof ApiError && error.status === 404);
    assert.equal(before.page.items.length, 6);
    assert.equal(before.unavailable, false);
});

test("cancellation prevents the following thin-page request", async () => {
    const controller = new AbortController();
    let reads = 0;
    await assert.rejects(readSectionCatalog(undefined, false, async () => {
        reads++;
        controller.abort();
        return page(["a"], "second");
    }, controller.signal), error => error instanceof ApiError && error.aborted);
    assert.equal(reads, 1);
});

test("a Watchlist arrangement completes both full and thin pages before publishing", async () => {
    const first = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "1"), signal());
    const result = await readSectionCatalog(first, true, async cursor => {
        const n = Number(cursor);
        return page([String(n)], n === 5 ? undefined : String(n + 1));
    }, signal(), "all");
    assert.deepEqual(result.page.items.map(card => card.id), ["a", "b", "c", "d", "e", "f", "1", "2", "3", "4", "5"]);
    assert.equal(result.page.nextCursor, undefined);
});

test("a personal Collection publishes the first usable page even when it has only one title", async () => {
    const calls: (string | undefined)[] = [];
    const first = await readSectionCatalog(undefined, false, async (cursor, limit) => {
        calls.push(cursor);
        assert.equal(limit, 60);
        if (cursor === undefined) return page([], "visible");
        if (cursor === "visible") return page(["a", "a"], "later");
        throw new ApiError({ kind: "network" });
    }, signal(), "collection");
    assert.deepEqual(calls, [undefined, "visible"]);
    assert.deepEqual(first.page.items.map(card => card.id), ["a"]);
    assert.equal(first.page.nextCursor, "later");
    assert.deepEqual([...first.cursors], ["visible"]);
});

test("a personal Collection rejects an invalid cursor on the first read without retrying", async () => {
    const calls: (string | undefined)[] = [];
    await assert.rejects(readSectionCatalog(undefined, false, async cursor => {
        calls.push(cursor);
        if (calls.length === 1) throw new ApiError({ kind: "problem", problem: { id: "invalid_cursor", title: "Invalid cursor", status: 400, instance: "test", errors: [] }, retryAfterSeconds: undefined });
        return page(["a"]);
    }, signal(), "collection"), error => error instanceof ApiError && error.failure.kind === "invalid_response");
    assert.deepEqual(calls, [undefined]);
});

test("a personal Collection restart covers the loaded range and advances or fails atomically", async () => {
    const before = await readSectionCatalog(undefined, false, async () => page(["a", "b", "c", "d", "e", "f"], "old"), signal(), "collection");
    const calls: (string | undefined)[] = [];
    const expired = new ApiError({ kind: "problem", problem: { id: "invalid_cursor", title: "Invalid cursor", status: 400, instance: "test", errors: [] }, retryAfterSeconds: undefined });
    const restore = (fail: boolean) => readSectionCatalog(before, true, async cursor => {
        calls.push(cursor);
        if (cursor === "old" || (fail && cursor === "fresh")) throw expired;
        if (cursor === undefined) return page(["b", "c", "d", "e", "f", "g"], "fresh");
        return page(["g", "h"]);
    }, signal(), "collection");
    const result = await restore(false);
    assert.deepEqual(calls, ["old", undefined, "fresh"]);
    assert.deepEqual(result.page.items.map(card => card.id), ["b", "c", "d", "e", "f", "g", "h"]);
    calls.length = 0;
    await assert.rejects(restore(true), error => error instanceof ApiError && error.failure.kind === "invalid_response");
    assert.deepEqual(calls, ["old", undefined, "fresh"]);
    assert.equal(before.page.nextCursor, "old");
    assert.deepEqual(before.page.items.map(card => card.id), ["a", "b", "c", "d", "e", "f"]);
});

test("a personal Collection rejects a repeated cursor, including one reissued after expiry", async () => {
    const first = await readSectionCatalog(undefined, false, async () => page(["a"], "stuck"), signal(), "collection");
    for (const expire of [false, true]) {
        const calls: (string | undefined)[] = [];
        await assert.rejects(readSectionCatalog(first, true, async cursor => {
            calls.push(cursor);
            if (expire && cursor === "stuck") throw new ApiError({ kind: "problem", problem: { id: "invalid_cursor", title: "Expired", status: 400, instance: "test", errors: [] }, retryAfterSeconds: undefined });
            return page(["b", "c", "d", "e", "f", "g", "h"], "stuck");
        }, signal(), "collection"), error => error instanceof ApiError && error.failure.kind === "invalid_response");
        assert.deepEqual(calls, expire ? ["stuck", undefined] : ["stuck"]);
    }
});

test("a check of a one-page Collection keeps the same cards when nothing changed", async () => {
    const first = page(["a", "b"], undefined, true);
    const before = await readSectionCatalog(undefined, false, async () => first, signal(), "collection");
    const check = (top: CatalogPage) => readSectionCatalog(before, false, async () => top, signal(), "check");
    const same = await check({ ...page(["a", "b"], undefined, true), total: 2 });
    assert.equal(same.page.items, before.page.items);
    assert.equal(same.page.total, 2);
    const changed = await check({ ...first, items: [{ ...card("a"), played: true }, card("b")] });
    assert.deepEqual(changed.page.items.map(item => item.played), [true, undefined]);
});

test("a Collection check updates watched state and keeps later pages only for the same first IDs and exact size", async () => {
    const first = page(["a", "b"], "second", true);
    const start = await readSectionCatalog(undefined, false, async () => first, signal(), "collection");
    const before = await readSectionCatalog(start, true, async () => page(["c", "d"], undefined, true), signal(), "collection");
    const calls: (string | undefined)[] = [];
    const check = (top: CatalogPage) => readSectionCatalog(before, false, async cursor => {
        calls.push(cursor);
        return cursor === undefined ? top : page(["e", "f"]);
    }, signal(), "check");
    const changed = await check({ ...first, items: [{ ...card("a"), played: true }, card("b")] });
    assert.deepEqual([...calls], [undefined]);
    assert.equal(changed.page.items[0]?.played, true);
    assert.deepEqual(changed.page.items.map(item => item.id), ["a", "b", "c", "d"]);
    for (const top of [{ ...first, total: 100 }, { ...first, totalExact: false }, page(["b", "a"], "second", true)]) {
        calls.length = 0;
        const replaced = await check(top);
        assert.deepEqual([...calls], [undefined, "second"]);
        assert.deepEqual(replaced.page.items.slice(-2).map(item => item.id), ["e", "f"]);
    }
    calls.length = 0;
    const refreshed = await readSectionCatalog(before, false, async cursor => {
        calls.push(cursor);
        return cursor === undefined ? first : page(["c", "d"]);
    }, signal(), "collection");
    assert.deepEqual([...calls], [undefined, "second"]);
    assert.equal(refreshed.page.totalExact, false);
});
