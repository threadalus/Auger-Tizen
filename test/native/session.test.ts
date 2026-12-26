import assert from "node:assert/strict";
import { connect } from "../../src/session/core.ts";
import { BrowseCache, browseCache } from "../../src/session/browseCache.ts";

test("saved account restores without waiting for discovery", async () => {
    const h = await connected();
    await signIn(h);
    let fetched = false;
    const result = await connect(h.fake.origin, {
        fetch: () => { fetched = true; return new Promise<Response>(() => {}); }, allowOfflineRestore: true, publicStorage: h.storage,
        keyManager: h.keyManager, randomBytes: bytes => bytes.fill(0xab),
        deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
    });
    assert.equal(fetched, false, "paint-first restore must not await discovery");
    assert.equal(result.status, "connected");
    if (result.status === "connected") assert.equal(result.localRestore, true);
});

for (const status of [403, 404]) test(`a catalog ${status} outside Browse evicts only the current title`, async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const cache = browseCache(h.storage, [h.fake.serverId, session.account!.id, "p-owner"], session.authoritySignal);
    const item = operations.getCatalogItem("movie:heat-1995");
    const home = operations.listHomeSections();
    await cache.read(home, async request => request.decode(fixture("list_home_sections_ok")));
    const call = { ...item, profileScoped: true, retry: "never" as const };
    const refused = problem(status, "catalog_refused", "Catalog refused");
    h.fake.script(item.path, refused, { status: 200, body: fixture("get_catalog_item_ok") });
    const held = h.fake.hold(item.path);
    const late = session.call(call);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    const fresh = await cache.read(item, request => session.call({ ...request, profileScoped: true }));
    held.release();
    await assert.rejects(late, error => error instanceof ApiError && error.status === status);
    assert.deepEqual(cache.peek(item), fresh);
    h.fake.dropNextAnswer(item.path);
    await assert.rejects(session.call(call), error => error instanceof ApiError && error.failure.kind === "network");
    assert.equal(cache.isOffline(item), false);
    assert.deepEqual(cache.peek(item), fresh);
    h.fake.script(item.path, refused);
    await assert.rejects(session.call(call), error => error instanceof ApiError && error.status === status);
    assert.equal(cache.peek(item), undefined);
    assert.equal(cache.peek(home)?.length, 1);

    h.fake.script(item.path, { status: 200, body: fixture("get_catalog_item_ok") });
    assert.deepEqual(await session.call(call), fresh);
    assert.equal(cache.peek(item), undefined, "a shared session read does not populate Browse snapshots");
});

test("a session refusal outside Browse removes the saved response from disk", async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const scope = [h.fake.serverId, session.account!.id, "p-owner"];
    const cache = new BrowseCache(h.storage, scope, new AbortController().signal);
    const home = operations.listHomeSections();
    const libraries = operations.listUserLibraries();
    await cache.read(home, async request => request.decode(fixture("list_home_sections_ok")));
    await cache.read(libraries, async request => request.decode(fixture("user_libraries")));
    h.fake.script(home.path, problem(404, "home_refused", "Home refused"));
    await assert.rejects(session.call({ ...home, profileScoped: true }), error => error instanceof ApiError && error.status === 404);
    cache.close();
    const reopened = new BrowseCache(h.storage, scope, new AbortController().signal);
    assert.equal(reopened.peek(home), undefined);
    assert.ok(reopened.peek(libraries)?.length);
});

test("a failed direct catalog read leaves a pending Browse snapshot read active", async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const cache = browseCache(h.storage, [h.fake.serverId, session.account!.id, "p-owner"], session.authoritySignal);
    const call = { ...operations.getCatalogItem("movie:heat-1995"), profileScoped: true, retry: "never" as const };
    const hold = h.fake.hold(call.path);
    h.fake.script(call.path, { status: 200, body: fixture("get_catalog_item_ok") });
    const reading = cache.read(call, request => session.call({ ...request, profileScoped: true }));
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    h.fake.dropNextAnswer(call.path);
    await assert.rejects(session.call(call), error => error instanceof ApiError && error.failure.kind === "network");
    hold.release();
    const fresh = await reading;
    assert.deepEqual(cache.peek(call), fresh);
});

test("a direct seasons denial survives an in-flight item read falling back offline", async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const cache = session.browseCache!;
    const item = { ...operations.getCatalogItem("series:s1"), retry: "never" as const };
    const seasons = operations.listSeriesSeasons("series:s1");
    const read = () => cache.read(item, request => session.call({ ...request, profileScoped: true }), seasons);
    h.fake.script(item.path, { status: 200, body: { ...fixture("get_catalog_item_ok"), type: "series", content_id: "series:s1" } }, { status: 200, cut: true });
    h.fake.script(seasons.path, { status: 200, body: fixture("list_series_seasons_ok") }, problem(403, "seasons_refused", "Seasons refused"));
    const saved = await read();
    await cache.read(seasons, request => session.call({ ...request, profileScoped: true }), item);
    assert.ok(cache.peek(seasons)?.length);
    const hold = h.fake.hold(item.path);
    const pending = read();
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    await assert.rejects(session.call({ ...seasons, profileScoped: true }), error => error instanceof ApiError && error.status === 403);
    assert.equal(cache.peek(seasons), undefined);
    hold.release();
    assert.deepEqual(await pending, saved);
    assert.equal(cache.isOffline(item), true);
    assert.equal(cache.peek(seasons), undefined);
    const reads = h.fake.requests.map(request => request.path).filter(path => path === item.path || path === seasons.path);
    assert.deepEqual(reads, [item.path, seasons.path, item.path, seasons.path]);
});

test("an item read leaves a pending shared seasons refusal active", async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const cache = browseCache(h.storage, [h.fake.serverId, session.account!.id, "p-owner"], session.authoritySignal);
    const item = operations.getCatalogItem("series:s1");
    const seasons = operations.listSeriesSeasons("series:s1");
    await cache.read(seasons, async request => request.decode(fixture("list_series_seasons_ok")));
    assert.ok(cache.peek(seasons)?.length);

    h.fake.script(seasons.path, problem(404, "seasons_refused", "Seasons refused"));
    const hold = h.fake.hold(seasons.path);
    const refusal = assert.rejects(session.call({ ...seasons, profileScoped: true }), error => error instanceof ApiError && error.status === 404);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    const fresh = await cache.read(item, async request => request.decode(fixture("get_catalog_item_ok")), seasons);
    hold.release();
    await refusal;
    assert.equal(cache.peek(seasons), undefined);
    assert.deepEqual(cache.peek(item), fresh);
});

for (const later of ["success", "network failure"] as const) test(`a later shared read with ${later} governs whether an older catalog refusal can evict`, async () => {
    const h = await connected(); await signIn(h);
    const session = h.core.session;
    session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
    const cache = browseCache(h.storage, [h.fake.serverId, session.account!.id, "p-owner"], session.authoritySignal);
    const item = operations.getCatalogItem("movie:heat-1995");
    const call = { ...item, profileScoped: true, retry: "never" as const };
    const body = fixture("get_catalog_item_ok");
    const saved = await cache.read(item, async request => request.decode(body));

    h.fake.script(item.path, problem(404, "catalog_refused", "Catalog refused"), { status: 200, body });
    const held = h.fake.hold(item.path);
    const refusal = assert.rejects(session.call(call), error => error instanceof ApiError && error.status === 404);
    await h.clock.advance(0);
    assert.equal(h.fake.heldReplies, 1);
    if (later === "success") {
        assert.deepEqual(await session.call(call), saved);
    } else {
        h.fake.dropNextAnswer(item.path);
        await assert.rejects(session.call(call), error => error instanceof ApiError && error.failure.kind === "network");
    }
    held.release();
    await refusal;
    assert.deepEqual(cache.peek(item), later === "success" ? saved : undefined);
});

test("offline restore keeps a deployment gate instead of reusing a live session", async () => {
    const h = await connected();
    await signIn(h);
    const live = h.core;
    const result = await connect(h.fake.origin, {
        fetch: () => Promise.reject(new TypeError("offline")), allowOfflineRestore: true, publicStorage: h.storage,
        keyManager: h.keyManager, randomBytes: bytes => bytes.fill(0xab),
        deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
        reuseAccount: () => live,
    });
    assert.equal(result.status, "connected");
    if (result.status === "connected") {
        assert.equal(result.localRestore, true);
        assert.notEqual(result.session, live.session);
    }
});

test("setup transport failure restores a saved account without starting device login", async () => {
    const h = await connected();
    await signIn(h);
    const codes = h.fake.devices.size;
    const deps = {
        fetch: (url: string, init: RequestInit) => new URL(url).pathname.endsWith("/system/setup")
            ? Promise.reject(new TypeError("offline setup")) : h.fake.fetch(url, init),
        publicStorage: h.storage, keyManager: h.keyManager, randomBytes: (bytes: Uint8Array) => bytes.fill(0xab),
        deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
    };
    const pending = connect(h.fake.origin, deps);
    await h.clock.advance(35000);
    const restored = await pending;
    assert.equal(restored.status, "connected");
    if (restored.status === "connected") {
        assert.equal(restored.restore, "signed_in");
        assert.equal(restored.session.account?.id, h.core.session.account?.id);
    }
    assert.equal(h.fake.devices.size, codes);
    const disabled = connect(h.fake.origin, { ...deps, allowOfflineRestore: false });
    await h.clock.advance(35000);
    assert.equal((await disabled).status, "unreachable");
    const online = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(online.core.restore, "signed_in", "a failed setup read must keep the saved vault");
});

test("discovery transport failure restores only an existing saved account without a device code", async () => {
    const h = await connected();
    await signIn(h);
    const deps = { fetch: async (): Promise<never> => { throw new TypeError("offline"); }, publicStorage: h.storage, keyManager: h.keyManager, randomBytes: (bytes: Uint8Array) => bytes.fill(0xab), deviceName: "TV", devicePlatform: "tizen", clock: h.clock };
    const pending = connect(h.fake.origin, deps);
    await h.clock.advance(35000);
    const result = await pending;
    assert.equal(result.status, "connected");
    if (result.status === "connected") {
        assert.equal(result.restore, "signed_in");
        assert.equal(result.session.account?.id, h.core.session.account?.id);
    }
    const first = connect("https://first-time.invalid", deps);
    await h.clock.advance(35000);
    assert.equal((await first).status, "unreachable");
    const online = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(online.core.restore, "signed_in", "network failure did not clear saved authority");
});
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { operations } from "../../src/api/operations.ts";
import type { ProfileSummary } from "../../src/contracts/v2/wire.ts";
import type { AuthorityChange, AuthorizedSpec } from "../../src/session/session.ts";
import { AccountDirectory } from "../../src/session/accounts.ts";
import { CredentialVault } from "../../src/session/credentialVault.ts";
import { openSecretStore, type SecretStore } from "../../src/session/secretStore.ts";
import { SessionError } from "../../src/session/session.ts";
import { FakeSilo, fixture, problem } from "./support/fakeSilo.ts";
import { connected, type Harness, latestDeviceCode, record, signIn } from "./support/harness.ts";

const probe: AuthorizedSpec<unknown> = { method: "GET", path: "/catalog/probe", retry: "safe", decode: (body) => body, profileScoped: true };

for (const status of [403, 404]) test(`setup refusal ${status} never falls back to a saved session`, async () => {
    const h = await connected(); await signIn(h);
    const codes = h.fake.devices.size;
    h.fake.script("/system/setup", problem(status, "forbidden", "Setup is unavailable"));
    const result = await connect(h.fake.origin, {
        fetch: h.fake.fetch, publicStorage: h.storage, keyManager: h.keyManager,
        randomBytes: bytes => bytes.fill(0xab), deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
    });
    assert.notEqual(result.status, "connected");
    assert.equal(h.fake.devices.size, codes);
    h.fake.scripted.delete("/system/setup");
    const online = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(online.core.restore, "signed_in");
});

for (const action of ["recovery retry", "Try Again", "automatic recovery", "background refresh", "token refresh", "media", "logout"]) {
    test(`offline restored ${action} never sends credentials to a changed deployment`, async () => {
        const h = await connected();
        await signIn(h);
        let online: FakeSilo | undefined;
        const pending = connect(h.fake.origin, {
            fetch: (url, init) => online ? online.fetch(url, init) : Promise.reject(new TypeError("offline")),
            publicStorage: h.storage, keyManager: h.keyManager, randomBytes: bytes => bytes.fill(0xab),
            deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
        });
        await h.clock.advance(35000);
        const restored = await pending;
        assert.equal(restored.status, "connected");
        if (restored.status !== "connected") return;
        const run = (): Promise<unknown> => action === "token refresh" ? restored.session.refresh()
            : action === "media" ? restored.session.mediaToken()
            : action === "logout" ? restored.session.logout() : restored.profiles.list();
        if (action !== "logout") {
            const offline = Promise.resolve().then(run).catch(() => undefined);
            await h.clock.advance(35000);
            await offline;
            assert.equal(restored.session.signedIn, true);
            assert.ok(h.keyManager!.items.size > 0, "network failure preserves the vault");
        }
        online = new FakeSilo(h.clock, "replacement");
        await Promise.resolve().then(run).catch(() => undefined);
        assert.ok(online.requests.every(request => request.headers.authorization === undefined && request.path !== "/auth/refresh"), "replacement receives no saved credentials");
        assert.equal(restored.session.signedIn, false);
        await restored.accounts.drain();
        assert.equal(h.keyManager!.items.size, 0);
        assert.equal(online.devices.size, 0, "identity verification never creates a device code");
    });
}

test("offline restored credentials resume after matching discovery", async () => {
    const h = await connected();
    await signIn(h);
    let online = false;
    const pending = connect(h.fake.origin, {
        fetch: (url, init) => online ? h.fake.fetch(url, init) : Promise.reject(new TypeError("offline")),
        publicStorage: h.storage, keyManager: h.keyManager, randomBytes: bytes => bytes.fill(0xab),
        deviceName: "TV", devicePlatform: "tizen", clock: h.clock,
    });
    await h.clock.advance(35000);
    const restored = await pending;
    assert.equal(restored.status, "connected");
    if (restored.status !== "connected") return;
    online = true;
    const before = h.fake.requests.length;
    await restored.profiles.list();
    assert.deepEqual(h.fake.requests.slice(before, before + 2).map(request => request.path), ["/system/info", "/system/identity"]);
    assert.equal(restored.session.signedIn, true);
    assert.equal((await restored.session.refresh()).status, "refreshed");
});
const owner: ProfileSummary = { id: "p-owner", name: "Laura", hasPin: false, isPrimary: true, isChild: false, avatarUrl: undefined };
const guest: ProfileSummary = { id: "p-guest", name: "Guest", hasPin: false, isPrimary: false, isChild: false, avatarUrl: undefined };

function isAborted(error: unknown): boolean {
    return error instanceof ApiError && error.aborted;
}

function probeProfiles(h: Harness): (string | undefined)[] {
    return h.fake.requests.filter((request) => request.path === "/catalog/probe").map((request) => request.headers["x-profile-id"]);
}

test("clearing a profile immediately after call prevents any dispatch under the cleared authority", async () => {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select(owner);
    const pending = h.core.session.call(probe);
    h.core.profiles.clear();
    await assert.rejects(pending, isAborted);
    assert.deepEqual(probeProfiles(h), []);
});

test("mediaToken rejects if its signal or authority changes during credential acquisition", async () => {
    const h = await connected();
    await signIn(h);
    const controller = new AbortController();
    const canceled = h.core.session.mediaToken(controller.signal);
    controller.abort();
    await assert.rejects(canceled, isAborted);

    h.core.profiles.select(owner);
    const stale = h.core.session.mediaToken();
    h.core.profiles.clear();
    await assert.rejects(stale, isAborted);
});

test("concurrent 401s share one refresh, and each request is replayed once with the new token", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    const results = await Promise.all([h.core.session.call(probe), h.core.session.call(probe), h.core.session.call(probe)]);
    assert.equal(results.length, 3);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1);
    const probes = h.fake.requests.filter((request) => request.path === "/catalog/probe");
    assert.equal(probes.length, 6);
    const replayed = probes.slice(3).map((request) => request.headers.authorization);
    assert.equal(new Set(replayed).size, 1);
    assert.notEqual(replayed[0], probes[0]?.headers.authorization);
});

test("a mutation that omits replayAfterRefresh is not resent after a 401 refresh", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    const bare: AuthorizedSpec<unknown> = {
        method: "POST",
        path: "/profiles",
        retry: "never",
        body: { name: "Garden" },
        decode: (body) => body,
        profileScoped: true,
    };
    await assert.rejects(h.core.session.call(bare), (error: unknown) => error instanceof ApiError && error.status === 401);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1);
    assert.equal(h.fake.requests.filter((request) => request.method === "POST" && request.path === "/profiles").length, 1, "mutations default to no replay after refresh");
});

test("createProfile's baked-in replayAfterRefresh:false is not resent after a 401 refresh", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    await assert.rejects(
        h.core.session.call({ ...operations.createProfile({ name: "Garden" }), profileScoped: true }),
        (error: unknown) => error instanceof ApiError && error.status === 401,
    );
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1);
    assert.equal(h.fake.requests.filter((request) => request.method === "POST" && request.path === "/profiles").length, 1, "createProfile must not replay after refresh");
});

test("domain-identity startPlayback with replayAfterRefresh:true is resent once after a 401 refresh", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    const body = {
        content_id: "movie:m0001",
        playback_attempt_id: "attempt-garden",
        client: { name: "auger", version: "0.0.0" },
    };
    await assert.rejects(
        h.core.session.call({ ...operations.startPlayback(body as never), profileScoped: true }),
        (error: unknown) => error instanceof ApiError,
    );
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1);
    assert.equal(
        h.fake.requests.filter((request) => request.method === "POST" && request.path === "/playback/start").length,
        2,
        "domain-identity playback may replay an identical body once after refresh",
    );
});

test("a refreshed pair is rotated into storage and survives a restart", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    await h.core.session.call(probe);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_in");
    await restarted.core.session.call(probe);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1, "the stored access token is current");
    assert.equal(h.keyManager?.items.size, 1, "one slot holds the record after rotation");
});

test("logout during an in-flight refresh clears local authority and the refresh cannot resurrect it", async () => {
    const h = await connected();
    await signIn(h);
    const changes: AuthorityChange[] = [];
    h.core.session.onAuthorityChange((change) => changes.push(change));
    const held = h.fake.hold("/auth/refresh", true);
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);

    const loggingOut = h.core.session.logout();
    held.release();
    const [outcome, logout] = await Promise.all([refreshing, loggingOut]);
    await h.clock.advance(0);

    assert.deepEqual(outcome, { status: "aborted" });
    assert.equal(logout.storage, "cleared");
    assert.equal(logout.server, "revoked");
    assert.equal(h.core.session.signedIn, false);
    assert.equal(h.keyManager?.items.size, 0, "nothing written back after logout");
    assert.deepEqual(changes.map((change) => change.reason), ["signed_out"]);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_out");
});

test("logout revokes a late refresh pair even when the old access token expired", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    const held = h.fake.hold("/auth/refresh", true);
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);

    const logout = await h.core.session.logout();
    assert.equal(logout.storage, "cleared");
    assert.equal(logout.server, "already_ended", "the old pair can no longer revoke the rotated session");
    assert.equal(h.fake.revokedSessions.size, 0, "the refresh response is still withheld");

    held.release();
    assert.deepEqual(await refreshing, { status: "aborted" });
    assert.equal(h.fake.revokedSessions.size, 1, "the discarded refresh pair revokes its server session");
    assert.equal(h.core.session.signedIn, false);
    assert.equal(h.keyManager?.items.size, 0);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_out");
});

test("a late refresh revokes only the replaced session when another sign-in is current", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.expireAccessTokens();
    const held = h.fake.hold("/auth/refresh", true);
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);

    await signIn(h);
    assert.equal(h.fake.revokedSessions.size, 0);
    held.release();
    assert.deepEqual(await refreshing, { status: "aborted" });
    assert.equal(h.fake.revokedSessions.size, 1, "only the replaced login session is revoked");
    await h.core.session.call(probe);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager: h.keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_in");
    await restarted.core.session.call(probe);
});

test("logout while the server is unreachable still signs out locally", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.dropNextAnswer("/auth/logout");
    h.fake.dropNextAnswer("/auth/logout");
    const logout = h.core.session.logout();
    await h.clock.advance(5000);
    assert.deepEqual(await logout, { storage: "cleared", server: "unreachable" });
    assert.equal(h.core.session.signedIn, false);
    await assert.rejects(h.core.session.call(probe), (error: unknown) => error instanceof SessionError && error.reason === "signed_out");
});

test("a refused refresh ends the session and notifies; an unavailable server keeps the tokens", async () => {
    const h = await connected();
    await signIn(h);
    h.fake.script("/auth/refresh", {
        status: 503,
        headers: { "Content-Type": "application/problem+json", "Retry-After": "4" },
        body: { type: "https://siloserver.org/docs/api/v2/problems/dependency_unavailable", title: "Dependency unavailable", status: 503, detail: "", instance: "urn:silo:request:1" },
    });
    assert.deepEqual(await h.core.session.refresh(), { status: "unavailable", retryAfterSeconds: 4 });
    assert.equal(h.core.session.signedIn, true);

    const changes: AuthorityChange[] = [];
    h.core.session.onAuthorityChange((change) => changes.push(change));
    h.fake.revokeAllSessions();
    h.fake.expireAccessTokens();
    await assert.rejects(h.core.session.call(probe), (error: unknown) => error instanceof SessionError && error.reason === "session_ended");
    assert.equal(h.core.session.signedIn, false);
    assert.deepEqual(changes.map((change) => change.reason), ["session_expired"]);
    assert.equal(h.keyManager?.items.size, 0);
});

test("an authority change aborts in-flight calls and drops late answers", async () => {
    const h = await connected();
    await signIn(h);
    const held = h.fake.hold("/catalog/probe", true);
    const pending = assert.rejects(h.core.session.call(probe), (error: unknown) => error instanceof ApiError && error.aborted);
    await h.clock.advance(0);
    const signal = h.core.session.authoritySignal;
    h.core.profiles.select({ id: "p-owner", name: "Laura", hasPin: false, isPrimary: true, isChild: false, avatarUrl: undefined });
    held.release();
    await pending;
    assert.equal(signal.aborted, true, "the player's linked work is told to stop");
});

test("a stored credential from another deployment at the same address is discarded, not sent", async () => {
    const h = await connected();
    await signIn(h);
    const other = new FakeSilo(h.clock, "another-deployment");
    const restarted = await connected({ clock: h.clock, fake: other, keyManager: h.keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_out");
    assert.equal(h.keyManager?.items.size, 0);
    assert.ok(other.requests.every((request) => request.headers.authorization === undefined));
});

test("a profile switch during a proactive refresh aborts the call; it is never sent as the new profile", async () => {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select(owner);
    // Inside the refresh window before the one-hour access token expires.
    await h.clock.advance(3570 * 1000);
    const held = h.fake.hold("/auth/refresh");
    const pending = h.core.session.call(probe);
    await h.clock.advance(0);
    assert.ok(h.fake.paths().includes("POST /auth/refresh"), "the call is waiting on its refresh");
    h.core.profiles.select(guest);
    held.release();
    await assert.rejects(pending, isAborted);
    assert.deepEqual(probeProfiles(h), [], "nothing was sent for the old profile's call");
});

test("a profile switch while a 401 waits on its refresh aborts the call instead of replaying it as the new profile", async () => {
    const h = await connected();
    await signIn(h);
    h.core.profiles.select(owner);
    h.fake.expireAccessTokens();
    const held = h.fake.hold("/auth/refresh");
    const pending = h.core.session.call(probe);
    await h.clock.advance(0);
    assert.ok(h.fake.paths().includes("POST /auth/refresh"), "the rejected call is waiting on the refresh");
    h.core.profiles.select(guest);
    held.release();
    await assert.rejects(pending, isAborted);
    assert.deepEqual(probeProfiles(h), ["p-owner"], "only the original request, as the old profile");
});

test("an answer that completes after the caller aborted is not returned", async () => {
    const h = await connected();
    await signIn(h);
    const held = h.fake.hold("/catalog/probe", true);
    const controller = new AbortController();
    const pending = h.core.session.call({ ...probe, signal: controller.signal });
    await h.clock.advance(0);
    assert.equal(probeProfiles(h).length, 1);
    controller.abort();
    held.release();
    await assert.rejects(pending, isAborted);
});

test("a refresh stored after an earlier failed save reports the session persistent again", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    keyManager.failSave = true;
    assert.deepEqual(await h.core.session.refresh(), { status: "refreshed" });
    assert.equal(h.core.session.persistence, "session_only");
    keyManager.failSave = false;
    assert.deepEqual(await h.core.session.refresh(), { status: "refreshed" });
    assert.equal(h.core.session.persistence, "persistent");
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_in");
    await restarted.core.session.call(probe);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 2, "the stored pair is the latest one");
});

test("without KeyManager a refresh never reports the session persistent", async () => {
    const h = await connected({ keyManager: null });
    await signIn(h);
    assert.deepEqual(await h.core.session.refresh(), { status: "refreshed" });
    assert.equal(h.core.session.persistence, "session_only");
});

test("a refresh whose save is still pending when the person signs out reports aborted and leaves persistence alone", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const saving = keyManager.holdSaves();
    keyManager.failSave = true;
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);
    assert.equal(saving.waiting(), 1, "the refreshed pair is being stored");

    const loggingOut = h.core.session.logout();
    saving.release();
    keyManager.failSave = false;
    const [outcome, logout] = await Promise.all([refreshing, loggingOut]);

    assert.deepEqual(outcome, { status: "aborted" });
    assert.equal(logout.storage, "cleared");
    assert.equal(h.core.session.signedIn, false);
    assert.equal(h.core.session.persistence, "persistent", "the signed-out account's failed save does not change it");
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_out");
});

test("a refresh whose save is still pending when another sign-in replaces the account reports aborted; the new account stays current", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const saving = keyManager.holdSaves();
    keyManager.failSave = true;
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);
    assert.equal(saving.waiting(), 1);

    const login = h.core.createDeviceLogin();
    login.start();
    await h.clock.advance(0);
    h.fake.approve(latestDeviceCode(h.fake));
    await h.clock.advance(5000);
    assert.equal(login.current.phase, "waiting", "its save waits behind the refresh's");
    saving.release();
    keyManager.failSave = false;
    const outcome = await refreshing;
    await h.clock.advance(0);

    assert.deepEqual(outcome, { status: "aborted" });
    assert.deepEqual(login.current, { phase: "signed_in", persistence: "persistent", previousSession: "cleared", passwordChangeRequired: false });
    assert.equal(h.core.session.persistence, "persistent");
    assert.equal(h.fake.revokedSessions.size, 1, "the replaced account's session is revoked, not the new one");
    await h.core.session.call(probe);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_in");
    await restarted.core.session.call(probe);
});

test("a refresh while fresh sign-in cleanup waits keeps the rotated credential after restart", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const saving = keyManager.holdSaves();
    const oldRefresh = h.core.session.refresh();
    await h.clock.advance(0);
    assert.equal(saving.waiting(), 1);

    const login = h.core.createDeviceLogin();
    login.start();
    await h.clock.advance(0);
    h.fake.approve(latestDeviceCode(h.fake));
    await h.clock.advance(5000);
    assert.equal(login.current.phase, "waiting", "cleanup waits behind the replaced account's save");

    const currentRefresh = h.core.session.refresh();
    await h.clock.advance(0);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 2);
    saving.release();
    assert.deepEqual(await oldRefresh, { status: "aborted" });
    assert.deepEqual(await currentRefresh, { status: "refreshed" });
    await h.clock.advance(0);
    assert.equal(login.current.phase, "signed_in");

    await h.core.session.call(probe);
    const currentBearer = h.fake.requests.filter((request) => request.path === "/catalog/probe").slice(-1)[0]?.headers.authorization;
    assert.ok(currentBearer !== undefined);
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_in");
    await restarted.core.session.call(probe);
    const restoredBearer = h.fake.requests.filter((request) => request.path === "/catalog/probe").slice(-1)[0]?.headers.authorization;
    assert.equal(restoredBearer, currentBearer, "fresh installation must not overwrite the rotated pair");
});

test("signing out while a new sign-in waits to remove the replaced account's record stores neither account", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const saving = keyManager.holdSaves();
    const refreshing = h.core.session.refresh();
    await h.clock.advance(0);
    assert.equal(saving.waiting(), 1, "the refreshed pair is being stored");

    const login = h.core.createDeviceLogin();
    const states = record(login);
    login.start();
    await h.clock.advance(0);
    h.fake.approve(latestDeviceCode(h.fake));
    await h.clock.advance(5000);
    assert.equal(login.current.phase, "waiting", "the new sign-in's storage waits behind the refresh's save");
    const changes: AuthorityChange[] = [];
    h.core.session.onAuthorityChange((change) => changes.push(change));

    const loggingOut = h.core.session.logout();
    saving.release();
    const [outcome, logout] = await Promise.all([refreshing, loggingOut]);
    await h.clock.advance(0);

    assert.deepEqual(outcome, { status: "aborted" });
    assert.equal(logout.storage, "cleared");
    assert.ok(!states.some((state) => state.phase === "signed_in"), "no signed_in after the sign-out");
    assert.equal(login.current.phase, "canceled");
    assert.deepEqual(changes.map((change) => change.reason), ["signed_out"]);
    assert.equal(keyManager.items.size, 0, "nothing stored after the sign-out");
    const restarted = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(restarted.core.restore, "signed_out");
});

test("a media token is refreshed through the shared refresh when about to expire, and ends with the authority", async () => {
    const h = await connected();
    await signIn(h);
    const before = await h.core.session.mediaToken();
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 0);
    await h.clock.advance(3600000 - 29000);
    const [first, second] = await Promise.all([h.core.session.mediaToken(), h.core.session.mediaToken()]);
    assert.equal(h.fake.paths().filter((path) => path === "POST /auth/refresh").length, 1, "one refresh for both");
    assert.notEqual(first, before);
    assert.equal(second, first);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    const signal = h.core.session.authoritySignal;
    h.core.profiles.clear();
    await h.core.session.mediaToken();
    await assert.rejects(h.core.session.mediaToken(signal), (error: unknown) => error instanceof ApiError && error.aborted);
});

test("aborting connect during session opening rejects with aborted and writes no storage changes", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const baseStore = openSecretStore(keyManager);
    const beforeDirectory = h.storage.getItem("silo.native.accounts.v1");
    let readStarted!: () => void;
    const waitForRead = new Promise<void>(resolve => { readStarted = resolve; });
    let releaseRead!: () => void;
    const gate = new Promise<void>(resolve => { releaseRead = resolve; });
    let writes = 0;
    const pausedSecrets: SecretStore = {
        persistent: true,
        async read(alias) {
            readStarted();
            await gate;
            return baseStore.read(alias);
        },
        async write(alias, value) { writes++; return baseStore.write(alias, value); },
        async remove(alias) { writes++; return baseStore.remove(alias); },
    };
    const trackedStorage = {
        getItem: (key: string) => h.storage.getItem(key),
        setItem: (key: string, value: string) => { writes++; h.storage.setItem(key, value); },
        removeItem: (key: string) => { writes++; h.storage.removeItem(key); },
    };

    const controller = new AbortController();
    const pending = connect(h.fake.origin, {
        fetch: h.fake.fetch,
        publicStorage: trackedStorage,
        keyManager: undefined,
        transientAccounts: { secrets: pausedSecrets, storage: trackedStorage },
        randomBytes: bytes => bytes.fill(0xab),
        deviceName: "TV",
        devicePlatform: "tizen",
        clock: h.clock,
    }, controller.signal);

    await waitForRead;
    controller.abort();
    releaseRead();
    await assert.rejects(pending, (error: unknown) => error instanceof ApiError && error.aborted);
    assert.equal(writes, 0);
    assert.equal(h.storage.getItem("silo.native.accounts.v1"), beforeDirectory);
});

test("aborting legacy migration avoids publishing a row and protects an immediate retry that completes first", async () => {
    const h = await connected();
    await signIn(h);
    const keyManager = h.keyManager;
    assert.ok(keyManager !== undefined);
    const baseStore = openSecretStore(keyManager);
    const id = h.core.accounts.localAccountId;
    assert.ok(id !== undefined);
    const saved = await new CredentialVault(baseStore, h.storage, h.fake.origin, id).load();
    assert.equal(saved.status, "found");
    await new CredentialVault(baseStore, h.storage, h.fake.origin).save(saved.credential);
    await new CredentialVault(baseStore, h.storage, h.fake.origin, id).clear();
    h.storage.removeItem("silo.native.accounts.v1");

    // 1. Cancelling during SecretStore.write on a fresh legacy migration leaves the directory empty.
    let writeStarted!: () => void;
    let waitWrite = new Promise<void>(resolve => { writeStarted = resolve; });
    let releaseWrite!: () => void;
    let gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const pausedSecrets: SecretStore = {
        persistent: true,
        read: alias => baseStore.read(alias),
        async write(alias, value) {
            writeStarted();
            await gate;
            return baseStore.write(alias, value);
        },
        remove: alias => baseStore.remove(alias),
    };

    const controller1 = new AbortController();
    const attempt1 = connect(h.fake.origin, {
        fetch: h.fake.fetch,
        publicStorage: h.storage,
        keyManager: undefined,
        transientAccounts: { secrets: pausedSecrets, storage: h.storage },
        randomBytes: bytes => bytes.fill(0xaa),
        deviceName: "TV",
        devicePlatform: "tizen",
        clock: h.clock,
    }, controller1.signal);

    await waitWrite;
    assert.deepEqual(new AccountDirectory(h.storage, bytes => bytes.fill(0xaa)).list(), []);
    controller1.abort();
    releaseWrite();
    await assert.rejects(attempt1, (error: unknown) => error instanceof ApiError && error.aborted);
    assert.deepEqual(new AccountDirectory(h.storage, bytes => bytes.fill(0xaa)).list(), []);

    // 2. When a retried connect migrates and selects the account before the cancelled migration write settles, the retry's row stays intact.
    waitWrite = new Promise<void>(resolve => { writeStarted = resolve; });
    gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const controller2 = new AbortController();
    const pausedRetry = connect(h.fake.origin, {
        fetch: h.fake.fetch,
        publicStorage: h.storage,
        keyManager: undefined,
        transientAccounts: { secrets: pausedSecrets, storage: h.storage },
        randomBytes: bytes => bytes.fill(0xaa),
        deviceName: "TV",
        devicePlatform: "tizen",
        clock: h.clock,
    }, controller2.signal);

    await waitWrite;
    controller2.abort();

    const retry = await connect(h.fake.origin, {
        fetch: h.fake.fetch,
        publicStorage: h.storage,
        keyManager: undefined,
        transientAccounts: { secrets: baseStore, storage: h.storage },
        randomBytes: bytes => bytes.fill(0xbb),
        deviceName: "TV",
        devicePlatform: "tizen",
        clock: h.clock,
    });
    assert.equal(retry.status, "connected");
    if (retry.status === "connected") assert.equal(retry.restore, "signed_in");

    releaseWrite();
    await assert.rejects(pausedRetry, (error: unknown) => error instanceof ApiError && error.aborted);

    const directory = new AccountDirectory(h.storage, bytes => bytes.fill(0xbb));
    assert.equal(directory.list().length, 1);
    assert.equal(directory.selected, "bb".repeat(16));

    const recovered = await connected({ clock: h.clock, fake: h.fake, keyManager, storage: h.storage });
    assert.equal(recovered.core.restore, "signed_in");
});

test("offline-restored sessions send Auger and the app version on verification and API calls (#1063)", async () => {
    const h = await connected({ clientVersion: "0.26.3" });
    await signIn(h);
    h.fake.requests.length = 0;

    const offline = await connect(h.fake.origin, {
        allowOfflineRestore: true,
        fetch: h.fake.fetch,
        publicStorage: h.storage,
        keyManager: h.keyManager,
        randomBytes: (bytes) => bytes.fill(0xab),
        deviceName: "Living room TV",
        devicePlatform: "tizen",
        clientVersion: "0.26.3",
        clock: h.clock,
    });
    assert.equal(offline.status, "connected");
    assert.equal(offline.localRestore, true);
    assert.equal(h.fake.requests.length, 0, "offline restore succeeds before any network call");

    await offline.profiles.list();
    assert.ok(h.fake.requests.some((request) => request.path === "/system/info"), "deployment check ran");
    assert.ok(h.fake.requests.some((request) => request.path === "/profiles"), "authenticated call ran");
    for (const request of h.fake.requests) {
        assert.equal(request.headers["x-silo-client"], "Auger", `${request.method} ${request.path}`);
        assert.equal(request.headers["x-silo-client-version"], "0.26.3", `${request.method} ${request.path}`);
    }
});
