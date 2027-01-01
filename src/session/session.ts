// The single owner of one server's native account session and the active profile's proof.
// Every authenticated /api/v2 call goes through `call`, so credentials are attached, refreshed
// and withdrawn in one place.
//
// Authority changes (sign-in, sign-out, session end, profile switch, revoked PIN proof) abort
// every request made under the old authority and notify listeners, so a late answer can never
// act for an account or profile that is no longer active. The player listens for these.

import { ApiError } from "../api/errors.ts";
import type { ServerConnection } from "../api/discovery.ts";
import type { Clock } from "../api/clock.ts";
import { abortedError, type NativeHttp, type RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import type { AccountSummary, IssuedTokens } from "../contracts/v2/wire.ts";
import type { CredentialVault, StoredCredential, VaultClear } from "./credentialVault.ts";
import { randomHex, type PublicStorage, type RandomBytes } from "./deviceIdentity.ts";
import { browseCache, observesSessionRefusal, type BrowseCache } from "./browseCache.ts";
import type { TizenKeyManager } from "./secretStore.ts";

export type AuthorityChangeReason =
    | "signed_in"
    | "signed_out"
    /** The server refused the refresh: signed out without asking. */
    | "session_expired"
    | "profile_selected"
    | "profile_cleared"
    /** The server stopped accepting the profile's PIN proof (PIN changed, proof expired). */
    | "profile_proof_revoked";

export interface AuthorityChange {
    readonly reason: AuthorityChangeReason;
    /** Increases on every change; work started under an older value must stop. */
    readonly generation: number;
}

export type AuthorityListener = (change: AuthorityChange) => void;

export type RestoreResult = "signed_in" | "signed_out" | "storage_corrupt" | "storage_unavailable";

export type Persistence = "persistent" | "session_only";

export type RefreshOutcome =
    | { readonly status: "refreshed" }
    | { readonly status: "session_ended" }
    /** Server or network unavailable; tokens kept, try again after the delay. */
    | { readonly status: "unavailable"; readonly retryAfterSeconds: number | undefined; readonly transportFailure?: "network" | "timeout" }
    | { readonly status: "aborted" }
    | { readonly status: "signed_out" };

export interface InstallResult {
    readonly persistence: Persistence;
    /** How the record of the session stored before was removed; `failed`: it may be restored after a restart. */
    readonly previousSession: VaultClear;
}

export interface LogoutResult {
    readonly storage: VaultClear;
    readonly server: "revoked" | "already_ended" | "unreachable" | "not_signed_in";
}

export interface ActiveProfile {
    readonly id: string;
    /** X-Profile-Token for a PIN-locked profile; persisted only after explicit device remembrance. */
    readonly token: string | undefined;
}

export type AuthorizedSpec<T> = Omit<RequestSpec<T>, "bearer" | "profile"> & {
    /** Attach X-Profile-Id/X-Profile-Token of the active profile. */
    readonly profileScoped: boolean;
    /**
     * Resend once after a 401 and a successful refresh.
     * Omitted means GET may replay and other methods must not. Operation builders set the flag
     * explicitly on non-retryable mutations so spreads inherit the policy.
     */
    readonly replayAfterRefresh?: boolean;
};

/** Refresh failed before dispatch (or after an explicit 401 refusal). */
export class SessionRefreshError extends ApiError {}

export class SessionError extends Error {
    readonly reason: "signed_out" | "session_ended" | "unavailable";
    readonly retryAfterSeconds: number | undefined;

    constructor(reason: SessionError["reason"], retryAfterSeconds?: number) {
        super(`Session ${reason}`);
        this.name = "SessionError";
        this.reason = reason;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

/** Refresh this long before the access token's stated expiry. */
const REFRESH_SKEW_MS = 30000;
const LOGOUT_TIMEOUT_MS = 5000;
const EPOCH_BYTES = 16;

export class NativeSession {
    readonly server: ServerConnection;
    private readonly vault: CredentialVault;
    private readonly clock: Clock;
    private readonly random: RandomBytes;
    private readonly beforeInstall: ((accountId: string) => Promise<void>) | undefined;
    private readonly publicStorage: PublicStorage | undefined;
    private readonly keyManager: TizenKeyManager | undefined;
    private credential: StoredCredential | undefined;
    private profile: ActiveProfile | undefined;
    private persistenceMode: Persistence;
    /** Increases on every sign-in and sign-out; a refresh from an older epoch is discarded. */
    private accountEpoch = 0;
    private generation = 0;
    /** Aborted when the account changes: refreshes. */
    private accountController = new AbortController();
    /** Aborted on any authority change: API calls. */
    private authorityController = new AbortController();
    private refreshing: Promise<RefreshOutcome> | undefined;
    private readonly listeners: AuthorityListener[] = [];

    constructor(server: ServerConnection, vault: CredentialVault, clock: Clock, random: RandomBytes,
        options?: {
            beforeInstall: (accountId: string) => Promise<void>;
            publicStorage: PublicStorage | undefined;
            keyManager: TizenKeyManager | undefined;
        }) {
        this.server = server;
        this.vault = vault;
        this.clock = clock;
        this.random = random;
        this.beforeInstall = options?.beforeInstall;
        this.publicStorage = options?.publicStorage;
        this.keyManager = options?.keyManager;
        this.persistenceMode = vault.persistent ? "persistent" : "session_only";
    }

    get http(): NativeHttp {
        return this.server.http;
    }

    get signedIn(): boolean {
        return this.credential !== undefined;
    }

    get account(): { readonly id: string; readonly username: string; readonly role?: string } | undefined {
        const credential = this.credential;
        return credential === undefined ? undefined : { id: credential.accountId, username: credential.username, ...(credential.role === undefined ? {} : { role: credential.role }) };
    }

    /** Renewed by every sign-in; undefined while signed out. */
    get signInEpoch(): string | undefined {
        return this.credential?.signInEpoch;
    }

    get persistence(): Persistence {
        return this.persistenceMode;
    }

    get activeProfile(): ActiveProfile | undefined {
        return this.profile;
    }

    get authorityGeneration(): number {
        return this.generation;
    }

    /** Aborts when the current account or profile authority ends. */
    get authoritySignal(): AbortSignal {
        return this.authorityController.signal;
    }

    onAuthorityChange(listener: AuthorityListener): () => void {
        this.listeners.push(listener);
        return () => {
            const index = this.listeners.indexOf(listener);
            if (index !== -1) {
                this.listeners.splice(index, 1);
            }
        };
    }

    async restore(signal?: AbortSignal): Promise<RestoreResult> {
        if (signal?.aborted) throw new ApiError({ kind: "aborted" });
        const loaded = await this.vault.load(signal);
        if (signal?.aborted) throw new ApiError({ kind: "aborted" });
        switch (loaded.status) {
            case "found":
                if (loaded.credential.serverId !== this.server.serverId) {
                    // Another deployment now answers at this address: its tokens are not ours to send.
                    if (signal?.aborted) throw new ApiError({ kind: "aborted" });
                    await this.vault.clear();
                    return "signed_out";
                }
                // Saved before epochs existed: stamp one. A refused save only means a new epoch next start.
                const credential = loaded.credential.signInEpoch === undefined
                    ? { ...loaded.credential, signInEpoch: randomHex(this.random, EPOCH_BYTES) }
                    : loaded.credential;
                if (signal?.aborted) throw new ApiError({ kind: "aborted" });
                this.beginAccount(credential);
                if (credential !== loaded.credential) await this.vault.save(credential);
                return "signed_in";
            case "none":
                return "signed_out";
            case "corrupt":
                return "storage_corrupt";
            case "unavailable":
                return "storage_unavailable";
        }
    }

    /**
     * Takes the tokens a device or password sign-in collected. Undefined when a sign-out or another sign-in
     * replaced this account while it was being stored.
     */
    async installDeviceLogin(tokens: IssuedTokens, account: AccountSummary): Promise<InstallResult | undefined> {
        const credential: StoredCredential = {
            baseUrl: this.http.base.baseUrl,
            serverId: this.server.serverId,
            accountId: account.id,
            username: account.username,
            ...(account.role === undefined ? {} : { role: account.role }),
            signInEpoch: randomHex(this.random, EPOCH_BYTES),
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessExpiresAt: this.clock.now() + tokens.expiresInSeconds * 1000,
        };
        const replaced = this.credential;
        this.beginAccount(credential);
        if (replaced !== undefined) {
            // This TV drops the replaced session's tokens; end it on the server rather than leave it open.
            void revokeIssuedTokens(this.http, replaced);
        }
        const epoch = this.accountEpoch;
        await this.beforeInstall?.(account.id);
        if (this.accountEpoch !== epoch) return undefined;
        // Whatever was stored before (even an account this run could not read) must not come
        // back after a restart if this save fails.
        const previousSession = await this.vault.prepareSignIn(credential);
        const current = this.credential;
        if (this.accountEpoch !== epoch || current === undefined) {
            return undefined;
        }
        // Refresh may rotate the pair while cleanup is pending.
        const saved = await this.vault.save(current);
        if (this.accountEpoch !== epoch) {
            return undefined;
        }
        this.persistenceMode = this.vault.persistent && saved === "saved" ? "persistent" : "session_only";
        return { persistence: this.persistenceMode, previousSession };
    }

    get browseCache(): BrowseCache | undefined {
        if (this.credential === undefined || this.profile === undefined) return undefined;
        return browseCache(this.publicStorage, [this.server.serverId, this.credential.accountId, this.profile.id], this.authoritySignal, this.keyManager);
    }

    call<T>(spec: AuthorizedSpec<T>): Promise<T> {
        const cache = spec.profileScoped && !spec.signal?.aborted && observesSessionRefusal(spec) ? this.browseCache : undefined;
        if (cache === undefined) return this.dispatch(spec);
        return cache.observeRefusal(spec, () => this.dispatch(spec));
    }

    /** A grant can arrive after exit. Keep its release bound to the opening Profile, even then. */
    async acquire<T>(spec: AuthorizedSpec<T>, stop: (grant: T) => RequestSpec<undefined> | undefined) {
        let release = async (): Promise<void> => {};
        const value = await this.dispatch(spec, (grant, send) => {
            const request = stop(grant);
            if (request !== undefined) release = async () => { await send(request); };
        });
        return { value, release };
    }

    private async dispatch<T>(spec: AuthorizedSpec<T>, retain?: (grant: T, send: (request: RequestSpec<undefined>) => Promise<undefined>) => void): Promise<T> {
        // The call acts for the authority it started under; after every wait, a change of
        // authority or the caller's abort ends it (the transport returns answers that complete late).
        const generation = this.generation;
        const login = this.accountEpoch;
        const ensureCurrent = (): void => {
            if (this.generation !== generation || spec.signal?.aborted === true) {
                throw abortedError();
            }
        };
        let replayed = false;
        for (;;) {
            const credential = await this.freshCredential(ensureCurrent);
            ensureCurrent();
            const profile = spec.profileScoped ? this.profile : undefined;
            const linked = linkSignals(this.authorityController.signal, spec.signal);
            try {
                // Once a grant request is sent, drain its one bounded answer so even an orphan can be released.
                const result = await this.http.send({ ...spec, bearer: credential.accessToken, profile, signal: retain ? undefined : linked.signal });
                if (retain) {
                    retain(result, request => this.http.send({
                        ...request, profile,
                        bearer: this.accountEpoch === login && this.credential !== undefined
                            ? this.credential.accessToken : credential.accessToken,
                    }));
                } else ensureCurrent();
                return result;
            } catch (error) {
                if (!(error instanceof ApiError)) {
                    throw error;
                }
                ensureCurrent();
                if (error.status === 401 && !replayed) {
                    const outcome = await this.refreshAfterRejection(credential);
                    throwUnlessRefreshed(outcome);
                    ensureCurrent();
                    // Mutations default off so ad-hoc POST/PUT/DELETE specs cannot double-apply
                    // after refresh; GET defaults on. Domain-identity playback writes set true.
                    const mayReplay = spec.replayAfterRefresh ?? spec.method === "GET";
                    if (mayReplay) {
                        replayed = true;
                        continue;
                    }
                }
                if (error.status === 403 && error.problemId === "profile_verification_required" && profile?.token !== undefined && this.profile === profile) {
                    this.setProfile(undefined, "profile_proof_revoked");
                }
                throw error;
            } finally {
                linked.dispose();
            }
        }
    }

    /**
     * The account access token for a media URL the platform player fetches without headers
     * (AVPlay sends the `token` query instead). Refreshed first when about to expire, as `call` does.
     */
    async mediaToken(signal?: AbortSignal): Promise<string> {
        const generation = this.generation;
        const ensureCurrent = (): void => {
            if (this.generation !== generation || signal?.aborted === true) {
                throw abortedError();
            }
        };
        await this.http.verifyConnection(signal);
        const credential = await this.freshCredential(ensureCurrent);
        ensureCurrent();
        return credential.accessToken;
    }

    /**
     * GET a same-origin URL with the account and the active profile, the way a
     * profile-scoped read does. A 401 refreshes once and sends the GET again.
     * The body is left unread for the bandwidth probe.
     */
    async authorizedFetch(url: string, signal?: AbortSignal): Promise<Response> {
        const generation = this.generation;
        const ensureCurrent = (): void => {
            if (this.generation !== generation || signal?.aborted === true) throw abortedError();
        };
        const profile = this.profile;
        if (profile === undefined) throw new SessionError("signed_out");
        let replayed = false;
        for (;;) {
            const credential = await this.freshCredential(ensureCurrent);
            ensureCurrent();
            const linked = linkSignals(this.authorityController.signal, signal);
            try {
                const response = await this.http.fetchResource(url, {
                    bearer: credential.accessToken,
                    profile: { id: profile.id, token: profile.token },
                    signal: linked.signal,
                });
                if (response.status === 401 && !replayed) {
                    await response.body?.cancel().catch(() => undefined);
                    const outcome = await this.refreshAfterRejection(credential);
                    throwUnlessRefreshed(outcome);
                    ensureCurrent();
                    replayed = true;
                    continue;
                }
                ensureCurrent();
                return response;
            } finally {
                linked.dispose();
            }
        }
    }

    private async freshCredential(ensureCurrent: () => void): Promise<StoredCredential> {
        ensureCurrent();
        const credential = this.credential;
        if (credential === undefined) {
            throw new SessionError("signed_out");
        }
        if (credential.accessExpiresAt - this.clock.now() > REFRESH_SKEW_MS) {
            return credential;
        }
        throwUnlessRefreshed(await this.refresh());
        ensureCurrent();
        const refreshed = this.credential;
        if (refreshed === undefined) {
            throw new SessionError("signed_out");
        }
        return refreshed;
    }

    /** Single-flight: concurrent callers share one refresh request. */
    refresh(): Promise<RefreshOutcome> {
        if (this.refreshing !== undefined) {
            return this.refreshing;
        }
        const credential = this.credential;
        if (credential === undefined) {
            return Promise.resolve<RefreshOutcome>({ status: "signed_out" });
        }
        const run = this.refreshNow(credential, this.accountEpoch).then((outcome) => {
            if (this.refreshing === run) {
                this.refreshing = undefined;
            }
            return outcome;
        });
        this.refreshing = run;
        return run;
    }

    /** Ends the session here first, so it holds even offline; then asks the server to revoke it. */
    async logout(): Promise<LogoutResult> {
        const credential = this.credential;
        const clearing = this.endAccount("signed_out");
        if (credential === undefined) {
            return { storage: await clearing, server: "not_signed_in" };
        }
        const revoking = revokeIssuedTokens(this.http, credential);
        return { storage: await clearing, server: await revoking };
    }

    /** Discard a replaced deployment's authority without sending it a revocation. */
    async deploymentChanged(): Promise<void> {
        await this.endAccount("session_expired");
    }

    /** Releases an obsolete owner without clearing the replacement login's vault. */
    async retire(): Promise<void> {
        this.resetAccount();
        this.bump("signed_out");
        // Drain earlier vault writes before the replacement owner saves its credentials.
        await this.vault.drain();
    }

    /** Used by Profiles; switching aborts the old profile's requests and notifies listeners. */
    setProfile(profile: ActiveProfile | undefined, reason: AuthorityChangeReason): void {
        this.profile = profile;
        this.bump(reason);
    }

    private refreshAfterRejection(rejected: StoredCredential): Promise<RefreshOutcome> {
        const current = this.credential;
        if (current !== undefined && current.accessToken !== rejected.accessToken) {
            // Another caller already refreshed while this request was out.
            return Promise.resolve<RefreshOutcome>({ status: "refreshed" });
        }
        return this.refresh();
    }

    private async refreshNow(credential: StoredCredential, epoch: number): Promise<RefreshOutcome> {
        try {
            const tokens = await this.http.send({
                ...operations.refreshSession(credential.refreshToken),
                signal: this.accountController.signal,
            });
            if (this.accountEpoch !== epoch) {
                // The server may have rotated before the account change aborted this request.
                await revokeIssuedTokens(this.http, tokens);
                return { status: "aborted" };
            }
            const next: StoredCredential = {
                ...credential,
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
                accessExpiresAt: this.clock.now() + tokens.expiresInSeconds * 1000,
            };
            this.credential = next;
            const saved = await this.vault.save(next);
            if (this.accountEpoch !== epoch) {
                return { status: "aborted" };
            }
            this.persistenceMode = this.vault.persistent && saved === "saved" ? "persistent" : "session_only";
            return { status: "refreshed" };
        } catch (error) {
            if (!(error instanceof ApiError)) {
                throw error;
            }
            if (this.accountEpoch !== epoch || error.aborted) {
                return { status: "aborted" };
            }
            const status = error.status;
            // 401: refused (session_expired, invalid_token). 400/422: this refresh token can never work.
            if (status === 401 || status === 400 || status === 422) {
                await this.endAccount("session_expired");
                return { status: "session_ended" };
            }
            return { status: "unavailable", retryAfterSeconds: error.retryAfterSeconds, ...(error.failure.kind === "network" || error.failure.kind === "timeout" ? { transportFailure: error.failure.kind } : {}) };
        }
    }

    private beginAccount(credential: StoredCredential): void {
        this.resetAccount();
        this.credential = credential;
        this.bump("signed_in");
    }

    private endAccount(reason: "signed_out" | "session_expired"): Promise<VaultClear> {
        const hadAccount = this.signedIn;
        this.resetAccount();
        this.bump(reason);
        return reason === "signed_out" && hadAccount ? this.vault.signOut() : this.vault.clear();
    }

    private resetAccount(): void {
        this.credential = undefined;
        this.profile = undefined;
        this.refreshing = undefined;
        this.accountEpoch++;
        this.accountController.abort();
        this.accountController = new AbortController();
    }

    private bump(reason: AuthorityChangeReason): void {
        this.generation++;
        this.authorityController.abort();
        this.authorityController = new AbortController();
        const change: AuthorityChange = { reason, generation: this.generation };
        for (const listener of this.listeners.slice()) {
            try {
                listener(change);
            } catch (error) {
                // A failing listener must not stop the authority change; surface it as uncaught.
                this.clock.schedule(() => {
                    throw error;
                }, 0);
            }
        }
    }
}

function throwUnlessRefreshed(outcome: RefreshOutcome): void {
    switch (outcome.status) {
        case "refreshed":
            return;
        case "unavailable":
            if (outcome.transportFailure !== undefined) throw new SessionRefreshError({ kind: outcome.transportFailure });
            throw new SessionError("unavailable", outcome.retryAfterSeconds);
        case "session_ended":
            throw new SessionError("session_ended");
        case "aborted":
            throw abortedError();
        case "signed_out":
            throw new SessionError("signed_out");
    }
}

/**
 * Best-effort server revocation of tokens this client will not keep (logout, an account another
 * sign-in replaced, or an approval that arrived for an abandoned sign-in). The tokens are never
 * stored or reused.
 */
export async function revokeIssuedTokens(
    http: NativeHttp,
    tokens: { readonly accessToken: string; readonly refreshToken: string },
): Promise<"revoked" | "already_ended" | "unreachable"> {
    try {
        await http.send({ ...operations.logout(), bearer: tokens.accessToken, timeoutMs: LOGOUT_TIMEOUT_MS });
        return "revoked";
    } catch (error) {
        if (!(error instanceof ApiError)) {
            throw error;
        }
        if (error.status !== 401) {
            return "unreachable";
        }
    }
    // The access token expired; exchange the refresh token once to revoke the session itself.
    try {
        const fresh = await http.send({ ...operations.refreshSession(tokens.refreshToken), timeoutMs: LOGOUT_TIMEOUT_MS });
        await http.send({ ...operations.logout(), bearer: fresh.accessToken, timeoutMs: LOGOUT_TIMEOUT_MS });
        return "revoked";
    } catch (error) {
        if (!(error instanceof ApiError)) {
            throw error;
        }
        return error.status === 401 ? "already_ended" : "unreachable";
    }
}

export function linkSignals(authority: AbortSignal, caller: AbortSignal | undefined): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (authority.aborted || caller?.aborted) {
        controller.abort();
    }
    authority.addEventListener("abort", abort, { once: true });
    caller?.addEventListener("abort", abort, { once: true });
    return {
        signal: controller.signal,
        dispose: () => {
            authority.removeEventListener("abort", abort);
            caller?.removeEventListener("abort", abort);
        },
    };
}
