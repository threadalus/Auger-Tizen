// Updates Auger without a new package: downloads a signed copy of its scripts and styles into the app's private
// folder, where app/boot.js runs it on the next start. Images, fonts, permissions and boot.js itself stay as installed.

import type { FetchLike } from "./api/http.ts";
import type { PublicStorage } from "./session/deviceIdentity.ts";

const READY_KEY = "auger.update.ready";
const STARTING_KEY = "auger.update.starting";
const BAD_KEY = "auger.update.bad";
const FOLDER = "wgt-private/updates";
const MANIFEST_TIMEOUT_MS = 15_000;
const STALLED_MS = 30_000;
/** An update is about 1.5 MB, or 8 MB unpacked for older TVs. The manifest is signed, so this only bounds a mistake. */
const MAX_BYTES = 32 * 1024 * 1024;
/** The TV writes about 1 MB a second and blocks while it does. */
const WRITE_BYTES = 128 * 1024;
const FILE_NAME = /^(?:js\/(?:main|main-legacy)\.(?:js|css)|js\/legacy-dom\.js|catalog\/[A-Za-z0-9-]+\.js)$/;

export const updateUrl = (version: string, file: "json" | "bin" | "legacy.bin"): string =>
    `https://github.com/threadalus/Auger-Tizen/releases/download/v${version}/Auger-update.${file}`;

/** What app/boot.js leaves for the app. */
export interface BootState {
    /** Whether this TV runs the lowered bundle. */
    readonly legacy?: boolean;
    /** Which install this is; missing off a TV. */
    readonly package?: string;
    /** The saved update's folder, when one is running. */
    readonly base?: string;
    readonly version?: string;
    readonly started?: () => void;
}

export function bootState(): BootState {
    return (globalThis as { readonly augerBoot?: BootState }).augerBoot ?? {};
}

/** The parts of `tizen.filesystem` (Tizen 5.0) this uses. */
export interface TizenFiles {
    openFile(path: string, mode: "w", makeParents: boolean): { writeData(data: Uint8Array): void; sync?(): void; close(): void };
    listDirectory(path: string, done: (names: readonly string[]) => void, failed: (error: unknown) => void): void;
    deleteDirectory(path: string, recursive: boolean, done: () => void, failed: (error: unknown) => void): void;
}

export interface UpdateEnvironment {
    readonly fetch: FetchLike;
    readonly storage: PublicStorage;
    readonly files: TizenFiles;
    readonly boot: BootState;
    /** Identifies the parts only a new package can change (scripts/update-shell.ts). */
    readonly shell: string;
    readonly publicKey: string;
    /** Where the packaged fonts are. */
    readonly documentBase: string;
}

/** "unavailable": only a new package can bring this release, because it changes one, it already failed to start here, or this TV cannot save it. */
export type UpdateResult = "ready" | "unavailable" | "failed";

interface Packed { readonly bytes: number; readonly sha256: string }
interface Manifest extends Packed { readonly version: string; readonly shell: string; readonly legacy?: Packed }

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

async function verified(envelope: unknown, publicKey: string): Promise<Manifest> {
    const { payload, signature } = envelope as { readonly payload?: unknown; readonly signature?: unknown };
    if (typeof payload !== "string" || typeof signature !== "string") throw new Error("Update manifest is malformed");
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("spki", fromBase64(publicKey), algorithm, false, ["verify"]);
    if (!await crypto.subtle.verify(algorithm, key, fromBase64(signature), new TextEncoder().encode(payload))) throw new Error("Update signature is wrong");
    return JSON.parse(payload) as Manifest;
}

/** Reads the whole body, failing when its length is not the announced one. */
async function download(response: Response, bytes: number, progress: (share: number) => void): Promise<Uint8Array<ArrayBuffer>> {
    if (response.body === null) throw new Error("Update has no content");
    const data = new Uint8Array(bytes);
    const reader = response.body.getReader();
    let read = 0;
    for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (read + chunk.value.length > bytes) throw new Error("Update is longer than announced");
        data.set(chunk.value, read);
        read += chunk.value.length;
        progress(read / bytes);
    }
    if (read !== bytes) throw new Error("Update is incomplete");
    return data;
}

/** The copy for older TVs is not compressed: Chromium only unpacks gzip from 80. */
async function unpack(data: Uint8Array<ArrayBuffer>, legacy: boolean): Promise<Map<string, string>> {
    const text = legacy ? new TextDecoder().decode(data) : await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    const files = new Map(Object.entries(JSON.parse(text) as Record<string, string>));
    for (const name of files.keys()) if (!FILE_NAME.test(name)) throw new Error("Update has an unexpected file");
    const needed = legacy ? ["js/main-legacy.js", "js/main-legacy.css", "js/legacy-dom.js"] : ["js/main.js", "js/main.css"];
    if (!needed.every((name) => files.has(name))) throw new Error("Update is missing a file");
    return files;
}

/** Keeps the version running now: it loads languages from its folder. */
async function removeOthers(files: TizenFiles, keep: string | undefined): Promise<void> {
    const names = await new Promise<readonly string[]>((resolve) => files.listDirectory(FOLDER, resolve, () => resolve([])));
    for (const name of names) {
        if (name.replace(/\/$/, "") !== keep) await new Promise<void>((resolve, reject) => files.deleteDirectory(`${FOLDER}/${name}`, true, resolve, reject));
    }
}

async function write(files: TizenFiles, path: string, text: string, signal: AbortSignal): Promise<void> {
    const data = new TextEncoder().encode(text);
    const file = files.openFile(path, "w", true);
    try {
        for (let at = 0; at < data.length; at += WRITE_BYTES) {
            signal.throwIfAborted();
            file.writeData(data.subarray(at, at + WRITE_BYTES));
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        file.sync?.();
    } finally {
        file.close();
    }
}

/** Saves `version` for the next start. Nothing changes for the running app, and any failure leaves the installed one in place. */
export async function installUpdate(version: string, env: UpdateEnvironment, progress: (share: number) => void, signal: AbortSignal): Promise<UpdateResult> {
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const legacy = env.boot.legacy === true;
    const get = (file: "json" | "bin" | "legacy.bin"): Promise<Response> => env.fetch(updateUrl(version, file), { credentials: "omit", signal: controller.signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const within = (ms: number): void => { clearTimeout(timer); timer = setTimeout(stop, ms); };
    let saving = false;
    try {
        within(MANIFEST_TIMEOUT_MS);
        const answer = await get("json");
        // Releases from before in-app updates carry no manifest.
        if (answer.status === 404) return "unavailable";
        if (!answer.ok) return "failed";
        const manifest = await verified(await answer.json(), env.publicKey);
        // A real but older manifest must not pass for this release.
        if (manifest.version !== version) return "failed";
        if (manifest.shell !== env.shell || env.boot.package === undefined || env.storage.getItem(BAD_KEY) === version) return "unavailable";
        const packed = legacy ? manifest.legacy : manifest;
        if (packed === undefined || !(packed.bytes > 0 && packed.bytes <= MAX_BYTES)) return "failed";
        within(STALLED_MS);
        const response = await get(legacy ? "legacy.bin" : "bin");
        if (!response.ok) return "failed";
        const data = await download(response, packed.bytes, (share) => { within(STALLED_MS); progress(share); });
        clearTimeout(timer);
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (digest !== packed.sha256) return "failed";
        const contents = await unpack(data, legacy);
        saving = true;
        await removeOthers(env.files, env.boot.version);
        for (const [name, text] of contents) {
            // The fonts stay in the package, away from this stylesheet.
            const placed = name.endsWith(".css") ? text.replaceAll("../fonts/", new URL("fonts/", env.documentBase).href) : text;
            await write(env.files, `${FOLDER}/${version}/${name}`, placed, controller.signal);
        }
        controller.signal.throwIfAborted();
        env.storage.removeItem(STARTING_KEY);
        env.storage.setItem(READY_KEY, `${version} ${env.boot.package}${legacy ? " legacy" : ""}`);
        return "ready";
    } catch {
        // Trying again will not help a TV that cannot save files.
        const refused = saving && !controller.signal.aborted;
        // Ends a download that is still running after its length or content was refused.
        stop();
        return refused ? "unavailable" : "failed";
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
}

/** Tells boot.js that a saved update works, once its first screen replaces the splash. Until then an error goes back to the installed version. */
export function confirmStarted(root: HTMLElement, boot: BootState = bootState()): void {
    const started = boot.started;
    if (started === undefined) return;
    const check = (): void => {
        if (root.querySelector(".auger-startup-splash") !== null) return;
        watch.disconnect();
        started();
    };
    const watch = new MutationObserver(check);
    watch.observe(root, { childList: true, subtree: true });
    check();
}
