import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowseCache, browseCache, clearBrowseCache } from "../../src/session/browseCache.ts";
import { operations } from "../../src/api/operations.ts";
import { ApiError } from "../../src/api/errors.ts";
import type { RequestSpec } from "../../src/api/http.ts";
import { connected, signIn } from "./support/harness.ts";
import { DetailsState } from "../../src/ui/detailsState.ts";
import { decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { fixture } from "./support/fakeSilo.ts";
import { settle } from "./support/clock.ts";
import type { NativeSession } from "../../src/session/session.ts";
import { writeMayHaveApplied } from "../../src/ui/errorState.ts";
import { FakeKeyManager } from "./support/keyManager.ts";

const spec: RequestSpec<unknown> = { method: "GET", path: "/home/sections", retry: "safe", decode: value => value };
const offline = async (): Promise<never> => { throw new ApiError({ kind: "network" }); };
function storage() {
    const values = new Map<string, string>();
    return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}
const scope = ["server", "account", "profile"] as const;
test("retained offline Details retries shuffle and advisory reads on recovery", async () => {
    const detail = { ...decodeItemDetail(fixture("get_catalog_item_ok")), type: "series" as const };
    let reachable = false;
    const reads: string[] = [];
    const session = { onAuthorityChange: () => () => {}, call: async <T>(request: RequestSpec<T>): Promise<T> => {
        reads.push(request.path);
        if (!reachable) return offline();
        if (request.path === "/shuffles/capabilities") return { usable: true, scopeKinds: ["series"] } as T;
        if (request.path.startsWith("/settings/values/effective")) return new Map([["catalog.show_advisory_age", { value: true }]]) as T;
        return offline();
    } } as unknown as NativeSession;
    const state = new DetailsState(detail, session, () => {}, async () => {});
    state.offline = true;
    state.start();
    await settle();
    assert.equal(state.shuffleSupported, false);
    assert.equal(state.showAdvisoryAge, false);
    reachable = true;
    state.acceptDetail(detail);
    await settle();
    try {
        assert.equal(reads.filter(path => path === "/shuffles/capabilities").length, 2);
        assert.equal(reads.filter(path => path.startsWith("/settings/values/effective") && path.includes("show_advisory_age")).length, 2);
        assert.equal(state.shuffleSupported, true);
        assert.equal(state.showAdvisoryAge, true);
    } finally { state.stop(); }
});

test("session artwork URLs survive fallback while persisted snapshots omit them", async () => {
    const store = storage();
    const cache = new BrowseCache(store, scope, new AbortController().signal);
    const artwork = { poster_url: "https://image.invalid/poster?signature=session", backdrop_url: "https://image.invalid/backdrop", series_backdrop_url: "/series?signature=session", local_extras: [{ still_url: "/extra?signature=session" }], logo_url: "/logo?signature=session", cast: [{ photo_url: "https://image.invalid/portrait?signature=session" }] };
    for (const path of ["/home/sections", "/catalog/items/movie", "/catalog/items/series"] as const) {
        const request = { ...spec, path };
        await cache.read(request, async read => read.decode(artwork));
        assert.deepEqual(await cache.read(request, offline), artwork);
    }
    assert.doesNotMatch([...store.values.values()].join(), /signature|https:/);
    assert.deepEqual(new BrowseCache(store, scope, new AbortController().signal).peek(spec), { local_extras: [{}], cast: [{}] });
});

for (const status of [403, 404]) test(`restored next episode preserves refusal ${status} across an offline revisit`, async () => {
    const episode = { ...decodeItemDetail(fixture("get_catalog_item_ok")), id: "episode:one", type: "episode" as const };
    const detail = { ...episode, id: "series:one", type: "series" as const, playContentId: episode.id };
    let reply: "offline" | "fresh" | "denied" = "offline";
    const session = { onAuthorityChange: () => () => {}, call: async <T>(spec: RequestSpec<T>): Promise<T> => {
        if (spec.path.startsWith("/catalog/items/episode")) {
            if (reply === "fresh") return { ...episode, title: "Fresh episode" } as T;
            if (reply === "denied") throw new ApiError({ kind: "http", status, retryAfterSeconds: undefined });
        }
        return offline();
    } } as unknown as NativeSession;
    const prior = new DetailsState(detail, session, () => {}, async () => {});
    prior.nextEpisode = episode;
    prior.nextEpisodeState = new DetailsState(episode, session, () => {}, async () => {});
    const state = new DetailsState(detail, session, () => {}, async () => {});
    state.restore(prior);
    state.start();
    await settle();
    assert.equal(state.nextEpisode?.id, episode.id);
    assert.equal(state.nextEpisodeState?.detail.id, episode.id);
    assert.equal(state.nextEpisodeFailed, false);
    reply = "fresh";
    state.acceptDetail(detail);
    await settle();
    assert.equal(state.nextEpisode?.title, "Fresh episode");
    reply = "denied";
    state.acceptDetail(detail);
    await settle();
    assert.equal(state.nextEpisode, undefined, "a server refusal removes usable cached playback");
    assert.equal(state.nextEpisodeFailed, true);
    state.stop();
    reply = "offline";
    const revisit = new DetailsState(detail, session, () => {}, async () => {});
    revisit.restore(state);
    revisit.start();
    await settle();
    assert.equal(revisit.nextEpisode, undefined, "refused playback cannot return on an offline revisit");
    assert.equal(revisit.nextEpisodeFailed, true);
    reply = "fresh";
    revisit.acceptDetail(detail);
    await settle();
    assert.equal(revisit.nextEpisodeState?.detail.title, "Fresh episode", "fresh authority can restore playback");
    revisit.stop();
});

test("refresh transport failure leaves a mutation definitely unsent and retryable", async () => {
    const h = await connected(); await signIn(h);
    await h.clock.advance(3600 * 1000);
    h.fake.dropNextAnswer("/auth/refresh");
    await assert.rejects(h.core.session.call({ ...spec, method: "POST", retry: "never", path: "/unsent-write", profileScoped: false }), error => {
        assert.equal(error instanceof ApiError && error.failure.kind, "network");
        assert.equal(writeMayHaveApplied(error), false);
        return true;
    });
    assert.equal(h.fake.requests.filter(request => request.path === "/unsent-write").length, 0);
    assert.equal(h.core.session.signedIn, true);
});
test("retiring A after B caches content preserves B's snapshot and fences A's held read", async () => {
    const h = await connected(); await signIn(h);
    const store = h.storage;
    const aScope = [h.core.server.serverId, h.core.session.account!.id, "profile"];
    const a = new BrowseCache(store, aScope, h.core.session.authoritySignal);
    await a.read(spec, async request => request.decode({ title: "A private" }));
    let finish = (): void => {};
    const held = a.read(spec, async request => { await new Promise<void>(resolve => { finish = resolve; }); return request.decode({ title: "A late" }); });
    const bScope = [h.core.server.serverId, "B", "profile"];
    const b = new BrowseCache(store, bScope, new AbortController().signal);
    assert.equal(b.peek(spec), undefined);
    await assert.rejects(b.read(spec, offline));
    await b.read(spec, async request => request.decode({ title: "B private" }));
    await h.core.session.logout(); finish(); await held;
    assert.deepEqual(new BrowseCache(store, bScope, new AbortController().signal).peek(spec), { title: "B private" });
    assert.deepEqual(await b.read(spec, offline), { title: "B private" });
});
test("Details reads touch LRU order and retain relative artwork in memory", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    const item = (id: number): RequestSpec<unknown> => ({ ...spec, path: `/catalog/items/${id}` });
    for (let id = 0; id < 20; id++) await cache.read(item(id), async request => request.decode({ poster_url: "/api/v2/images/poster" }));
    assert.deepEqual(cache.peek(item(0)), { poster_url: "/api/v2/images/poster" });
    await cache.read(item(20), async request => request.decode({}));
    assert.ok(cache.peek(item(0)));
    assert.equal(cache.peek(item(1)), undefined);
});
test("Details LRU touches protect a visited title from the next insertion", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    const item = (id: number): RequestSpec<unknown> => ({ ...spec, path: `/catalog/items/${id}` });
    for (let id = 0; id < 20; id++) await cache.read(item(id), async request => request.decode(id));
    assert.equal(cache.peek(item(0)), 0);
    await cache.read(item(20), async request => request.decode(20));
    assert.equal(cache.peek(item(0)), 0);
    assert.equal(cache.peek(item(1)), undefined);
});
test("enrichment transport failures cannot displace Home recovery", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({}));
    await cache.read(spec, offline);
    for (let id = 0; id < 40; id++) await assert.rejects(cache.read({ ...spec, path: `/catalog/items/${id}` }, offline));
    assert.equal(cache.isOffline(spec), true);
});
test("recovery drops a removed version selection", async () => {
    const h = await connected(); await signIn(h);
    const detail = decodeItemDetail(fixture("get_catalog_item_ok"));
    const state = new DetailsState(detail, h.core.session, () => {}, async () => {});
    state.selectedFileId = "removed-file";
    state.acceptDetail(detail);
    assert.equal(state.selectedFileId, undefined);
});
const signedHome = {
    sections: [{ id: "recent", title: "Recently Added", access_token: "token-secret", items: [
        { id: "a", title: "A", poster_url: "/api/v2/artwork/items/a/poster/w500.r1.webp?exp=99&sig=sig-secret", backdrop_url: "https://s3.private.test/items/a/backdrop/w1280.r1.webp?X-Amz-Signature=amz-secret", logo_url: "/api/v2/artwork/items/a/logo/original.r1.png?exp=99&sig=sig-secret", stream_url: "/stream?token=stream-secret" },
        { id: "b", title: "B" },
    ] }],
};
const secrets = /secret|sig=|https:|\/api\/v2|artwork/;
const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test("a cold start restores snapshot artwork from protected storage, never public storage", async () => {
    const store = storage(); const keyManager = new FakeKeyManager();
    const cache = new BrowseCache(store, scope, new AbortController().signal, keyManager);
    await cache.read(spec, async request => request.decode(signedHome));
    await settled();
    assert.doesNotMatch([...store.values.values()].join(), secrets);
    assert.doesNotMatch([...keyManager.items.values()].join(), /token-secret|stream-secret|Recently Added|"title"/);
    const failing = async (): Promise<never> => { throw new ApiError({ kind: "http", status: 500, retryAfterSeconds: undefined }); };
    const cold = new BrowseCache(store, scope, new AbortController().signal, keyManager);
    const item = signedHome.sections[0]!.items[0]!;
    assert.deepEqual(cold.peek(spec), { sections: [{ id: "recent", title: "Recently Added", items: [
        { id: "a", title: "A", poster_url: item.poster_url, backdrop_url: item.backdrop_url, logo_url: item.logo_url },
        { id: "b", title: "B" },
    ] }] });
    await assert.rejects(cold.read(spec, failing));
});

test("snapshot artwork only returns to its own scope and unchanged snapshot", async () => {
    const store = storage(); const keyManager = new FakeKeyManager();
    await new BrowseCache(store, scope, new AbortController().signal, keyManager).read(spec, async request => request.decode(signedHome));
    await settled();
    const saved = JSON.parse(store.values.get("silo.browseSnapshots.v1")!);
    saved.entries[0][1] = saved.entries[0][1].replace('"A"', '"Changed"');
    store.setItem("silo.browseSnapshots.v1", JSON.stringify(saved));
    assert.doesNotMatch(JSON.stringify(new BrowseCache(store, scope, new AbortController().signal, keyManager).peek(spec)), secrets);
    new BrowseCache(store, ["server", "account", "other"], new AbortController().signal, keyManager);
    assert.equal(keyManager.items.size, 0);
});

test("authority end and account removal remove protected snapshot artwork", async () => {
    for (const end of ["authority", "account"] as const) {
        const store = storage(); const keyManager = new FakeKeyManager(); const authority = new AbortController();
        await new BrowseCache(store, scope, authority.signal, keyManager).read(spec, async request => request.decode(signedHome));
        await settled();
        assert.equal(keyManager.items.size, 1);
        if (end === "authority") authority.abort(); else clearBrowseCache(store, ["server", "account"], keyManager);
        assert.equal(keyManager.items.size, 0);
    }
});

test("a retired owner's late failed save leaves the next owner's artwork", async () => {
    const store = storage(); const keyManager = new FakeKeyManager(); const first = new AbortController();
    const retired = keyManager.holdSaves();
    await new BrowseCache(store, scope, first.signal, keyManager).read(spec, async request => request.decode(signedHome));
    first.abort();
    const current = keyManager.holdSaves();
    const next = ["server", "account", "next"] as const;
    await new BrowseCache(store, next, new AbortController().signal, keyManager).read(spec, async request => request.decode(signedHome));
    current.release(); retired.release(); await settled();
    assert.match(keyManager.items.get("silo.browseArtwork.v1") ?? "", /next/);
    assert.match(JSON.stringify(new BrowseCache(store, next, new AbortController().signal, keyManager).peek(spec)), /sig-secret/);
});

test("artwork is saved again after a public storage failure removed it", async () => {
    const store = storage(); const keyManager = new FakeKeyManager(); let fail = false;
    const flaky = { ...store, setItem: (key: string, value: string) => { if (fail) throw new Error("QuotaExceededError"); store.setItem(key, value); } };
    const cache = new BrowseCache(flaky, scope, new AbortController().signal, keyManager);
    const home = async (request: RequestSpec<unknown>): Promise<unknown> => request.decode(signedHome);
    await cache.read(spec, home); await settled();
    fail = true; await cache.read(spec, home);
    assert.equal(keyManager.items.size, 0);
    fail = false; await cache.read(spec, home); await settled();
    assert.match(JSON.stringify(new BrowseCache(store, scope, new AbortController().signal, keyManager).peek(spec)), /sig-secret/);
});

test("a save still pending when public storage fails cannot leave artwork without its snapshot", async () => {
    const store = storage(); const keyManager = new FakeKeyManager(); let fail = false;
    const flaky = { ...store, setItem: (key: string, value: string) => { if (fail) throw new Error("QuotaExceededError"); store.setItem(key, value); } };
    const cache = new BrowseCache(flaky, scope, new AbortController().signal, keyManager);
    const held = keyManager.holdSaves();
    await cache.read(spec, async request => request.decode(signedHome));
    fail = true; await cache.read(spec, async request => request.decode(signedHome));
    held.release(); await settled();
    assert.equal(store.values.size, 0);
    assert.equal(keyManager.items.size, 0);
});

test("cached responses survive a new owner, remain available offline and recover", async () => {
    const store = storage();
    const cache = new BrowseCache(store, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Saved" }));
    const restored = new BrowseCache(store, scope, new AbortController().signal);
    assert.deepEqual(restored.peek(spec), { title: "Saved" });
    assert.deepEqual(await restored.read(spec, offline), { title: "Saved" });
    assert.equal(restored.offline, true);
    await restored.read(spec, async request => request.decode({ title: "Fresh" }));
    assert.equal(restored.offline, false);
    assert.deepEqual(restored.peek(spec), { title: "Fresh" });
});
test("server, account and profile each isolate content", async () => {
    for (const dimension of [0, 1, 2]) {
        const store = storage();
        const cache = new BrowseCache(store, scope, new AbortController().signal);
        await cache.read(spec, async request => request.decode({ title: "Private" }));
        const other: string[] = [...scope]; other[dimension] = "other";
        const changed = new BrowseCache(store, other, new AbortController().signal);
        assert.equal(changed.peek(spec), undefined);
        assert.equal(new BrowseCache(store, scope, new AbortController().signal).peek(spec), undefined);
    }
});
test("authority end clears snapshots and fences late answers, including sign-out", async () => {
    const store = storage(); const authority = new AbortController();
    const cache = new BrowseCache(store, scope, authority.signal);
    await cache.read(spec, async request => request.decode({ title: "Private" }));
    let finish: (() => void) | undefined;
    const late = cache.read(spec, async request => { await new Promise<void>(resolve => { finish = resolve; }); return request.decode({ title: "Late" }); });
    authority.abort(); finish?.(); await late;
    assert.equal(cache.peek(spec), undefined);
    assert.equal(new BrowseCache(store, scope, new AbortController().signal).peek(spec), undefined);
});
test("account removal clears snapshots", async () => {
    const store = storage(); const cache = new BrowseCache(store, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Private" }));
    clearBrowseCache(store);
    assert.equal(cache.peek(spec), undefined);
    assert.equal(new BrowseCache(store, scope, new AbortController().signal).peek(spec), undefined);
});
test("snapshots omit credentials and signed URLs, and details stay in memory", async () => {
    const store = storage(); const cache = new BrowseCache(store, scope, new AbortController().signal);
    const value = { title: "Safe", poster_url: "https://image.invalid/poster?signature=private", access_token: "private", nested: { url: "https://image.invalid/private" } };
    await cache.read(spec, async request => request.decode(value));
    assert.doesNotMatch([...store.values.values()].join(), /private|https:/);
    assert.deepEqual(cache.peek(spec), { title: "Safe", poster_url: value.poster_url, nested: {} });
    const detail: RequestSpec<unknown> = { ...spec, path: "/catalog/items/movie?image_size=large" };
    await cache.read(detail, async request => request.decode({ title: "Detail" }));
    assert.deepEqual(cache.peek(detail), { title: "Detail" });
    assert.equal(new BrowseCache(store, scope, new AbortController().signal).peek(detail), undefined);
});
test("cache is bounded and optional storage failure never breaks reads", async () => {
    const broken = { getItem: () => { throw Error("denied"); }, setItem: () => { throw Error("quota"); }, removeItem: () => { throw Error("denied"); } };
    const cache = new BrowseCache(broken, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Saved" }));
    assert.deepEqual(await cache.read(spec, offline), { title: "Saved" });
    for (let index = 0; index < 40; index++) await cache.read({ ...spec, path: `/catalog/items/${index}` }, async request => request.decode(index));
    assert.equal(cache.peek({ ...spec, path: "/catalog/items/0" }), undefined);
    assert.equal(cache.peek({ ...spec, path: "/catalog/items/39" }), 39);
    await cache.read(spec, async request => request.decode("x".repeat(2 * 1024 * 1024)));
    assert.equal(cache.peek(spec), undefined);
});
test("HTTP failures, cancellation and uncached operations never use fallback", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Saved" }));
    for (const failure of [{ kind: "http", status: 403, retryAfterSeconds: undefined }, { kind: "aborted" }] as const) {
        await assert.rejects(cache.read(spec, async () => { throw new ApiError(failure); }));
    }
    await assert.rejects(cache.read({ ...spec, method: "POST" }, offline));
});

test("a successful sibling request cannot hide a response still using fallback", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Saved" }));
    await cache.read(spec, offline);
    await cache.read({ ...spec, path: "/user/libraries" }, async request => request.decode([]));
    assert.equal(cache.offline, true);
    await cache.read(spec, async request => request.decode({ title: "Fresh" }));
    assert.equal(cache.offline, false);
});

test("metadata invalidation fences older reads and rejects malformed optional snapshots", async () => {
    const store = storage(); const cache = new BrowseCache(store, scope, new AbortController().signal);
    let finish: (() => void) | undefined;
    const pending = cache.read(spec, async request => { await new Promise<void>(resolve => { finish = resolve; }); return request.decode({ title: "Old" }); });
    cache.invalidate(); finish?.(); await pending;
    assert.equal(cache.peek(spec), undefined);
    store.setItem("silo.browseSnapshots.v1", "invalid json");
    const restored = new BrowseCache(store, scope, new AbortController().signal);
    assert.equal(restored.peek(spec), undefined);
    assert.equal(store.values.size, 0);
});

for (const status of [403, 404]) for (const invalidation of ["full", "key", "group"]) test(`a late Home ${status} after ${invalidation} invalidation keeps the newer snapshot`, async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const identity = [h.fake.serverId, session.account!.id, "p-owner"];
    const cache = browseCache(h.storage, identity, session.authoritySignal);
    const home = operations.listHomeSections();
    const read = () => cache.read(home, request => session.call({ ...request, profileScoped: true }));
    h.fake.script(home.path, { status }, { status: 200, body: fixture("list_home_sections_ok") }, { status });
    const held = h.fake.hold(home.path);
    const late = read();
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    if (invalidation === "full") cache.invalidate();
    else if (invalidation === "key") cache.discard(home);
    else cache.discardMany([home, operations.listUserLibraries()]);
    assert.equal((await read()).length, 1);
    held.release();
    await assert.rejects(late, error => error instanceof ApiError && error.status === status);
    const reopened = () => new BrowseCache(h.storage, identity, new AbortController().signal).peek(home);
    assert.equal(cache.peek(home)?.[0]?.id, "continue_watching");
    assert.equal(reopened()?.[0]?.id, "continue_watching");
    await assert.rejects(read(), error => error instanceof ApiError && error.status === status);
    assert.equal(cache.peek(home), undefined);
    assert.equal(reopened(), undefined);
});

async function homeCacheFixture() {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    const select = (id: string) => {
        session.setProfile({ id, token: undefined }, "profile_selected");
        const identity = [h.fake.serverId, session.account!.id, id];
        const cache = browseCache(h.storage, identity, session.authoritySignal);
        return {
            cache,
            read: (signal?: AbortSignal) => cache.read({ ...spec, retry: "never", timeoutMs: 100, ...(signal === undefined ? {} : { signal }) },
                request => session.call({ ...request, profileScoped: true })),
            reopen: () => new BrowseCache(h.storage, identity, new AbortController().signal).peek(spec),
        };
    };
    return { ...h, select };
}

const homeReply = (title: string) => ({ status: 200, body: { title } });
const cutHomeReply = { status: 200, text: '{"title":', cut: true };

for (const status of [403, 404]) test(`a Browse fallback cannot overrule a pending direct Home ${status}`, async () => {
    const h = await homeCacheFixture();
    const { cache, read, reopen } = h.select("p-owner");
    h.fake.script(spec.path, homeReply("Saved"), { status }, cutHomeReply);
    const saved = await read();
    const held = h.fake.hold(spec.path);
    const refusal = assert.rejects(h.core.session.call({ ...spec, profileScoped: true }), error => error instanceof ApiError && error.status === status);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    assert.deepEqual(await read(), saved);
    assert.equal(cache.isOffline(spec), true);
    assert.deepEqual(reopen(), saved);
    held.release();
    await refusal;
    assert.equal(cache.peek(spec), undefined);
    assert.equal(reopen(), undefined);
    assert.equal(cache.isOffline(spec), false);
    assert.equal(h.fake.requests.filter(request => request.path === spec.path).length, 3);
});

test("a late direct Home 404 leaves a newer Browse refresh in memory and on disk", async () => {
    const h = await homeCacheFixture();
    const { cache, read, reopen } = h.select("p-owner");
    h.fake.script(spec.path, { status: 404 }, homeReply("Fresh"));
    const held = h.fake.hold(spec.path);
    const refusal = assert.rejects(h.core.session.call({ ...spec, profileScoped: true }), error => error instanceof ApiError && error.status === 404);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    assert.deepEqual(await read(), { title: "Fresh" });
    held.release();
    await refusal;
    assert.deepEqual(cache.peek(spec), { title: "Fresh" });
    assert.deepEqual(reopen(), { title: "Fresh" });
    assert.equal(h.fake.requests.filter(request => request.path === spec.path).length, 2);
});

test("a Browse refresh can replace refused data but cannot overrule a newer direct refusal", async () => {
    const h = await homeCacheFixture();
    const { cache, read, reopen } = h.select("p-owner");
    const refused = () => assert.rejects(h.core.session.call({ ...spec, profileScoped: true }), error => error instanceof ApiError && error.status === 404);
    h.fake.script(spec.path, homeReply("Saved"), { status: 404 }, homeReply("Fresh"), { status: 404 });
    await read();
    const first = h.fake.hold(spec.path);
    const older = refused();
    const middle = h.fake.hold(spec.path);
    const refresh = read();
    const last = h.fake.hold(spec.path);
    const newer = refused();
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 3);
    first.release();
    await older;
    assert.equal(cache.peek(spec), undefined);
    middle.release();
    assert.deepEqual(await refresh, { title: "Fresh" });
    assert.deepEqual(reopen(), { title: "Fresh" });
    last.release();
    await newer;
    assert.equal(cache.peek(spec), undefined);
    assert.equal(reopen(), undefined);
    assert.equal(h.fake.requests.filter(request => request.path === spec.path).length, 4);
});

for (const failure of ["network", "timeout"] as const) test(`a late ${failure} does not mark a newer successful snapshot offline`, async () => {
    const h = await homeCacheFixture();
    const { cache, read, reopen } = h.select("p-owner");
    h.fake.script(spec.path, cutHomeReply, homeReply("Fresh"));
    const hold = h.fake.hold(spec.path);
    const late = assert.rejects(read(), error => error instanceof ApiError && error.failure.kind === failure);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    assert.deepEqual(await read(), { title: "Fresh" });
    if (failure === "timeout") await h.clock.advance(100);
    hold.release();
    await late;
    assert.equal(cache.isOffline(spec), false);
    assert.deepEqual(cache.peek(spec), { title: "Fresh" });
    assert.deepEqual(reopen(), { title: "Fresh" });

    const retryHold = h.fake.hold(spec.path);
    h.fake.script(spec.path, cutHomeReply, homeReply("Recovered"));
    const retry = read();
    await h.clock.advance(failure === "timeout" ? 100 : 0);
    retryHold.release();
    assert.deepEqual(await retry, { title: "Fresh" });
    assert.equal(cache.isOffline(spec), true);
    assert.deepEqual(await read(), { title: "Recovered" });
    assert.equal(cache.isOffline(spec), false);
});

test("a late success preserves a newer offline state and snapshot", async () => {
    const h = await homeCacheFixture();
    const { cache, read, reopen } = h.select("p-owner");
    h.fake.script(spec.path, homeReply("Saved"), homeReply("Late"), cutHomeReply);
    await read();
    const hold = h.fake.hold(spec.path);
    const late = read();
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    assert.deepEqual(await read(), { title: "Saved" });
    assert.equal(cache.isOffline(spec), true);
    hold.release();
    assert.deepEqual(await late, { title: "Late" });
    assert.equal(cache.isOffline(spec), true);
    assert.deepEqual(cache.peek(spec), { title: "Saved" });
    assert.deepEqual(reopen(), { title: "Saved" });
});

const lateHomeReplies = [
    { name: "success", reply: homeReply("Late") },
    { name: "403", reply: { status: 403 } },
    { name: "404", reply: { status: 404 } },
    { name: "network failure", reply: cutHomeReply },
    { name: "timeout", reply: cutHomeReply },
];

for (const { name, reply } of lateHomeReplies) for (const cancellation of ["caller abort", "Authority change"]) {
    test(`a held Home ${name} cannot affect the snapshot after ${cancellation}`, async () => {
        const h = await homeCacheFixture();
        const first = h.select("p-owner");
        const offlineBefore = name !== "network failure" && name !== "timeout";
        h.fake.script(spec.path, homeReply("Saved"), ...(offlineBefore ? [cutHomeReply] : []), reply);
        await first.read();
        if (offlineBefore) await first.read();
        assert.equal(first.cache.isOffline(spec), offlineBefore);
        const caller = new AbortController();
        const hold = h.fake.hold(spec.path, true);
        const late = assert.rejects(first.read(caller.signal), error => error instanceof ApiError && error.aborted);
        await h.clock.advance(0);
        assert.equal(h.fake.heldReplies, 1);
        if (name === "timeout") await h.clock.advance(100);
        let current = first;
        let title = "Saved";
        if (cancellation === "caller abort") caller.abort();
        else {
            current = h.select("p-kid");
            title = "New";
            h.fake.script(spec.path, homeReply(title), ...(offlineBefore ? [cutHomeReply] : []));
            await current.read();
            if (offlineBefore) await current.read();
        }
        hold.release();
        await late;
        if (current !== first) {
            assert.equal(first.cache.peek(spec), undefined);
            assert.equal(first.cache.offline, false);
        }
        assert.equal(current.cache.isOffline(spec), offlineBefore);
        assert.deepEqual(current.cache.peek(spec), { title });
        assert.deepEqual(current.reopen(), { title });
    });
}

test("a series refusal removes its cached sibling unless that response has been refreshed", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    const item = operations.getCatalogItem("series:s1");
    const seasons = operations.listSeriesSeasons("series:s1");
    const cacheItem = () => cache.read(item, async request => request.decode(fixture("get_catalog_item_ok")));
    const refusal = new ApiError({ kind: "http", status: 404, retryAfterSeconds: undefined });
    await cacheItem();
    let release!: () => void;
    const staleSibling = cache.read(seasons, async () => {
        await new Promise<void>(resolve => { release = resolve; });
        throw refusal;
    }, item);
    const refreshed = await cacheItem();
    release();
    await assert.rejects(staleSibling, refusal);
    assert.deepEqual(cache.peek(item), refreshed);
    await assert.rejects(cache.read(seasons, async () => { throw refusal; }, item), refusal);
    assert.equal(cache.peek(item), undefined);
});

test("a refused title leaves memory and the persisted snapshot, and a transport failure does not", async () => {
    const store = storage();
    const cache = new BrowseCache(store, scope, new AbortController().signal);
    const detail: RequestSpec<unknown> = { ...spec, path: "/catalog/items/movie%3Am0001" };
    const seasons: RequestSpec<unknown> = { ...spec, path: "/catalog/series/series%3As1/seasons" };
    await cache.read(spec, async request => request.decode({ title: "Home" }));
    await cache.read(detail, async request => request.decode({ title: "Secret" }));
    await cache.read(seasons, async request => request.decode([{ number: 1 }]));
    assert.deepEqual(await cache.read(detail, offline), { title: "Secret" });
    cache.discard(detail);
    cache.discard(seasons);
    assert.equal(cache.peek(detail), undefined);
    assert.equal(cache.peek(seasons), undefined);
    assert.deepEqual(cache.peek(spec), { title: "Home" });
    await assert.rejects(cache.read(detail, offline));
    const restored = new BrowseCache(store, scope, new AbortController().signal);
    assert.equal(restored.peek(detail), undefined);
    assert.equal(restored.peek(seasons), undefined);
    assert.deepEqual(restored.peek(spec), { title: "Home" });
    assert.doesNotMatch([...store.values.values()].join(), /Secret/);
});

test("Details access refusals discard the previously cached response", async () => {
    const cache = new BrowseCache(undefined, scope, new AbortController().signal);
    const detail: RequestSpec<unknown> = { ...spec, path: "/catalog/items/movie" };
    for (const status of [403, 404]) {
        await cache.read(detail, async request => request.decode({ title: "Saved" }));
        await assert.rejects(cache.read(detail, async () => { throw new ApiError({ kind: "http", status, retryAfterSeconds: undefined }); }));
        assert.equal(cache.peek(detail), undefined);
    }
});

test("an HTTP refusal durably removes a persisted snapshot", async () => {
    const store = storage(); const cache = new BrowseCache(store, scope, new AbortController().signal);
    await cache.read(spec, async request => request.decode({ title: "Private" }));
    await assert.rejects(cache.read(spec, async () => { throw new ApiError({ kind: "http", status: 403, retryAfterSeconds: undefined }); }));
    assert.equal(new BrowseCache(store, scope, new AbortController().signal).peek(spec), undefined);
});

test("expired credentials still permit cached fallback when refresh cannot reach the server", async () => {
    const h = await connected(); await signIn(h);
    h.core.session.setProfile({ id: "p-owner", token: "proof" }, "profile_selected");
    const cache = new BrowseCache(h.storage, scope, h.core.session.authoritySignal);
    await cache.read(spec, async request => request.decode({ title: "Saved" }));
    await h.clock.advance(3600 * 1000);
    h.fake.script("/auth/refresh", { status: 503, body: {} });
    h.fake.dropNextAnswer("/auth/refresh");
    const value = await cache.read(spec, request => h.core.session.call({ ...request, profileScoped: true }));
    assert.deepEqual(value, { title: "Saved" });
    assert.equal(cache.offline, true);
});

test("fresh series metadata resets next-episode state owned by the cached play target", async () => {
    const h = await connected(); await signIn(h);
    const detail = { ...decodeItemDetail(fixture("get_catalog_item_ok")), type: "series" as const, playContentId: "episode:old" };
    const state = new DetailsState(detail, h.core.session, () => {}, async () => {});
    state.nextEpisode = { ...detail, id: "episode:old", type: "episode" };
    state.nextEpisodeLoading = true;
    state.nextEpisodeFailed = true;
    state.acceptDetail({ ...detail, playContentId: "episode:new" });
    assert.equal(state.nextEpisode, undefined);
    assert.equal(state.nextEpisodeLoading, false);
    assert.equal(state.nextEpisodeFailed, false);
});

const movie = decodeItemDetail(fixture("get_catalog_item_ok"));

/** Personal and similar reads answer directly. Every other read is a transport failure. */
function supportingVisits(status: number): { refuse(next: "personal" | "similar" | "offline"): void; open(previous?: DetailsState): Promise<DetailsState> } {
    let phase: "warm" | "personal" | "similar" | "offline" = "warm";
    const session = { onAuthorityChange: () => () => {}, call: async <T>(request: RequestSpec<T>): Promise<T> => {
        const path = request.path;
        const personal = path === "/capabilities/personal-lists" || path.includes("/membership");
        const similar = path.startsWith("/recommendations/similar/");
        if (phase === "offline" || (!personal && !similar)) throw new ApiError({ kind: "network" });
        if ((phase === "personal" && personal) || (phase === "similar" && similar)) throw new ApiError({ kind: "http", status, retryAfterSeconds: undefined });
        if (path === "/capabilities/personal-lists") return true as T;
        if (personal) return { id: movie.id, member: true } as T;
        return { items: [{ id: "movie:related" }] } as T;
    } } as unknown as NativeSession;
    return {
        refuse(next) { phase = next; },
        async open(previous) {
            const state = new DetailsState(movie, session, () => {}, async () => {});
            state.restore(previous);
            state.start();
            await settle();
            return state;
        },
    };
}

for (const status of [403, 404, 501] as const) test(`personal HTTP ${status} cannot return from cache after an offline revisit`, async () => {
    const visits = supportingVisits(status);
    const warm = await visits.open();
    assert.equal(warm.personalSupported, true);
    assert.equal(warm.values.get("favorites"), true);
    assert.equal(warm.related?.[0]?.id, "movie:related");
    visits.refuse("personal");
    const refused = await visits.open(warm);
    if (status === 403) assert.equal(refused.personalFailed, true);
    else assert.equal(refused.personalSupported, false, "an explicit personal refusal marks the lists unsupported");
    assert.equal(refused.related?.[0]?.id, "movie:related", "a personal refusal leaves the similar response");
    visits.refuse("offline");
    const revisit = await visits.open(refused);
    if (status === 403) assert.equal(revisit.personalFailed, true, "cached personal capability must not count as a fresh success");
    else assert.equal(revisit.personalSupported, false, "unsupported personal lists must not reappear from cache");
    assert.equal(revisit.relatedFailed, false);
    assert.equal(revisit.related?.[0]?.id, "movie:related");
    warm.stop(); refused.stop(); revisit.stop();
});

for (const status of [403, 404] as const) test(`similar HTTP ${status} cannot return from cache after an offline revisit`, async () => {
    const visits = supportingVisits(status);
    const warm = await visits.open();
    visits.refuse("similar");
    const refused = await visits.open(warm);
    assert.equal(refused.relatedFailed, true);
    assert.equal(refused.personalSupported, true, "a similar refusal leaves personal responses");
    visits.refuse("offline");
    const revisit = await visits.open(refused);
    assert.equal(revisit.relatedFailed, true, "a refused similar response must not come back offline");
    assert.equal(revisit.personalSupported, true);
    assert.equal(revisit.personalFailed, false);
    assert.equal(revisit.values.get("favorites"), true);
    warm.stop(); refused.stop(); revisit.stop();
});

test("a network failure keeps cached personal and supporting responses", async () => {
    const visits = supportingVisits(404);
    const warm = await visits.open();
    visits.refuse("offline");
    const revisit = await visits.open(warm);
    assert.equal(revisit.personalSupported, true);
    assert.equal(revisit.personalFailed, false);
    assert.equal(revisit.values.get("favorites"), true);
    assert.equal(revisit.values.get("watchlist"), true);
    assert.equal(revisit.relatedFailed, false);
    assert.equal(revisit.related?.[0]?.id, "movie:related");
    assert.equal(revisit.offline, true);
    warm.stop(); revisit.stop();
});
