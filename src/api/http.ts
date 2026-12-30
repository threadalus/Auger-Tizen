// The one place that sends requests to Silo's native /api/v2.
// Session code decides which credentials to attach; this module only transports them.

import { decodeProblem, type Problem, WireError } from "../contracts/v2/wire.ts";
import { shownLanguage } from "../i18n/language.ts";
import { type Clock, sleep } from "./clock.ts";
import { ApiError } from "./errors.ts";
import { isPermittedUrl, type ServerBase } from "./serverUrl.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface DeviceHeaders {
    readonly id: string;
    readonly name: string;
    readonly platform: string;
    readonly clientName?: string;
    readonly clientVersion?: string;
}

export const DEFAULT_CLIENT_NAME = "Auger";
export const CLIENT_NAME_MAX = 128;
export const CLIENT_VERSION_MAX = 64;

/** Header values must be Latin-1 for fetch; keep printable ASCII, clamp to server bounds, and drop trailing spaces left by slicing. */
export function sanitizeHeaderText(value: string, max: number, fallback: string): string {
    const cleaned = value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, max).trimEnd();
    return cleaned === "" ? fallback : cleaned;
}

export interface ProfileHeaders {
    readonly id: string;
    readonly token: string | undefined;
}

/**
 * `safe`: the operation may be sent again after no answer or a gateway/availability failure
 * (reads and operations the contract marks natural_idempotent).
 * `never`: the contract marks it non_retryable or domain_identity, or a replay could repeat an
 * effect (device start, poll, PIN check, refresh). The caller decides what happens next.
 */
export type RetryPolicy = "safe" | "never";

export type JsonValue = null | string | number | boolean | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined };

/** A JSON object body; members set to undefined are omitted on the wire. */
export type JsonBody = { readonly [key: string]: JsonValue | undefined };

export interface RequestSpec<T> {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    /** Operation path below /api/v2, starting with "/". */
    readonly path: `/${string}`;
    /** `path` is below the server address itself, not /api/v2. */
    readonly outsideApi?: true;
    readonly retry: RetryPolicy;
    readonly successStatus?: number;
    readonly decode: (body: unknown) => T;
    /** Optional response-aware decoder for successful statuses such as 202 with Retry-After. */
    readonly decodeResponse?: (body: unknown, status: number, retryAfterSeconds: number | undefined) => T;
    readonly body?: JsonBody;
    /** Extra request headers, e.g. If-Match. */
    readonly headers?: { readonly [name: string]: string };
    /** Receives a success response's ETag header (undefined when absent), for a write guarded by it. */
    readonly onEtag?: (etag: string | undefined) => void;
    readonly bearer?: string;
    readonly profile?: ProfileHeaders | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number;
    readonly clientFamily?: "tv";
    /** Watch Together room proof, sent as X-Room-Token. */
    readonly roomToken?: string;
    /**
     * Whether `NativeSession.call` may resend after a 401 refresh.
     * Omitted means GET may replay and every other method must not.
     * Non-retryable mutations set false explicitly; domain-identity playback writes set true.
     */
    readonly replayAfterRefresh?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1000;
/** A longer Retry-After is the caller's decision, not a transport retry. */
const MAX_RETRY_AFTER_SECONDS = 5;
const RETRYABLE_STATUSES = [502, 503, 504];
/**
 * Apple's `SubtitleDecoder.sidecarIdleTimeout`. An embedded-track extract streams as the server's
 * demux reaches each cue, so a large remux takes minutes; only silence fails it, never total time.
 */
const SUBTITLE_IDLE_TIMEOUT_MS = 60000;
/** Apple's `ExternalSubtitlePreparationPolicy.maximumFileBytes`. */
const SUBTITLE_MAX_BYTES = 4 * 1024 * 1024;

/** The opening of an HLS playlist is enough to see how it is written; `#EXT-X-DEFINE` is a header line. */
const PLAYLIST_HEAD_BYTES = 64 * 1024;
/** Longer than a healthy playlist takes to answer; a slower one is left to AVPlay. */
const PLAYLIST_HEAD_TIMEOUT_MS = 5000;

/** The address after the first `#EXT-X-STREAM-INF`: the video variant, not the `URI=` of a subtitle or audio rendition. */
function firstVariantUri(master: string): string | undefined {
    const lines = master.split(/\r?\n/);
    const tag = lines.findIndex(line => line.startsWith("#EXT-X-STREAM-INF"));
    if (tag === -1) return undefined;
    return lines.slice(tag + 1).map(line => line.trim()).find(line => line !== "" && !line.startsWith("#"));
}

/**
 * A subtitle download the origin broke off or let go quiet after the answer began: `text` is what
 * arrived. Apple's `SubtitleDecoderError.truncated`; a refused or unreachable first fetch is not one.
 */
export class SubtitleTruncated extends Error {
    readonly text: string;
    constructor(text: string) {
        super("Subtitle download ended early");
        this.text = text;
    }
}

export class NativeHttp {
    /**
     * The first 64 KiB of an HLS playlist and, when it is a master, of the first variant it lists, read the way AVPlay will read them
     * (address only, no headers). Subtitle and audio renditions are not read. One 5 s budget covers both reads. The master's own
     * failure throws and the variant's does not, so the caller treats either as "unknown", never as a verdict.
     */
    async playlistHeads(url: string, signal: AbortSignal): Promise<string[]> {
        const master = new URL(url);
        this.requirePlaylistUrl(master);
        const abort = new AbortController();
        const cancel = (): void => abort.abort();
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        const timeout = this.clock.schedule(cancel, PLAYLIST_HEAD_TIMEOUT_MS);
        try {
            const heads = [await this.readPlaylistHead(master, abort.signal)];
            const variant = firstVariantUri(heads[0] ?? "");
            if (variant === undefined) return heads;
            try {
                const address = new URL(variant, master);
                this.requirePlaylistUrl(address);
                heads.push(await this.readPlaylistHead(address, abort.signal));
            } catch {
                if (signal.aborted) throw new Error("Playlist read aborted");
            }
            return heads;
        } finally {
            timeout();
            signal.removeEventListener("abort", cancel);
        }
    }

    private requirePlaylistUrl(address: URL): void {
        if (!isPermittedUrl(address, this.base.baseUrl) || address.username || address.password) throw new Error("Invalid playlist URL");
    }

    private async readPlaylistHead(address: URL, signal: AbortSignal): Promise<string> {
        const response = await this.fetch(address.href, { signal, credentials: "omit", redirect: "error", cache: "no-store" });
        if (!response.ok || response.body === null) throw new Error("Playlist read failed");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = "";
        for (let bytes = 0; bytes < PLAYLIST_HEAD_BYTES;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            text += decoder.decode(chunk.value, { stream: true });
        }
        await reader.cancel().catch(() => undefined);
        return text + decoder.decode();
    }

    /** `fresh` reads past the HTTP cache and stores the answer there ("reload", not "no-store"), so a later ordinary read of the same URL gets the retimed cues too. */
    async subtitleText(url: string, signal: AbortSignal, fresh = false): Promise<string> {
        const address = new URL(url);
        if (!isPermittedUrl(address, this.base.baseUrl) || address.username || address.password) throw new Error("Invalid subtitle URL");
        const abort = new AbortController();
        const cancel = (): void => abort.abort();
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        let timeout = this.clock.schedule(cancel, SUBTITLE_IDLE_TIMEOUT_MS);
        const heard = (): void => {
            timeout();
            timeout = this.clock.schedule(cancel, SUBTITLE_IDLE_TIMEOUT_MS);
        };
        try {
            const response = await this.fetch(address.href, { signal: abort.signal, credentials: "omit", redirect: "error", headers: { "Accept-Language": shownLanguage() }, ...(fresh ? { cache: "reload" as const } : {}) }).catch(() => {
                if (signal.aborted) throw abortedError();
                throw new ApiError({ kind: abort.signal.aborted ? "timeout" : "network" });
            });
            if (!response.ok) throw new ApiError({ kind: "http", status: response.status, retryAfterSeconds: undefined });
            if (Number(response.headers.get("Content-Length")) > SUBTITLE_MAX_BYTES) throw new Error("Subtitle file too large");
            if (response.body === null) return "";
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let text = "";
            let bytes = 0;
            for (;;) {
                heard();
                let chunk: ReadableStreamReadResult<Uint8Array>;
                try {
                    chunk = await reader.read();
                } catch (error) {
                    if (signal.aborted) throw error;
                    throw new SubtitleTruncated(text + decoder.decode());
                }
                if (chunk.done) return text + decoder.decode();
                bytes += chunk.value.byteLength;
                if (bytes > SUBTITLE_MAX_BYTES) {
                    cancel();
                    throw new Error("Subtitle file too large");
                }
                text += decoder.decode(chunk.value, { stream: true });
            }
        } finally {
            timeout();
            signal.removeEventListener("abort", cancel);
        }
    }
    readonly base: ServerBase;
    get deviceId(): string { return this.device.id; }
    private readonly device: DeviceHeaders;
    private readonly clientName: string;
    private readonly clientVersion: string;
    private readonly fetch: FetchLike;
    private readonly clock: Clock;
    private readonly connectionCheck: (() => Promise<void>) | undefined;

    constructor(base: ServerBase, device: DeviceHeaders, fetch: FetchLike, clock: Clock,
        connectionCheck?: () => Promise<void>) {
        this.base = base;
        this.device = device;
        this.clientName = sanitizeHeaderText(device.clientName ?? DEFAULT_CLIENT_NAME, CLIENT_NAME_MAX, DEFAULT_CLIENT_NAME);
        this.clientVersion = sanitizeHeaderText(device.clientVersion ?? "", CLIENT_VERSION_MAX, "");
        this.fetch = fetch;
        this.clock = clock;
        this.connectionCheck = connectionCheck;
    }

    /**
     * GET a URL on this server and return the body unread.
     * Redirects are refused: a browser cannot follow one and drop Authorization
     * the way URLSession does (BandwidthProbeDownload.swift:403-411).
     */
    async fetchResource(url: string, spec: { readonly bearer: string; readonly profile?: ProfileHeaders; readonly signal?: AbortSignal }): Promise<Response> {
        let address: URL;
        try {
            address = new URL(url);
        } catch {
            throw new ApiError({ kind: "network" });
        }
        if (!isPermittedUrl(address, this.base.baseUrl) || address.username !== "" || address.password !== "" || address.origin !== this.base.origin) {
            throw new ApiError({ kind: "network" });
        }
        const headers = this.headers({
            method: "GET",
            path: `/${address.pathname.replace(/^\/+/, "")}${address.search}`,
            retry: "never",
            decode: () => undefined,
            bearer: spec.bearer,
            ...(spec.profile === undefined ? {} : { profile: spec.profile }),
        });
        try {
            return await this.fetch(address.href, {
                method: "GET",
                headers,
                ...(spec.signal === undefined ? {} : { signal: spec.signal }),
                redirect: "error",
                credentials: "omit",
                cache: "no-store",
            });
        } catch {
            if (spec.signal?.aborted === true) throw abortedError();
            throw new ApiError({ kind: "network" });
        }
    }

    async send<T>(spec: RequestSpec<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.sendOnce(spec);
            } catch (error) {
                if (!(error instanceof ApiError) || !this.mayRetry(spec, error, attempt)) {
                    throw error;
                }
                const delayMs = error.retryAfterSeconds === undefined ? RETRY_DELAY_MS : error.retryAfterSeconds * 1000;
                await sleep(this.clock, delayMs, spec.signal ?? neverAborts(), abortedError);
            }
        }
    }

    async verifyConnection(signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) throw abortedError();
        if (this.connectionCheck === undefined) return;
        const checking = this.connectionCheck();
        await new Promise<void>((resolve, reject) => {
            const cancel = (): void => reject(abortedError());
            signal?.addEventListener("abort", cancel, { once: true });
            checking.then(resolve, reject).finally(() => signal?.removeEventListener("abort", cancel));
        });
    }

    private mayRetry(spec: RequestSpec<unknown>, error: ApiError, attempt: number): boolean {
        if (spec.retry !== "safe" || attempt >= MAX_ATTEMPTS) {
            return false;
        }
        const kind = error.failure.kind;
        if (kind === "network" || kind === "timeout") {
            return true;
        }
        const status = error.status;
        const retryAfter = error.retryAfterSeconds;
        return (
            status !== undefined &&
            RETRYABLE_STATUSES.indexOf(status) !== -1 &&
            (retryAfter === undefined || retryAfter <= MAX_RETRY_AFTER_SECONDS)
        );
    }

    private async sendOnce<T>(spec: RequestSpec<T>): Promise<T> {
        const controller = new AbortController();
        const callerSignal = spec.signal;
        if (callerSignal?.aborted) {
            throw abortedError();
        }
        let timedOut = false;
        const onCallerAbort = (): void => controller.abort();
        callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
        const cancelTimeout = this.clock.schedule(() => {
            timedOut = true;
            controller.abort();
        }, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);

        try {
            if (this.connectionCheck !== undefined) {
                try { await this.verifyConnection(controller.signal); }
                catch (error) {
                    if (timedOut) throw new ApiError({ kind: "timeout" });
                    throw error;
                }
            }
            let response: Response;
            try {
                response = await this.fetch((spec.outsideApi ? this.base.baseUrl : this.base.apiRoot) + spec.path, {
                    method: spec.method,
                    headers: this.headers(spec),
                    body: spec.body === undefined ? null : JSON.stringify(spec.body),
                    signal: controller.signal,
                    // A redirect could carry the bearer or the request body to another origin.
                    redirect: "error",
                    credentials: "omit",
                    cache: "no-store",
                });
            } catch {
                throw new ApiError(timedOut ? { kind: "timeout" } : controller.signal.aborted ? { kind: "aborted" } : { kind: "network" });
            }
            let text: string;
            try {
                text = await response.text();
            } catch {
                throw new ApiError(timedOut ? { kind: "timeout" } : controller.signal.aborted ? { kind: "aborted" } : { kind: "network" });
            }
            // A complete answer is returned even if the caller aborted meanwhile: callers check
            // whether it is still current, and an orphaned approval must be seen to be revoked.
            if (response.ok && spec.successStatus !== undefined && response.status !== spec.successStatus) {
                throw new ApiError({ kind: "invalid_response", path: "status" });
            }
            const decoded = decodeResponse(response, text, spec.decodeResponse ?? ((body) => spec.decode(body)));
            if (response.ok) spec.onEtag?.(response.headers.get("ETag") ?? undefined);
            return decoded;
        } finally {
            cancelTimeout();
            callerSignal?.removeEventListener("abort", onCallerAbort);
        }
    }

    private headers(spec: RequestSpec<unknown>): Record<string, string> {
        const headers: Record<string, string> = {
            Accept: "application/json, application/problem+json",
            "X-Silo-Device-Id": this.device.id,
            "X-Silo-Device-Name": this.device.name,
            "X-Silo-Device-Platform": this.device.platform,
            // The bare tag of the language on screen, as silo-apple's AppLanguage.applyHeader sends it.
            "Accept-Language": shownLanguage(),
        };
        // Without these Silo falls back to User-Agent sniffing and labels the TV "Safari".
        headers["X-Silo-Client"] = this.clientName;
        if (this.clientVersion !== "") headers["X-Silo-Client-Version"] = this.clientVersion;
        if (spec.clientFamily !== undefined) headers["X-Silo-Client-Family"] = spec.clientFamily;
        if (spec.body !== undefined) {
            headers["Content-Type"] = "application/json";
        }
        if (spec.bearer !== undefined) {
            headers.Authorization = `Bearer ${spec.bearer}`;
        }
        if (spec.roomToken !== undefined) headers["X-Room-Token"] = spec.roomToken;
        Object.assign(headers, spec.headers);
        if (spec.profile !== undefined) {
            headers["X-Profile-Id"] = spec.profile.id;
            if (spec.profile.token !== undefined) {
                headers["X-Profile-Token"] = spec.profile.token;
            }
        }
        return headers;
    }
}

function decodeResponse<T>(response: Response, text: string, decode: (body: unknown, status: number, retryAfterSeconds: number | undefined) => T): T {
    const mediaType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const retryAfterSeconds = parseRetryAfter(response.headers.get("Retry-After"));

    if (response.status >= 200 && response.status < 300) {
        if (response.status === 204 || text === "") {
            return wireDecode(body => decode(body, response.status, retryAfterSeconds), undefined);
        }
        if (mediaType !== "application/json") {
            throw new ApiError({ kind: "invalid_response", path: "content-type" });
        }
        return wireDecode(body => decode(body, response.status, retryAfterSeconds), parseJson(text));
    }

    const problem = mediaType === "application/problem+json" ? readProblem(text, response.status) : undefined;
    throw new ApiError(
        problem === undefined
            ? { kind: "http", status: response.status, retryAfterSeconds }
            : { kind: "problem", problem, retryAfterSeconds },
    );
}

/** A malformed problem body still reports its HTTP status rather than failing decoding. */
function readProblem(text: string, status: number): Problem | undefined {
    try {
        const problem = decodeProblem(JSON.parse(text));
        return problem.status === status ? problem : undefined;
    } catch (error) {
        if (error instanceof WireError || error instanceof SyntaxError) {
            return undefined;
        }
        throw error;
    }
}

function wireDecode<T>(decode: (body: unknown) => T, body: unknown): T {
    try {
        return decode(body);
    } catch (error) {
        if (error instanceof WireError) {
            throw new ApiError({ kind: "invalid_response", path: error.path });
        }
        throw error;
    }
}

function parseJson(text: string): unknown {
    try {
        const parsed: unknown = JSON.parse(text);
        return parsed;
    } catch {
        throw new ApiError({ kind: "invalid_response", path: "body" });
    }
}

/** Retry-After in delta-seconds, the only form v2 sends. */
function parseRetryAfter(value: string | null): number | undefined {
    if (value === null || !/^\d+$/.test(value.trim())) {
        return undefined;
    }
    return Number(value.trim());
}

export function abortedError(): ApiError {
    return new ApiError({ kind: "aborted" });
}

function neverAborts(): AbortSignal {
    return new AbortController().signal;
}
