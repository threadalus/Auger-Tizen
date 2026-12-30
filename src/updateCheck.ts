// Whether a newer Auger release should be offered. Auger cannot install it: Samsung keeps package installs for platform-signed apps.

import type { FetchLike } from "./api/http.ts";
import type { PublicStorage } from "./session/deviceIdentity.ts";

export const LATEST_RELEASE_URL = "https://api.github.com/repos/threadalus/Auger-Tizen/releases/latest";
/** "<version> <time>": the release last declined, and when. */
export const DECLINED_KEY = "auger.update.declined";
const HOUR_MS = 60 * 60 * 1000;
/** The Apps2Samsung catalog picks a release up every two hours; offering it sooner could open a store that does not have it yet. */
export const CATALOG_WAIT_MS = 6 * HOUR_MS;
/** Several releases can ship in one day, so declining one also rests the notice. */
export const DECLINED_REST_MS = 7 * 24 * HOUR_MS;
const CHECK_TIMEOUT_MS = 10_000;

type Version = readonly [number, number, number];

function parseVersion(text: unknown): Version | undefined {
    const match = typeof text === "string" ? /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text) : null;
    return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewer(a: Version, b: Version): boolean {
    return a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2];
}

function declinedRecently(storage: PublicStorage | undefined, version: string, now: number): boolean {
    try {
        const [declined, at] = (storage?.getItem(DECLINED_KEY) ?? "").split(" ");
        return declined === version || now - Number(at ?? NaN) < DECLINED_REST_MS;
    } catch {
        return false;
    }
}

export function declineUpdate(storage: PublicStorage | undefined, version: string, now: number): void {
    try { storage?.setItem(DECLINED_KEY, `${version} ${now}`); } catch { /* It is offered again next launch. */ }
}

/** The version to offer, or undefined when there is none, it was declined, or the check failed. */
export async function findUpdate(fetch: FetchLike, storage: PublicStorage | undefined, current: string, now: number, signal: AbortSignal): Promise<string | undefined> {
    const running = parseVersion(current);
    // An untagged build is 0.0.1 (scripts/build.mjs) and may be ahead of every release.
    if (running === undefined || running[0] === 0) return undefined;
    const timeout = new AbortController();
    const stop = (): void => timeout.abort();
    const timer = setTimeout(stop, CHECK_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    try {
        const response = await fetch(LATEST_RELEASE_URL, { credentials: "omit", signal: timeout.signal });
        if (!response.ok) return undefined;
        const release = await response.json() as { readonly tag_name?: unknown; readonly published_at?: unknown } | null;
        const latest = parseVersion(release?.tag_name);
        const published = typeof release?.published_at === "string" ? Date.parse(release.published_at) : NaN;
        if (latest === undefined || !isNewer(latest, running) || !(now - published >= CATALOG_WAIT_MS)) return undefined;
        const version = latest.join(".");
        return declinedRecently(storage, version, now) ? undefined : version;
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
}
