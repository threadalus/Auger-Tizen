import assert from "node:assert/strict";
import { test } from "node:test";
import { detailOperations, type PersonalAction } from "../../src/api/detailOperations.ts";
import { decodeCatalogPage, decodeItemDetail, decodeEpisodes } from "../../src/contracts/v2/catalog.ts";
import { decodePerson, decodeMembership, decodePersonalCapability } from "../../src/contracts/v2/details.ts";
import { playChoices } from "../../src/ui/browseModel.ts";
import { fixture } from "./support/fakeSilo.ts";
import { FakeDetails } from "./support/fakeDetails.ts";
import type { FakeCatalog } from "./support/fakeCatalog.ts";

test("Details episode suggestions read Apple's is_in_progress flag rather than the aggregate count", () => {
    const episode = { content_id: "episode:one", season_number: 1, episode_number: 1, title: "One", runtime: 30 };
    assert.equal(decodeEpisodes({ items: [{ ...episode, user_data: { played: false, is_in_progress: true, in_progress_count: 0 } }] })[0]?.inProgress, true);
    assert.equal(decodeEpisodes({ items: [{ ...episode, user_data: { played: false, is_in_progress: false, in_progress_count: 1 } }] })[0]?.inProgress, undefined);
});

test("combined Details fake preserves scoped catalog query bodies", () => {
    const catalog: FakeCatalog = new FakeDetails();
    const reply = catalog.route("POST", "/catalog/query", "p-owner", { library_id: "12", type: "movie", limit: 2, seek: 24, sort: "title", order: "asc" });
    assert.ok(reply, "Details must preserve inherited catalog reads");
    assert.equal(reply.status, 200);
    assert.deepEqual(decodeCatalogPage(reply.body).items.map(item => item.id), ["movie:m0025", "movie:m0026"]);
});

test("Details decodes real facts and person identity without manufacturing routes", () => {
    const detail = decodeItemDetail({ ...fixture("get_catalog_item_ok"),
        cast: [{ person_id: "person/a", name: "River Vale", character: "Alex", order: 0 }],
        crew: [{ name: "Sky Reed", job: "Director" }],
        ratings: [{ source: "plugin", name: "Critics", score: 90, display: "90%" }],
        studios: ["North Studio"], countries: ["AU"], original_language: "en",
    });
    assert.equal(detail.extra?.cast[0]?.id, "person/a");
    assert.equal(detail.extra?.crew[0]?.id, undefined);
    assert.equal(detail.extra?.ratings[0]?.display, "90%");
    assert.equal(decodePerson({ id: "7", name: "River Vale", bio: "Actor" }).bio, "Actor");
    assert.equal(decodeMembership({ item_id: "movie:a", is_member: false }).member, false);
    assert.equal(decodePersonalCapability({ state: "available", allowed: true, membership_supported: true, revision: "r" }), true);
    assert.equal(decodePersonalCapability({ state: "future", allowed: true, membership_supported: true, revision: "r" }), false);
    assert.throws(() => decodeMembership({ item_id: "movie:a", is_member: "false" }));
    assert.throws(() => decodePerson({ id: 7, name: "River Vale" }));
});

test("Details operations use pinned paths, bounded queries and explicit mutation safety", () => {
    assert.equal(detailOperations.person("a/b").path, "/catalog/people/a%2Fb");
    const filmography = new URL(detailOperations.filmography("a/b").path, "https://example.test");
    assert.equal(filmography.searchParams.get("source"), "person");
    assert.equal(filmography.searchParams.get("person_id"), "a/b");
    assert.equal(filmography.searchParams.get("type"), "video");
    assert.equal(filmography.searchParams.get("limit"), "24");
    assert.equal(detailOperations.similar("a/b").path, "/recommendations/similar/a%2Fb?limit=12&image_size=small");
    assert.equal(detailOperations.membership("watchlist", "a/b").path, "/watchlist/a%2Fb/membership");
    assert.equal(detailOperations.setPersonal("favorites", "a/b", true).method, "PUT");
    assert.equal(detailOperations.setPersonal("watched", "a/b", true).method, "POST");
    assert.equal(detailOperations.setPersonal("watched", "a/b", false).method, "DELETE");
    const kinds: PersonalAction[] = ["watchlist", "favorites", "watched"];
    for (const kind of kinds) {
        assert.equal(detailOperations.setPersonal(kind, "a/b", true).retry, "never", "UI retries only after an explicit press");
    }
});

test("related titles decode the server's unpaginated collection and reject malformed cards", () => {
    const spec = detailOperations.similar("series:opaque");
    assert.deepEqual(spec.decode({ items: [] }).items, []);
    for (const type of ["movie", "series"]) {
        const page = spec.decode({ items: [{ content_id: `${type}:opaque`, type, title: "Related title" }] });
        assert.equal(page.items[0]?.id, `${type}:opaque`);
    }
    assert.throws(() => spec.decode({}));
    assert.throws(() => spec.decode({ items: null }));
    assert.throws(() => spec.decode({ items: [{ content_id: "series:opaque", type: "series", title: 123 }] }));
    assert.throws(() => decodeCatalogPage({ items: [] }), "catalog pages still require pagination totals");
});

test("explicit version selection preserves its file id and uses that file's end margin", () => {
    const detail = decodeItemDetail({ ...fixture("get_catalog_item_ok"), duration_seconds: 9000,
        versions: [{ file_id: "long", duration: 9000 }, { file_id: "short", duration: 1200 }],
        user_data: { played: false, position_seconds: 1196, last_file_id: "long" },
    });
    assert.equal(playChoices(detail)?.resume?.fileId, "long");
    assert.equal(playChoices(detail, "short")?.fromStart.fileId, "short");
    assert.equal(playChoices(detail, "short")?.resume, undefined);
    assert.equal(playChoices(detail, "missing"), undefined, "a removed explicit selection cannot silently play another file");
});

// silo-apple e283572d DetailPlayLabelTests: 10 minutes into 50 shades 20%.
test("Resume carries the watched share of the edition it plays, and nothing when that is unknown", () => {
    const watched = (position: number, versions: object[], extra: object = {}) => decodeItemDetail({ ...fixture("get_catalog_item_ok"), duration_seconds: 0, versions,
        user_data: { played: false, position_seconds: position, last_file_id: "a", ...extra } });
    assert.equal(playChoices(watched(600, [{ file_id: "a", duration: 3000 }]))?.resumeFraction, 0.2);
    assert.equal(playChoices(watched(30, [{ file_id: "a", duration: 3000 }]))?.resumeFraction, undefined, "too early to resume");
    assert.equal(playChoices(watched(2995, [{ file_id: "a", duration: 3000 }]))?.resumeFraction, undefined, "at the end");
    const unknown = playChoices(watched(600, [{ file_id: "a", duration: 0 }]));
    assert.equal(unknown?.resume?.startSeconds, 600);
    assert.equal(unknown?.resumeFraction, undefined, "Resume without a duration is not shaded");
    const editions = watched(600, [{ file_id: "a", duration: 3000, edition_key: "theatrical" }, { file_id: "b", duration: 3000, edition_key: "extended" }], { last_edition_key: "theatrical" });
    assert.equal(playChoices(editions, "a")?.resumeFraction, 0.2);
    assert.equal(playChoices(editions, "b")?.resumeFraction, undefined, "a position from another edition");
});

test("S-D3 watched flags are independent of optional progress and unknown stays unknown", () => {
    for (const type of ["movie", "episode"]) {
        const detail = decodeItemDetail({ ...fixture("get_catalog_item_ok"), type, user_data: undefined, user_state: { played: false } });
        assert.equal(detail.played, false);
        assert.equal(detail.watch, undefined);
    }
    assert.equal(decodeItemDetail({ ...fixture("get_catalog_item_ok"), user_data: undefined, user_state: undefined }).played, undefined);
    assert.equal(decodeItemDetail({ ...fixture("get_catalog_item_ok"), user_state: undefined, user_data: { played: false } }).played, false);
    assert.equal(decodeItemDetail({ ...fixture("get_catalog_item_ok"), user_state: { played: false }, user_data: { played: true } }).played, false);
    assert.throws(() => decodeItemDetail({ ...fixture("get_catalog_item_ok"), user_state: { played: "false" } }), /user_state.played/);
});
