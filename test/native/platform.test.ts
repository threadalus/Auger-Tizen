import assert from "node:assert/strict";
import { test } from "node:test";
import { platformOptions } from "../../src/platform.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";

for (const refused of [false, true]) test(`supported media keys register independently when one is ${refused ? "refused" : "available"}`, () => {
    const previous = ["window", "tizen"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    const keys = ["MediaPlayPause", "MediaPlay", "MediaPause", "MediaStop", "MediaRewind", "MediaFastForward"];
    const registered: string[] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    Object.defineProperty(globalThis, "tizen", { configurable: true, value: { tvinputdevice: {
        getSupportedKeys: () => [...keys, "MediaPause", "UnknownKey"].map(name => ({ name })),
        registerKey: (name: string) => {
            registered.push(name);
            if (refused && name === "MediaPlay") throw new Error("Key unavailable");
        },
    } } });
    try {
        platformOptions("0.1.0");
        assert.deepEqual(registered.sort(), keys.sort());
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

for (const withPlayer of [false, true]) test(`the session core sends the same app version as diagnostics${withPlayer ? " and the player" : ""} (#1063)`, () => {
    const previous = ["window", "webapis"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    if (withPlayer) Object.defineProperty(globalThis, "webapis", { configurable: true, value: { avplay: new FakeAVPlay() } });
    try {
        const options = platformOptions("0.26.3");
        assert.equal(options.core.clientVersion, "0.26.3");
        assert.equal(options.core.clientVersion, options.diagnostics?.appVersion);
        assert.equal(options.player?.appVersion, withPlayer ? "0.26.3" : undefined);
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

test("the player carries the Tizen version that decides live HEVC", () => {
    const previous = ["window", "webapis", "tizen"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    Object.defineProperty(globalThis, "webapis", { configurable: true, value: { avplay: new FakeAVPlay() } });
    Object.defineProperty(globalThis, "tizen", { configurable: true, value: { systeminfo: { getCapability: () => "9.0" } } });
    try {
        assert.equal(platformOptions("0.26.3").player?.tizenVersion, "Tizen 9.0");
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

test("Samsung channel keys are registered only during a channel visit and released independently", () => {
    const previous = ["window", "webapis", "tizen"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    const events: string[] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    Object.defineProperty(globalThis, "webapis", { configurable: true, value: { avplay: new FakeAVPlay() } });
    Object.defineProperty(globalThis, "tizen", { configurable: true, value: { tvinputdevice: {
        getSupportedKeys: () => [{ name: "ChannelUp" }, { name: "ChannelDown" }],
        registerKey: (key: string) => events.push(key),
        unregisterKey: (key: string) => { events.push("-" + key); if (key === "ChannelUp") throw new Error("unsupported"); },
    } } });
    try {
        const platform = platformOptions("0.26.3").player!;
        assert.deepEqual(events, []);
        const release = platform.registerChannelKeys!();
        assert.deepEqual(events, ["ChannelUp", "ChannelDown"]);
        release();
        assert.deepEqual(events, ["ChannelUp", "ChannelDown", "-ChannelUp", "-ChannelDown"]);
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

test("number keys are registered only when asked, past a refused one, and released", () => {
    const previous = ["window", "tizen"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    const events: string[] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    Object.defineProperty(globalThis, "tizen", { configurable: true, value: { tvinputdevice: {
        getSupportedKeys: () => ["0", "1", "2", "3", "4", "5", "6", "7", "9"].map(name => ({ name })),
        registerKey: (key: string) => { events.push(key); if (key === "3") throw new Error("Key unavailable"); },
        unregisterKey: (key: string) => events.push("-" + key),
    } } });
    try {
        const options = platformOptions("0.26.3");
        assert.deepEqual(events, []);
        const release = options.registerNumberKeys!();
        assert.deepEqual(events.splice(0), ["0", "1", "2", "3", "4", "5", "6", "7", "9"]);
        release();
        assert.deepEqual(events, ["-0", "-1", "-2", "-4", "-5", "-6", "-7", "-9"]);
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

test("a TV that can open other apps opens TV-Store on Auger's page", async () => {
    const previous = ["window", "tizen"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    class Parts { readonly parts: unknown[]; constructor(...parts: unknown[]) { this.parts = parts; } }
    const launches: unknown[] = [];
    let installed = true;
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: undefined } });
    Object.defineProperty(globalThis, "tizen", { configurable: true, value: {} });
    try {
        assert.equal(platformOptions("1.23.0").openUpdateStore, undefined);
        Object.defineProperty(globalThis, "tizen", { configurable: true, value: {
            ApplicationControl: Parts, ApplicationControlData: Parts,
            application: { launchAppControl: (control: Parts, id: string, opened: () => void, failed: (error: unknown) => void) => {
                launches.push([id, control]);
                if (installed) opened(); else failed({ name: "NotFoundError" });
            } },
        } });
        const open = platformOptions("1.23.0").openUpdateStore!;
        assert.equal(await open(), true);
        assert.deepEqual(launches, [["A2STVStore.Store", new Parts("http://tizen.org/appcontrol/operation/default", null, null, null, [new Parts("app", ["Auger"])])]]);
        installed = false;
        assert.equal(await open(), false);
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});

test("only a TV that can write files and check a signature updates in place", () => {
    const previous = ["window", "tizen", "augerBoot", "crypto"].map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
    const set = (key: string, value: unknown): void => { Object.defineProperty(globalThis, key, { configurable: true, value }); };
    const getRandomValues = (bytes: Uint8Array): Uint8Array => bytes;
    const filesystem = { openFile: () => undefined };
    set("window", { localStorage: {} });
    set("augerBoot", { package: "1.23.0@5" });
    try {
        for (const [what, tizen, crypto, updates] of [
            ["both", { filesystem }, { getRandomValues, subtle: {} }, true],
            ["no file writing, as on Tizen 4.0", { filesystem: {} }, { getRandomValues, subtle: {} }, false],
            ["no signature check", { filesystem }, { getRandomValues }, false],
        ] as const) {
            set("tizen", tizen);
            set("crypto", crypto);
            assert.equal(platformOptions("1.23.0").installUpdate !== undefined, updates, what);
        }
    } finally {
        for (const { key, descriptor } of previous) {
            if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
            else Object.defineProperty(globalThis, key, descriptor);
        }
    }
});
