import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCard } from "../../src/contracts/v2/catalog.ts";
import { BrowsePrefs, browseQuery, DEFAULT_FILTER, sortKeysFor, sortLabel, toggled, withSort } from "../../src/ui/libraryBrowse.ts";
import { arrangeWatchlist } from "../../src/ui/personalLists.ts";

const card = (id: string) => decodeCard({ content_id: id, type: id.startsWith("e") ? "episode" : "movie", title: id }, "watchlist");
const saved = ["e2", "c", "b", "e1", "a"].map(card);
const recentlySaved = { ...DEFAULT_FILTER, sort: undefined };
const drama = toggled(recentlySaved, "genre", "Drama");

test("Recently Saved preserves saved order with and without filters", () => {
    assert.deepEqual(arrangeWatchlist(saved, [], recentlySaved), saved);
    assert.deepEqual(arrangeWatchlist(saved, ["a", "absent", "c"], drama), [card("c"), card("a")]);
});

test("a sort keeps omitted episodes at the end in saved order, a filtered sort hides them", () => {
    const ids = ["a", "absent", "c", "a", "b"];
    assert.deepEqual(arrangeWatchlist(saved, ids, DEFAULT_FILTER), ["a", "c", "b", "e2", "e1"].map(card));
    assert.deepEqual(arrangeWatchlist(saved, ids, { ...drama, sort: "title" }), ["a", "c", "b"].map(card));
});

test("Watchlist queries omit library and media scope and send only the chosen sort and rules", () => {
    const query = browseQuery(toggled(drama, "watchStatus", "unwatched"), "watchlist", 100);
    assert.deepEqual(query, {
        source: "watchlist", skip_total: true, limit: 100, match: "all",
        groups: [
            { match: "any", rules: [{ field: "genre", op: "contains", value: "Drama" }] },
            { match: "all", rules: [{ field: "watched", op: "is", value: false }] },
        ],
    });
    assert.deepEqual(browseQuery(toggled(recentlySaved, "itemType", "series"), "watchlist", 100).groups, [
        { match: "all", rules: [{ field: "type", op: "is", value: "series" }] },
    ], "Type narrows a list that holds every media type");
    const release = withSort(recentlySaved, "release_date");
    assert.deepEqual(browseQuery(release, "watchlist", 100), {
        source: "watchlist", skip_total: true, limit: 100, match: "all", sort: "release_date", order: "desc",
    });
    assert.equal(browseQuery(withSort(release, "release_date"), "watchlist", 100).order, "asc");
    assert.equal(withSort(release, undefined).sort, undefined);
});

test("Watchlist offers saved-list sorts and remembers choices separately from libraries and profiles", () => {
    const keys = sortKeysFor("watchlist").map(entry => entry.key);
    assert.ok(keys.includes("author") && keys.includes("last_air_date"));
    for (const key of ["plays", "date_viewed", "progress", "rating_rt_critic"] as const) assert.ok(!keys.includes(key));
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
    const prefs = new BrowsePrefs(storage, "owner");
    prefs.save("watchlist", drama);
    assert.deepEqual(prefs.saved("watchlist"), drama);
    assert.equal(prefs.saved({ id: "watchlist", type: "mixed" }), undefined);
    assert.equal(new BrowsePrefs(storage, "kid").saved("watchlist"), undefined);
    prefs.save("watchlist", withSort(drama, "author"));
    assert.equal(prefs.saved("watchlist")?.sort, "author");
    prefs.setPreserve("watchlist", false);
    assert.equal(prefs.saved("watchlist"), undefined);
});

test("the Watchlist default is labelled Recently Saved", () => {
    assert.equal(sortLabel(recentlySaved.sort), "Recently Saved");
});
