import assert from "node:assert/strict";
import { test } from "node:test";
import { launchApp } from "../../src/appLaunch.ts";
import { CATALOG_WAIT_MS, checkRelease, declineUpdate, DECLINED_KEY, DECLINED_REST_MS, findUpdate, LATEST_RELEASE_URL } from "../../src/updateCheck.ts";
import { MemoryPublicStorage } from "./support/keyManager.ts";

const PUBLISHED = "2026-12-30T10:45:48Z";
const READY = Date.parse(PUBLISHED) + CATALOG_WAIT_MS;

function check(options: { readonly tag?: unknown; readonly published?: unknown; readonly current?: string; readonly now?: number; readonly status?: number; readonly storage?: MemoryPublicStorage } = {}) {
    const asked: string[] = [];
    const found = findUpdate((url) => {
        asked.push(url);
        return Promise.resolve(new Response(JSON.stringify({ tag_name: options.tag ?? "v1.24.0", published_at: options.published ?? PUBLISHED }), { status: options.status ?? 200 }));
    }, options.storage ?? new MemoryPublicStorage(), options.current ?? "1.23.0", options.now ?? READY, new AbortController().signal);
    return found.then(version => ({ version, asked }));
}

test("a newer release is offered, compared number by number", async () => {
    assert.deepEqual(await check(), { version: "1.24.0", asked: [LATEST_RELEASE_URL] });
    assert.equal((await check({ tag: "v1.10.0", current: "1.9.9" })).version, "1.10.0");
    assert.equal((await check({ tag: "v2.0.0", current: "1.99.99" })).version, "2.0.0");
    for (const current of ["1.24.0", "1.24.1", "1.25.0", "2.0.0"]) assert.equal((await check({ current })).version, undefined, current);
});

test("a release waits six hours for the Apps2Samsung catalog", async () => {
    assert.equal(CATALOG_WAIT_MS, 21_600_000);
    assert.equal((await check({ now: READY - 1 })).version, undefined);
    assert.equal((await check({ now: READY })).version, "1.24.0");
});

test("a build without a release version never asks GitHub", async () => {
    for (const current of ["0.0.1", "dev"]) assert.deepEqual(await check({ current }), { version: undefined, asked: [] });
});

test("a declined version stays declined, and later ones rest for seven days", async () => {
    assert.equal(DECLINED_REST_MS, 604_800_000);
    const storage = new MemoryPublicStorage();
    declineUpdate(storage, "1.24.0", READY);
    assert.equal((await check({ storage, now: READY + 10 * DECLINED_REST_MS })).version, undefined);
    assert.equal((await check({ storage, tag: "v1.25.0", now: READY + DECLINED_REST_MS - 1 })).version, undefined);
    assert.equal((await check({ storage, tag: "v1.25.0", now: READY + DECLINED_REST_MS })).version, "1.25.0");
    storage.setItem(DECLINED_KEY, "nonsense");
    assert.equal((await check({ storage })).version, "1.24.0");
});

test("a failed or unreadable check offers nothing", async () => {
    assert.equal((await check({ status: 403 })).version, undefined);
    assert.equal((await check({ tag: "nightly" })).version, undefined);
    assert.equal((await check({ published: "soon" })).version, undefined);
    const signal = new AbortController().signal;
    assert.equal(await findUpdate(() => Promise.reject(new TypeError("offline")), undefined, "1.23.0", READY, signal), undefined);
    assert.equal(await findUpdate(() => Promise.resolve(new Response("null")), undefined, "1.23.0", READY, signal), undefined);
});

test("a check someone asked for tells up to date from failed, and skips the launch notice's waits", async () => {
    const ask = (reply: () => Promise<Response>, current = "1.23.0") => checkRelease(reply, current, new AbortController().signal);
    const release = (tag: string) => (): Promise<Response> => Promise.resolve(new Response(JSON.stringify({ tag_name: tag, published_at: PUBLISHED })));
    assert.deepEqual(await ask(release("v1.24.0")), { version: "1.24.0", published: Date.parse(PUBLISHED) });
    for (const tag of ["v1.23.0", "v1.22.9"]) assert.equal(await ask(release(tag)), "current", tag);
    assert.equal(await ask(release("nightly")), "failed");
    assert.equal(await ask(() => Promise.resolve(new Response("{}", { status: 403 }))), "failed");
    assert.equal(await ask(() => Promise.reject(new TypeError("offline"))), "failed");
});

test("closing the app stops a check in flight", async () => {
    const app = new AbortController();
    const found = findUpdate((_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }), undefined, "1.23.0", READY, app.signal);
    app.abort();
    assert.equal(await found, undefined);
});

test("a launch names the app and its value, and a silent refusal times out", async () => {
    class Data { readonly parts: unknown[]; constructor(...parts: unknown[]) { this.parts = parts; } }
    class Control { readonly parts: unknown[]; constructor(...parts: unknown[]) { this.parts = parts; } }
    const launches: unknown[] = [];
    const env = (answer: (ok?: () => void, fail?: (error: unknown) => void) => void) => ({ tizen: {
        ApplicationControl: Control, ApplicationControlData: Data,
        application: { launchAppControl(control: unknown, id: string, ok?: () => void, fail?: (error: unknown) => void) { launches.push([id, control]); answer(ok, fail); } },
    } });
    const request = { appId: "A2STVStore.Store", operation: "op", key: "app", value: "Auger" };
    assert.deepEqual(await launchApp(request, env(ok => ok?.()), 1000), { launched: true });
    assert.deepEqual(launches, [["A2STVStore.Store", new Control("op", null, null, null, [new Data("app", ["Auger"])])]]);
    assert.deepEqual(await launchApp(request, env((_ok, fail) => fail?.({ name: "NotFoundError" })), 1000), { launched: false, error: "NotFoundError" });
    assert.deepEqual(await launchApp(request, env(() => undefined), 1), { launched: false, error: "launchAppControl_timeout" });
    assert.deepEqual(await launchApp(request, {}, 1000), { launched: false, error: "launchAppControl_unavailable" });
});
