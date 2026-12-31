import type { AppOptions } from "./app.ts";
import { bootState, installUpdate, type TizenFiles } from "./appUpdate.ts";
import { canLaunchApps, launchApp, type LaunchEnvironment } from "./appLaunch.ts";
import { findAVPlay } from "./player/avplay.ts";
import { probeHdrPanel } from "./player/capabilities.ts";
import type { PublicStorage } from "./session/deviceIdentity.ts";
import { findTizenKeyManager } from "./session/secretStore.ts";
import { UPDATE_PUBLIC_KEY } from "./updateKey.ts";

function field(value: unknown, key: string): unknown {
    return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

function readProductString(method: string): string | undefined {
    const product = field(field(globalThis, "webapis"), "productinfo");
    const read = field(product, method);
    try {
        const value: unknown = typeof read === "function" ? read.call(product) : undefined;
        return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
    } catch {
        return undefined;
    }
}

function modelName(): string {
    return readProductString("getRealModel") ?? "Samsung TV";
}

function tizenVersion(): string | undefined {
    const systeminfo = field(field(globalThis, "tizen"), "systeminfo");
    const read = field(systeminfo, "getCapability");
    try {
        const value: unknown = typeof read === "function" ? read.call(systeminfo, "http://tizen.org/feature/platform.version") : undefined;
        if (typeof value === "string" && value.trim() !== "") return `Tizen ${value.trim()}`;
    } catch {
        // Fall through to the user-agent token when Tizen systeminfo is absent.
    }
    const ua = typeof navigator === "object" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    const match = /Tizen\s+([0-9.]+)/i.exec(ua);
    return match?.[1] === undefined ? undefined : `Tizen ${match[1]}`;
}

function browserToken(): string | undefined {
    const ua = typeof navigator === "object" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    const match = /Chrome\/([0-9.]+)/i.exec(ua);
    return match?.[1] === undefined ? undefined : `Chrome/${match[1]}`;
}

function exit(): void {
    const manager = field(field(globalThis, "tizen"), "application");
    const getCurrent = field(manager, "getCurrentApplication");
    const current: unknown = typeof getCurrent === "function" ? getCurrent.call(manager) : undefined;
    const leave = field(current, "exit");
    if (typeof leave !== "function") {
        throw new Error("Application exit is unavailable");
    }
    leave.call(current);
}

function registerKeys(names: readonly string[]): () => void {
    const input = field(field(globalThis, "tizen"), "tvinputdevice");
    const register = field(input, "registerKey");
    const supported = field(input, "getSupportedKeys");
    const registered: string[] = [];
    const release = (): void => {
        const unregister = field(input, "unregisterKey");
        if (typeof unregister !== "function") return;
        for (const name of registered.splice(0)) {
            try { unregister.call(input, name); } catch { /* Other keys may still be registered. */ }
        }
    };
    if (typeof register !== "function" || typeof supported !== "function") return release;
    let keys: unknown;
    try { keys = supported.call(input); } catch { return release; }
    if (!Array.isArray(keys)) return release;
    for (const name of names) {
        if (!keys.some((key: unknown) => field(key, "name") === name)) continue;
        try { register.call(input, name); registered.push(name); } catch {
            // A refused optional key must not prevent the other supported keys from registering.
        }
    }
    return release;
}

const LAUNCH_TIMEOUT_MS = 5000;

/** Apps2Samsung's TV-Store on Auger's page (https://github.com/Apps2Samsung/TV-Store/blob/main/docs/other-apps.md). */
async function openTVStore(): Promise<boolean> {
    const result = await launchApp({
        appId: "A2STVStore.Store",
        operation: "http://tizen.org/appcontrol/operation/default",
        key: "app",
        value: "Auger",
    }, globalThis as LaunchEnvironment, LAUNCH_TIMEOUT_MS);
    return result.launched;
}

/** Updating in place needs the private folder and a Tizen 8.0 engine; older TVs run the lowered bundle, which updates do not carry. */
function updateInPlace(storage: PublicStorage | undefined): Pick<AppOptions, "installUpdate"> {
    const files = field(field(globalThis, "tizen"), "filesystem");
    const boot = bootState();
    const shell = typeof UPDATE_SHELL === "undefined" ? undefined : UPDATE_SHELL;
    if (shell === undefined || storage === undefined || boot.package === undefined || typeof field(files, "openFile") !== "function") return {};
    return {
        installUpdate: (version, progress, signal) => installUpdate(version, {
            fetch: (url, init) => window.fetch(url, init),
            storage,
            files: files as TizenFiles,
            boot,
            shell,
            publicKey: UPDATE_PUBLIC_KEY,
            documentBase: document.baseURI,
        }, progress, signal),
    };
}

export function platformOptions(appVersion: string): AppOptions {
    if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
        throw new Error("Secure random generation is unavailable");
    }
    let storage: PublicStorage | undefined;
    try {
        storage = window.localStorage;
    } catch {
        // The session core will use its explicit session-only path.
    }
    const randomBytes = (bytes: Uint8Array): void => { bytes.set(crypto.getRandomValues(new Uint8Array(bytes.length))); };
    const model = modelName();
    const firmware = readProductString("getFirmware");
    const os = tizenVersion();
    const browser = browserToken();
    const hdrSupported = probeHdrPanel().hdr10;
    const avplay = findAVPlay();
    registerKeys(["MediaPlayPause", "MediaPlay", "MediaPause", "MediaStop", "MediaRewind", "MediaFastForward"]);
    return {
        core: {
            fetch: (url, init) => window.fetch(url, init),
            publicStorage: storage,
            keyManager: findTizenKeyManager(),
            randomBytes,
            deviceName: model,
            devicePlatform: "tizen",
            clientVersion: appVersion,
        },
        diagnostics: {
            appVersion,
            tvModel: model,
            ...(firmware === undefined ? {} : { firmware }),
            ...(os === undefined ? {} : { tizenVersion: os }),
            ...(browser === undefined ? {} : { browser }),
            hdrSupported,
        },
        player: avplay === undefined ? undefined : { avplay, randomBytes, model, appVersion, tizenVersion: os, registerChannelKeys: () => registerKeys(["ChannelUp", "ChannelDown"]) },
        exit,
        ...(canLaunchApps(globalThis as LaunchEnvironment) ? { openUpdateStore: openTVStore } : {}),
        ...updateInPlace(storage),
        restart: () => window.location.reload(),
    };
}
