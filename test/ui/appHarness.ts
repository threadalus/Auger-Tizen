import type { UpdateResult } from "../../src/appUpdate.ts";
import { mountApp, type SiloApp } from "../../src/app.ts";
import { mountAccounts, type AccountsScreen } from "../../src/ui/accounts.ts";
import type { SavedAccount } from "../../src/session/accounts.ts";
import { SHIPPED_LANGUAGES, setAppLanguage } from "../../src/i18n/language.ts";
import { catalogListenerCount, registerCatalog } from "../../src/i18n/translate.ts";
import { FakeAVPlay } from "../native/support/fakeAVPlay.ts";
import { FakeKeyManager, MemoryPublicStorage } from "../native/support/keyManager.ts";

if (typeof setImmediate === "undefined") {
    Object.defineProperty(globalThis, "setImmediate", { value: (fn: () => void) => void Promise.resolve().then(fn) });
}

const root = document.getElementById("root");
if (root === null) {
    throw new Error("missing #root");
}
const storage = new MemoryPublicStorage();
const keyManager = new FakeKeyManager();
const avplay = new FakeAVPlay();
let app: SiloApp | undefined;
let accountsScreen: AccountsScreen | undefined;
let exits = 0;
let exitFails = false;
let storeOpens: boolean | undefined;
let storeRequests = 0;
let installs = false;
let install: { readonly version: string; readonly progress: (share: number) => void; readonly signal: AbortSignal; readonly finish: (result: UpdateResult) => void } | undefined;
let restarts = 0;
const registeredKeys: string[] = [];
let numberKeys = 0;

const mount = (withPlayer = true, allowAudiobooks = false): void => {
    accountsScreen?.destroy();
    accountsScreen = undefined;
    app?.destroy();
    const randomBytes = (bytes: Uint8Array): void => { bytes.set(crypto.getRandomValues(new Uint8Array(bytes.length))); };
    app = mountApp(root, {
        core: {
            fetch: (url, init) => window.fetch(url, init),
            publicStorage: storage,
            // Without a key manager the app keeps accounts for this run only.
            keyManager: location.hash === "#session-only" ? undefined : keyManager,
            randomBytes,
            deviceName: "Living room TV",
            devicePlatform: "tizen",
            ...(storeOpens === undefined ? {} : { clientVersion: "1.23.0" }),
        },
        player: withPlayer ? { avplay, randomBytes, model: "QN55Q60AAFXZA", appVersion: "0.0.1" } : undefined,
        exit: () => {
            if (exitFails) {
                throw new Error("platform refused exit");
            }
            exits++;
        },
        registerNumberKeys: () => { numberKeys++; return () => { numberKeys--; }; },
        ...(allowAudiobooks ? { allowAudiobooks: true } : {}),
        ...(storeOpens === undefined ? {} : { openUpdateStore: () => { storeRequests++; return Promise.resolve(storeOpens === true); } }),
        ...(installs ? { installUpdate: (version, progress, signal) => new Promise(finish => { install = { version, progress, signal, finish }; }), restart: () => { restarts++; } } : {}),
    });
};

const harness = {
    avplay,
    storage,
    keyManager,
    registeredKeys,
    get numberKeys() { return numberKeys; },
    get exits() { return exits; },
    failExit() { exitFails = true; },
    /** The next mount runs Auger 1.23.0 on a TV that can open other apps. */
    updatesFrom(opens: boolean, inPlace = false) { storeOpens = opens; installs = inPlace; },
    /** The update being installed in place, for the test to move along. */
    get install() { return install; },
    get restarts() { return restarts; },
    get storeRequests() { return storeRequests; },
    mount,
    destroy() { accountsScreen?.destroy(); accountsScreen = undefined; app?.destroy(); },
    mountAccounts(open: (account: SavedAccount | undefined, address?: string, inPlace?: boolean) => Promise<void> | void, manage = false): AccountsScreen {
        accountsScreen?.destroy();
        app?.destroy();
        app = undefined;
        const randomBytes = (bytes: Uint8Array): void => { bytes.set(crypto.getRandomValues(new Uint8Array(bytes.length))); };
        accountsScreen = mountAccounts(root, { fetch: (url, init) => window.fetch(url, init), publicStorage: storage, keyManager, randomBytes, deviceName: "Living room TV", devicePlatform: "tizen" }, undefined, open, () => {}, manage);
        return accountsScreen;
    },
    /** The shown language, whose file has not landed yet, and the file landing later. */
    showLanguage(tag: string | null) { setAppLanguage(tag, SHIPPED_LANGUAGES, ["en-AU"]); },
    landLanguage(tag: string, catalog: Record<string, string>) { registerCatalog(tag, catalog); },
    catalogListeners: catalogListenerCount,
};

declare global {
    interface Window { appHarness: typeof harness; }
}
window.appHarness = harness;
if (location.hash === "#production") {
    root.id = "screen";
    Object.defineProperty(globalThis, "webapis", { value: { avplay, productinfo: { getRealModel: () => "QN55Q60AAFXZA" } } });
    Object.defineProperty(globalThis, "tizen", { value: {
        keymanager: keyManager,
        application: { getCurrentApplication: () => ({ exit: () => { exits++; } }) },
        tvinputdevice: {
            getSupportedKeys: () => [{ name: "MediaPlayPause", code: 10252 }],
            registerKey: (name: string) => registeredKeys.push(name),
        },
    } });
    void import("../../src/main.ts").then((entry) => { app = entry.app; });
} else {
    mount();
}
