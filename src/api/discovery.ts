// Confirms an address is a Silo server that speaks /api/v2 before any credential is sent to it.

import type { Clock } from "./clock.ts";
import { ApiError } from "./errors.ts";
import { type DeviceHeaders, type FetchLike, NativeHttp } from "./http.ts";
import { operations } from "./operations.ts";
import { parseServerUrl, type ServerUrlProblem } from "./serverUrl.ts";

const SUPPORTED_API_MAJOR = 2;

export interface ServerConnection {
    readonly http: NativeHttp;
    /** Stable deployment identity from getServerIdentity; self-asserted, never authorizes alone. */
    readonly serverId: string;
    readonly serverVersion: string;
}

export type DiscoveryResult =
    | { readonly status: "connected"; readonly server: ServerConnection }
    | { readonly status: "invalid_url"; readonly problem: ServerUrlProblem }
    | { readonly status: "unreachable" }
    /** Answers, but not as a Silo /api/v2 server (a v1-only alpha server, or not Silo). */
    | { readonly status: "not_silo_v2" }
    /** Silo's separate address for Jellyfin apps, not the main server address. */
    | { readonly status: "jellyfin_compat" }
    | { readonly status: "server_error"; readonly transient?: true };

export async function discoverServer(
    input: string,
    device: DeviceHeaders,
    fetch: FetchLike,
    clock: Clock,
    signal?: AbortSignal,
): Promise<DiscoveryResult> {
    const parsed = parseServerUrl(input);
    if (!parsed.ok) {
        return { status: "invalid_url", problem: parsed.problem };
    }
    const http = new NativeHttp(parsed.base, device, fetch, clock);
    try {
        const info = await http.send({ ...operations.systemInfo(), signal });
        if (info.apiMajor !== SUPPORTED_API_MAJOR) {
            return { status: "not_silo_v2" };
        }
        const serverId = await http.send({ ...operations.serverIdentity(), signal });
        return { status: "connected", server: { http, serverId, serverVersion: info.serverVersion } };
    } catch (error) {
        return failedDiscovery(http, error, signal);
    }
}

type FailedDiscovery = Exclude<DiscoveryResult, { readonly status: "connected" }>;

/**
 * A failed public probe. An abort is rethrown so the caller can drop it.
 * A 404 asks once more, as Apple's `APIv2Probe` does: an older Silo, or a proxy with its own 404 page, sends no
 * `jellyfin_compat_endpoint` problem, and its Jellyfin address is known only by its branding.
 */
export async function failedDiscovery(http: NativeHttp, error: unknown, signal?: AbortSignal): Promise<FailedDiscovery> {
    const failed = classifyFailure(error);
    if (failed.status !== "not_silo_v2" || !(error instanceof ApiError) || error.status !== 404) {
        return failed;
    }
    try {
        return (await http.send({ ...operations.siloJellyfinBranding(), signal })) ? { status: "jellyfin_compat" } : failed;
    } catch (checkError) {
        if (checkError instanceof ApiError && !checkError.aborted) {
            return failed;
        }
        throw checkError;
    }
}

function classifyFailure(error: unknown): FailedDiscovery {
    if (!(error instanceof ApiError)) {
        throw error;
    }
    if (error.aborted) {
        throw error;
    }
    if (error.problemId === "jellyfin_compat_endpoint") {
        return { status: "jellyfin_compat" };
    }
    const kind = error.failure.kind;
    if (kind === "network" || kind === "timeout") {
        return { status: "unreachable" };
    }
    const status = error.status;
    if (kind === "invalid_response" || status === 404 || status === 410) {
        return { status: "not_silo_v2" };
    }
    return error.transient ? { status: "server_error", transient: true } : { status: "server_error" };
}
