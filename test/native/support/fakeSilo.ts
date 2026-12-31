// An in-process Silo /api/v2 for the operations this client uses. Bodies start from the
// vendored contract fixtures; the state machine follows the server's documented rules
// (device-login.md, auth-api.md, profile-verification-tokens.md). It proves client behavior
// against the contract, not against a running server.

import { readFileSync } from "node:fs";
import type { ManualClock } from "./clock.ts";

const FIXTURES = new URL("../../../src/contracts/v2/fixtures/", import.meta.url);

export function fixture(name: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`fixture ${name} is not an object`);
    }
    return { ...parsed };
}

export interface RecordedRequest {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Record<string, unknown> | undefined;
    readonly redirect: RequestRedirect | undefined;
    readonly cache: RequestCache | undefined;
}

interface DeviceRequest {
    status: "pending" | "approved" | "denied" | "consumed" | "canceled";
    opened: boolean;
    startedAt: number;
    expiresAt: number;
}

interface Hold {
    readonly path: string;
    /** Deliver the answer even after the client aborted, as when it raced the abort. */
    readonly ignoreAbort: boolean;
    release: () => void;
    readonly released: Promise<void>;
}

/** `cut` sends `text`, then breaks the connection the way a dropped download does. */
export type Reply = { status: number; body?: unknown; text?: string; headers?: Record<string, string>; cut?: boolean };

/** Answers the browse reads once the caller's bearer and profile proof are checked. */
export interface CatalogRoutes {
    playbackStopped?(requestedFileId: string, effectiveFileId: string, position: number): void;
    route(method: string, path: string, profileId: string | undefined, body?: Record<string, unknown>, headers?: Readonly<Record<string, string>>): Reply | undefined;
}

/** The fake account's password; a test value, not a credential. */
export const FAKE_PASSWORD = "fake-password-for-tests";

export const PROBLEM_BASE = "https://siloserver.org/docs/api/v2/problems/";

export function problem(status: number, id: string, title: string, headers?: Record<string, string>): Reply {
    return {
        status,
        headers: { "Content-Type": "application/problem+json", ...headers },
        body: { type: PROBLEM_BASE + id, title, status, detail: title, instance: "urn:silo:request:000000000000000000000001" },
    };
}

/** Outside /api/v2. Silo's Jellyfin address answers it (jellycompat/router.go); the main address answers 404. */
export const JELLYFIN_BRANDING = "/Branding/Configuration";

/** The answer of Silo's Jellyfin address (jellycompat/handlers_system.go). */
export const SILO_JELLYFIN_BRANDING: Reply = {
    status: 200,
    body: { LoginDisclaimer: "Silo provides Jellyfin-compatible app support. Silo is not affiliated with or endorsed by the Jellyfin project.", SplashscreenEnabled: false },
};

export class FakeSilo {
    readonly origin: string;
    readonly serverId: string;
    /** Remote-device polling is opt-in so existing UI fixtures keep their request budgets. */
    remoteDevicesEnabled = false;
    /** Network reads only; a cache hit goes to `cacheHits`, so a count per path is a count of server answers. */
    readonly requests: RecordedRequest[] = [];
    /** Reads answered from the modelled HTTP cache, with no network read. */
    readonly cacheHits: RecordedRequest[] = [];
    /** Replies that replace the next answer for a path, first in first out. */
    readonly scripted = new Map<string, Reply[]>();
    /**
     * A browser-style HTTP cache, off by default. Every 200 GET answer is stored unless the request or the answer says no-store. A
     * default-mode read reuses a fresh copy (a max-age and no no-cache) with no network read; a no-cache copy needs revalidation, and
     * with no validator (the server sends none for retimeable subtitles) that is a network read. "force-cache" and "only-if-cached"
     * take any stored copy, fresh or not, and "only-if-cached" fails with none; "reload" and "no-cache" go to the network, "reload"
     * replacing the copy. Copies never expire, and a cache hit can still be held or dropped like any read.
     */
    modelHttpCache = false;
    private readonly httpCache = new Map<string, Reply & { readonly fresh: boolean }>();
    readonly devices = new Map<string, DeviceRequest>();
    /** refresh token -> session id; access token -> session id. */
    private readonly refreshTokens = new Map<string, number>();
    private readonly accessTokens = new Map<string, number>();
    /** Access tokens minted while the account held a temporary password. */
    private readonly restrictedTokens = new Set<string>();
    readonly revokedSessions = new Set<number>();
    readonly pins = new Map<string, string>([["p-kid", "2468"]]);
    private readonly pinRevision = new Map<string, number>([["p-kid", 1]]);
    private readonly profileTokens = new Map<string, { profileId: string; revision: number }>();
    private readonly holds: Hold[] = [];
    /** Requests waiting on a hold right now: a test delays these on purpose. */
    heldReplies = 0;
    /** Paths whose next request is processed but whose answer is lost on the way back. */
    private readonly dropped: string[] = [];
    /** Further operations, e.g. playback; answered before the 404 fallback. */
    readonly extraRoutes: ((method: string, path: string, headers: Record<string, string>, body: Record<string, unknown> | undefined) => Reply | undefined)[] = [];
    /** Answers GET /stream/... and /playback/transcode/... without sign-in, as a media URL carries its own credential. Unset, it falls through to the 404. */
    streamPlaylist: Reply | ((path: string) => Reply) | undefined;
    /** Browse reads (test/native/support/fakeCatalog.ts); unset, they answer 404. */
    catalog: CatalogRoutes | undefined;
    /** The household GET /profiles returns: the fixture's owner and a PIN-locked child. */
    profiles: Record<string, unknown> = household();
    pinAttempts = 0;
    passwordChangeRequired = false;
    /**
     * Device-login account role. `undefined` keeps the fixture.
     * `null` omits the field, as a credential saved before role was stored.
     */
    accountRole: string | null | undefined = undefined;
    /** The next approved device login or password sign-in uses this person, once. */
    nextUser: { id: string; username: string } | undefined;
    lockedUntil = 0;
    private nextId = 1;
    private readonly clock: ManualClock;

    constructor(clock: ManualClock, serverId = "3f2a9d5e-6b1c-4c7e-9a0d-2f4b8c1e7a35", origin = "https://silo.example.test") {
        this.clock = clock;
        this.serverId = serverId;
        this.origin = origin;
    }

    // --- test controls ---

    open(deviceCode: string): void {
        const request = this.mustDevice(deviceCode);
        request.opened = true;
        // Every lookup holds the code at least five more minutes, never past 30 after start.
        request.expiresAt = Math.min(request.startedAt + 30 * 60000, Math.max(request.expiresAt, this.clock.now() + 5 * 60000));
    }

    approve(deviceCode: string): void {
        this.mustDevice(deviceCode).status = "approved";
    }

    deny(deviceCode: string): void {
        this.mustDevice(deviceCode).status = "denied";
    }

    /** Revokes every login session, as an administrator's account-wide revocation would. */
    revokeAllSessions(): void {
        for (const session of [...this.accessTokens.values(), ...this.refreshTokens.values()]) {
            this.revokedSessions.add(session);
        }
    }

    /** Invalidates every access token, as their expiry would. */
    expireAccessTokens(): void {
        this.accessTokens.clear();
    }

    changePin(profileId: string, pin: string): void {
        this.pins.set(profileId, pin);
        this.pinRevision.set(profileId, (this.pinRevision.get(profileId) ?? 0) + 1);
    }

    hold(path: string, ignoreAbort = false): Hold {
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });
        const hold: Hold = { path, ignoreAbort, release, released };
        this.holds.push(hold);
        return hold;
    }

    dropNextAnswer(path: string): void {
        this.dropped.push(path);
    }

    script(path: string, ...replies: Reply[]): void {
        this.scripted.set(path, [...(this.scripted.get(path) ?? []), ...replies]);
    }

    issued(sessionId: number): { accessToken: string; refreshToken: string } {
        for (const [refreshToken, id] of this.refreshTokens) {
            if (id === sessionId) {
                for (const [accessToken, accessId] of this.accessTokens) {
                    if (accessId === sessionId) {
                        return { accessToken, refreshToken };
                    }
                }
            }
        }
        throw new Error(`no live tokens for session ${sessionId}`);
    }

    paths(): string[] {
        return this.requests.map((request) => `${request.method} ${request.path}`);
    }

    // --- transport ---

    readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
        // The server also publishes transcode playlists at its root, outside /api/v2; its Jellyfin address serves branding there.
        const atRoot = url.startsWith(`${this.origin}/playback/transcode/`) || url === this.origin + JELLYFIN_BRANDING;
        const prefix = atRoot ? this.origin : `${this.origin}/api/v2`;
        if (!url.startsWith(prefix)) {
            throw new TypeError("Failed to fetch");
        }
        const path = url.slice(prefix.length);
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((value, key) => {
            headers[key.toLowerCase()] = value;
        });
        const body = typeof init.body === "string" ? toRecord(JSON.parse(init.body)) : undefined;
        const method = init.method ?? "GET";
        // A cache hit is logged apart, checked for abort and held or dropped like any read; only its answer comes from the stored copy.
        const stored = this.modelHttpCache && method === "GET" ? this.httpCache.get(path) : undefined;
        const anyCopy = init.cache === "force-cache" || init.cache === "only-if-cached";
        const cached = stored !== undefined && (anyCopy || ((init.cache === undefined || init.cache === "default") && stored.fresh)) ? stored : undefined;
        if (this.modelHttpCache && init.cache === "only-if-cached" && cached === undefined) throw new TypeError("Failed to fetch");
        (cached === undefined ? this.requests : this.cacheHits).push({ method, path, headers, body, redirect: init.redirect, cache: init.cache });

        const signal = init.signal ?? undefined;
        if (signal?.aborted) {
            throw new DOMException("The operation was aborted.", "AbortError");
        }
        // The server acts at once; a held answer is only delayed on its way back.
        let reply = cached ?? this.scripted.get(path)?.shift() ?? this.route(method, path, headers, body);
        if (method === "GET" && path === "/playback/capabilities" && !this.remoteDevicesEnabled && reply.body !== undefined && typeof reply.body === "object" && reply.body !== null && !Array.isArray(reply.body)) {
            const capability = reply.body as Record<string, unknown>;
            if (Array.isArray(capability.features)) {
                reply = { ...reply, body: { ...capability, features: capability.features.filter(feature => feature !== "remote_devices_v1") } };
            }
        }
        const dropIndex = this.dropped.indexOf(path);
        if (dropIndex !== -1) {
            this.dropped.splice(dropIndex, 1);
            throw new TypeError("Failed to fetch");
        }
        // A hold without a query holds that path with any query.
        const holdIndex = this.holds.findIndex((candidate) => candidate.path === path || candidate.path === path.split("?")[0]);
        const hold = holdIndex === -1 ? undefined : this.holds.splice(holdIndex, 1)[0];
        if (hold !== undefined) {
            this.heldReplies++;
            try {
                await waitOrAbort(hold.released, hold.ignoreAbort ? undefined : signal);
            } finally {
                this.heldReplies--;
            }
        }
        const responseHeaders = new Headers(reply.headers);
        if (reply.body !== undefined && !responseHeaders.has("Content-Type")) {
            responseHeaders.set("Content-Type", "application/json");
        }
        if (reply.cut === true) {
            const sent = new TextEncoder().encode(reply.text ?? "");
            let pulls = 0;
            // Erroring a stream drops its queue, so the text goes out on the first read and the break on the next.
            const cutBody = new ReadableStream<Uint8Array>({ pull(stream) { if (pulls++ === 0) stream.enqueue(sent); else stream.error(new TypeError("network error")); } });
            return new Response(cutBody, { status: reply.status, headers: responseHeaders });
        }
        const text = reply.text ?? (reply.body === undefined ? null : JSON.stringify(reply.body));
        const control = responseHeaders.get("Cache-Control") ?? "";
        if (this.modelHttpCache && method === "GET" && cached === undefined && init.cache !== "no-store" && reply.status === 200 && text !== null) {
            const maxAge = Number(/max-age=(\d+)/.exec(control)?.[1] ?? "0");
            if (/no-store/.test(control)) this.httpCache.delete(path);
            else this.httpCache.set(path, { status: reply.status, text, headers: Object.fromEntries(responseHeaders.entries()), fresh: maxAge > 0 && !/no-cache/.test(control) });
        }
        return new Response(text, { status: reply.status, headers: responseHeaders });
    };

    private route(method: string, path: string, headers: Record<string, string>, body: Record<string, unknown> | undefined): Reply {
        const key = `${method} ${path}`;
        switch (key) {
            case "GET /system/info":
                return { status: 200, body: { ...fixture("get_system_info_ok"), request_origin: this.origin } };
            case "GET /system/identity":
                return { status: 200, body: { server_id: this.serverId } };
            case "GET /system/setup":
                // get_setup_status_ok: an administrator exists, so sign-in can continue.
                return { status: 200, body: { needs_setup: false, wizard_completed: false } };
            case `GET ${JELLYFIN_BRANDING}`:
                return { status: 404, text: "404 page not found\n", headers: { "Content-Type": "text/plain; charset=utf-8" } };
            case "GET /auth/device/capability":
                return { status: 200, body: fixture("get_device_login_capability_ok") };
            case "POST /auth/device/start":
                return this.startDevice();
            case "POST /auth/device/poll":
                return this.pollDevice(String(body?.device_code));
            case "POST /auth/device/cancel":
                return this.cancelDevice(String(body?.device_code));
            case "POST /auth/refresh":
                return this.refresh(String(body?.refresh_token));
            case "GET /auth/providers":
                return { status: 200, body: fixture("list_auth_providers_ok") };
            case "POST /auth/login":
                return this.login(body);
            case "POST /auth/logout": {
                const session = this.authenticate(headers);
                if (session === undefined) {
                    return problem(401, "authentication_required", "Authentication required");
                }
                this.revokedSessions.add(session);
                return { status: 204 };
            }
        }
        if (method === "GET" && /^\/(?:stream|playback\/transcode)\//.test(path) && this.streamPlaylist !== undefined) {
            return typeof this.streamPlaylist === "function" ? this.streamPlaylist(path) : this.streamPlaylist;
        }
        // Until the password changes, the session may only log out (auth-api.md, temporary passwords).
        const denied = this.denyUnauthenticated(headers);
        if (denied !== undefined) {
            return denied;
        }
        if (key === "GET /profiles") {
            return { status: 200, body: this.profiles };
        }
        const pinMatch = /^\/profiles\/([^/]+)\/verify-pin$/.exec(path);
        if (method === "POST" && pinMatch?.[1] !== undefined) {
            return this.verifyPin(decodeURIComponent(pinMatch[1]), headers, String(body?.pin));
        }
        if (method === "GET" && path === "/catalog/probe") {
            return this.profileRefusal(headers) ?? { status: 200, body: { profile: headers["x-profile-id"] ?? null } };
        }
        if (this.catalog !== undefined) {
            const refusal = this.profileRefusal(headers);
            if (refusal !== undefined) {
                return refusal;
            }
            const reply = this.catalog.route(method, path, headers["x-profile-id"], body, headers);
            if (reply !== undefined) {
                return reply;
            }
        }
        for (const extra of this.extraRoutes) {
            const reply = extra(method, path, headers, body);
            if (reply !== undefined) {
                return reply;
            }
        }
        return problem(404, "not_found", "Not found");
    }

    private startDevice(): Reply {
        const deviceCode = `dev-${this.nextId++}`;
        const now = this.clock.now();
        this.devices.set(deviceCode, { status: "pending", opened: false, startedAt: now, expiresAt: now + 900000 });
        return {
            status: 201,
            body: { ...fixture("start_device_login_ok"), device_code: deviceCode, expires_at: new Date(now + 900000).toISOString() },
        };
    }

    private pollDevice(deviceCode: string): Reply {
        const request = this.devices.get(deviceCode);
        if (request === undefined) {
            return problem(404, "not_found", "Not found");
        }
        const base = { profile_id: "", profile_token: "", temporary: false, poll_after: 5, opened: request.opened };
        if (request.status === "pending" && this.clock.now() >= request.expiresAt) {
            return { status: 200, body: { ...base, status: "expired" } };
        }
        if (request.status === "pending") {
            return { status: 200, body: { ...fixture("poll_device_login_opened"), opened: request.opened, expires_at: new Date(request.expiresAt).toISOString() } };
        }
        if (request.status === "approved") {
            request.status = "consumed";
            const ok = fixture("poll_device_login_ok");
            const tokens = toRecord(ok.tokens);
            const user = toRecord(tokens.user);
            const account: Record<string, unknown> = { ...user, password_change_required: this.passwordChangeRequired };
            if (this.accountRole === null) delete account.role;
            else if (this.accountRole !== undefined) account.role = this.accountRole;
            return { status: 200, body: { ...ok, tokens: { ...tokens, ...this.mintSession(), user: this.accountUser(account) } } };
        }
        return { status: 200, body: { ...base, status: request.status } };
    }

    private cancelDevice(deviceCode: string): Reply {
        const request = this.devices.get(deviceCode);
        if (request === undefined) {
            return { status: 404, headers: { "Content-Type": "application/problem+json" }, body: fixture("cancel_device_login_not_found") };
        }
        if (request.status === "pending" || request.status === "approved") {
            request.status = "canceled";
        }
        return { status: 200, body: { status: request.status } };
    }

    /** LoginInputBody: username and password of at least one character; one account, `laura`. */
    private login(body: Record<string, unknown> | undefined): Reply {
        const problemReply = (status: number, name: string): Reply => ({ status, headers: { "Content-Type": "application/problem+json" }, body: fixture(name) });
        if (typeof body?.username !== "string" || body.username === "" || typeof body.password !== "string" || body.password === "") {
            return problemReply(422, "login_password_required");
        }
        // Unknown names and wrong passwords get the same answer, so the reply reveals no account.
        if (body.username !== "laura" || body.password !== FAKE_PASSWORD) {
            return problemReply(401, "login_invalid_credentials");
        }
        const ok = fixture("login_ok");
        return { status: 200, body: { ...ok, ...this.mintSession(), user: this.accountUser({ ...toRecord(ok.user), password_change_required: this.passwordChangeRequired }) } };
    }

    private accountUser(user: Record<string, unknown>): Record<string, unknown> {
        const next = this.nextUser;
        if (next === undefined) return user;
        this.nextUser = undefined;
        return { ...user, id: next.id, username: next.username };
    }

    private mintSession(sessionId = this.nextId++): { access_token: string; refresh_token: string; expires_in: number } {
        const serial = this.nextId++;
        const access = `acc-${sessionId}-${serial}`;
        const refresh = `ref-${sessionId}-${serial}`;
        this.accessTokens.set(access, sessionId);
        if (this.passwordChangeRequired) {
            this.restrictedTokens.add(access);
        }
        this.refreshTokens.set(refresh, sessionId);
        return { access_token: access, refresh_token: refresh, expires_in: 3600 };
    }

    private refresh(refreshToken: string): Reply {
        const session = this.refreshTokens.get(refreshToken);
        if (session === undefined || this.revokedSessions.has(session)) {
            return { status: 401, headers: { "Content-Type": "application/problem+json" }, body: fixture("refresh_session_revoked") };
        }
        this.refreshTokens.delete(refreshToken);
        return { status: 200, body: this.mintSession(session) };
    }

    authenticate(headers: Record<string, string>): number | undefined {
        const match = /^Bearer (.+)$/.exec(headers.authorization ?? "");
        const session = match?.[1] === undefined ? undefined : this.accessTokens.get(match[1]);
        return session === undefined || this.revokedSessions.has(session) ? undefined : session;
    }

    private denyUnauthenticated(headers: Record<string, string>): Reply | undefined {
        if (this.authenticate(headers) === undefined) {
            return problem(401, "authentication_required", "Authentication required");
        }
        const token = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1] ?? "";
        return this.restrictedTokens.has(token) ? problem(403, "password_change_required", "Password change required") : undefined;
    }

    private verifyPin(profileId: string, headers: Record<string, string>, pin: string): Reply {
        const now = this.clock.now();
        if (now < this.lockedUntil) {
            return problem(429, "rate_limited", "Rate limited", { "Retry-After": String(Math.ceil((this.lockedUntil - now) / 1000)) });
        }
        this.pinAttempts++;
        if (this.pins.get(profileId) !== pin) {
            if (this.pinAttempts >= 5) {
                this.lockedUntil = now + 300000;
            }
            return { status: 200, body: fixture("verify_profile_pin_wrong") };
        }
        this.pinAttempts = 0;
        const token = `pvt-${this.nextId++}`;
        this.profileTokens.set(token, { profileId, revision: this.pinRevision.get(profileId) ?? 0 });
        return { status: 200, body: { ...fixture("verify_profile_pin_ok"), profile_token: token } };
    }

    /** A profile-scoped read naming a PIN profile without its current proof; route() has already checked the bearer. */
    private profileRefusal(headers: Record<string, string>): Reply | undefined {
        const profileId = headers["x-profile-id"];
        if (profileId !== undefined && this.pins.has(profileId)) {
            const proof = this.profileTokens.get(headers["x-profile-token"] ?? "");
            if (proof === undefined || proof.profileId !== profileId || proof.revision !== this.pinRevision.get(profileId)) {
                return { status: 403, headers: { "Content-Type": "application/problem+json" }, body: fixture("profile_verification_required") };
            }
        }
        return undefined;
    }

    private mustDevice(deviceCode: string): DeviceRequest {
        const request = this.devices.get(deviceCode);
        if (request === undefined) {
            throw new Error(`unknown device code ${deviceCode}`);
        }
        return request;
    }
}

function household(): Record<string, unknown> {
    const collection = fixture("list_profiles_ok");
    const items = Array.isArray(collection.items) ? collection.items : [];
    const owner = toRecord(items[0]);
    return { ...collection, items: [owner, { ...owner, id: "p-kid", name: "Kid", has_pin: true, is_primary: false, is_child: true }] };
}

function toRecord(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("expected an object");
    }
    return { ...value };
}

function waitOrAbort(released: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
        return released;
    }
    return new Promise<void>((resolve, reject) => {
        const abort = (): void => reject(new DOMException("The operation was aborted.", "AbortError"));
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener("abort", abort, { once: true });
        released.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, reject);
    });
}
