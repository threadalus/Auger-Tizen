// Whether a newer Auger release should be offered. src/appUpdate.ts installs it, or TV-Store when it needs a new package.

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

/** An untagged build is 0.0.1 (scripts/build.mjs) and may be ahead of every release. */
function releaseVersion(current: string): Version | undefined {
    const running = parseVersion(current);
    return running === undefined || running[0] === 0 ? undefined : running;
}

export const isReleaseBuild = (current: string): boolean => releaseVersion(current) !== undefined;

/** A newer release and when it came out, or why there is none to name. */
export type ReleaseCheck = { readonly version: string; readonly published: number } | "current" | "failed";

export async function checkRelease(fetch: FetchLike, current: string, signal: AbortSignal): Promise<ReleaseCheck> {
    const running = releaseVersion(current);
    if (running === undefined) return "failed";
    const timeout = new AbortController();
    const stop = (): void => timeout.abort();
    const timer = setTimeout(stop, CHECK_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    try {
        const response = await fetch(LATEST_RELEASE_URL, { credentials: "omit", signal: timeout.signal });
        if (!response.ok) return "failed";
        const release = await response.json() as { readonly tag_name?: unknown; readonly published_at?: unknown } | null;
        const latest = parseVersion(release?.tag_name);
        if (latest === undefined) return "failed";
        if (!isNewer(latest, running)) return "current";
        return { version: latest.join("."), published: typeof release?.published_at === "string" ? Date.parse(release.published_at) : NaN };
    } catch {
        return "failed";
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
}

/** The version to offer at launch, or undefined when there is none, it is too new, it was declined, or the check failed. */
export async function findUpdate(fetch: FetchLike, storage: PublicStorage | undefined, current: string, now: number, signal: AbortSignal): Promise<string | undefined> {
    const found = await checkRelease(fetch, current, signal);
    if (typeof found === "string" || !(now - found.published >= CATALOG_WAIT_MS)) return undefined;
    return declinedRecently(storage, found.version, now) ? undefined : found.version;
}
