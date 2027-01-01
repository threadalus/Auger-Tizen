// Decoders for the Silo /api/v2 members this client consumes.
// Contract source: the server commit in ./SOURCE (openapi.json and fixtures/).
// Members the client does not read are ignored, so server additions stay compatible.
// Response enums are additive: unknown values decode to "unknown" rather than failing.

export class WireError extends Error {
    readonly path: string;

    constructor(path: string, expected: string) {
        // Never echo the offending value: it can be a credential.
        super(`Unexpected response from the server at ${path}: expected ${expected}`);
        this.name = "WireError";
        this.path = path;
    }
}

type WireObject = { readonly [key: string]: unknown };

function isObject(value: unknown): value is WireObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown, path: string): WireObject {
    if (!isObject(value)) {
        throw new WireError(path, "an object");
    }
    return value;
}

export function string(obj: WireObject, key: string, path: string): string {
    const value = obj[key];
    if (typeof value !== "string") {
        throw new WireError(`${path}.${key}`, "a string");
    }
    return value;
}

export function nonEmptyString(obj: WireObject, key: string, path: string): string {
    const value = string(obj, key, path);
    if (value === "") {
        throw new WireError(`${path}.${key}`, "a non-empty string");
    }
    return value;
}

export function optionalString(obj: WireObject, key: string, path: string): string | undefined {
    return obj[key] === undefined ? undefined : string(obj, key, path);
}

export function boolean(obj: WireObject, key: string, path: string): boolean {
    const value = obj[key];
    if (typeof value !== "boolean") {
        throw new WireError(`${path}.${key}`, "a boolean");
    }
    return value;
}

export function integer(obj: WireObject, key: string, path: string): number {
    const value = obj[key];
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new WireError(`${path}.${key}`, "an integer");
    }
    return value;
}

export function instant(obj: WireObject, key: string, path: string): number {
    const ms = Date.parse(string(obj, key, path));
    if (Number.isNaN(ms)) {
        throw new WireError(`${path}.${key}`, "an RFC 3339 instant");
    }
    return ms;
}

export function optionalInstant(obj: WireObject, key: string, path: string): number | undefined {
    return obj[key] === undefined || obj[key] === null ? undefined : instant(obj, key, path);
}

function additiveEnum<T extends string>(raw: string, known: readonly T[]): T | "unknown" {
    for (const value of known) {
        if (value === raw) {
            return value;
        }
    }
    return "unknown";
}

// --- Problem Details (RFC 9457) ---

export interface ProblemFieldError {
    readonly location: string;
    readonly code: string;
}

export interface Problem {
    /** Final segment of `type`, e.g. "session_expired". */
    readonly id: string;
    readonly status: number;
    readonly title: string;
    /** The server documents this as safe to show. */
    readonly detail?: string;
    readonly reason?: string;
    readonly instance: string;
    readonly errors: readonly ProblemFieldError[];
}

export function decodeProblem(value: unknown): Problem {
    const obj = object(value, "problem");
    const type = string(obj, "type", "problem");
    const segments = type.split("/");
    const id = segments[segments.length - 1];
    if (id === undefined || id === "") {
        throw new WireError("problem.type", "a problem type URI");
    }
    const errors: ProblemFieldError[] = [];
    const rawErrors = obj.errors;
    if (Array.isArray(rawErrors)) {
        rawErrors.forEach((entry: unknown, index: number) => {
            const item = object(entry, `problem.errors[${index}]`);
            errors.push({
                location: string(item, "location", `problem.errors[${index}]`),
                code: string(item, "code", `problem.errors[${index}]`),
            });
        });
    }
    return {
        id,
        status: integer(obj, "status", "problem"),
        title: string(obj, "title", "problem"),
        ...(typeof obj.detail === "string" ? { detail: obj.detail } : {}),
        ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
        instance: optionalString(obj, "instance", "problem") ?? "",
        errors,
    };
}

// --- Discovery: getSystemInfo, getServerIdentity ---

export interface SystemInfo {
    readonly apiMajor: number;
    readonly serverVersion: string;
}

export function decodeSystemInfo(value: unknown): SystemInfo {
    const obj = object(value, "system_info");
    // links is required; the client calls fixed operation paths, so only its shape is checked.
    object(obj.links, "system_info.links");
    return {
        apiMajor: integer(obj, "api_major", "system_info"),
        serverVersion: string(obj, "server_version", "system_info"),
    };
}

/**
 * `GET /Branding/Configuration`, a Jellyfin document rather than a Silo one: whether Silo's Jellyfin address wrote it.
 * Apple's `APIv2Probe.jellyfinCompatDisclaimer` is the same fixed text.
 */
export function decodeSiloJellyfinBranding(value: unknown): boolean {
    const disclaimer = object(value, "branding_configuration").LoginDisclaimer;
    return typeof disclaimer === "string" && disclaimer.includes("Silo provides Jellyfin-compatible app support");
}

export function decodeServerIdentity(value: unknown): string {
    return nonEmptyString(object(value, "server_identity"), "server_id", "server_identity");
}

/**
 * `GET /system/setup` (`SetupStatus`). Both members are required.
 * Apple TV shows the recovery screen from `needs_setup` alone.
 */
export interface SetupStatus {
    readonly needsSetup: boolean;
}

export function decodeSetupStatus(value: unknown): SetupStatus {
    const path = "setup_status";
    const obj = object(value, path);
    boolean(obj, "wizard_completed", path);
    return { needsSetup: boolean(obj, "needs_setup", path) };
}

// --- Device sign-in ---

const CAPABILITY_STATES = ["available", "disabled", "not_configured", "unsupported"] as const;

export interface DeviceLoginCapability {
    readonly state: (typeof CAPABILITY_STATES)[number] | "unknown";
    readonly cancel: boolean;
    readonly openedSignal: boolean;
}

export function decodeDeviceLoginCapability(value: unknown): DeviceLoginCapability {
    const obj = object(value, "device_login_capability");
    return {
        state: additiveEnum(string(obj, "state", "device_login_capability"), CAPABILITY_STATES),
        cancel: boolean(obj, "cancel", "device_login_capability"),
        openedSignal: boolean(obj, "opened_signal", "device_login_capability"),
    };
}

export interface DeviceLoginStart {
    readonly deviceCode: string;
    /** Wire form `4821-7730`. */
    readonly userCode: string;
    readonly verificationUri: string;
    readonly verificationUriComplete: string;
    /** Server clock, epoch ms. */
    readonly expiresAt: number;
    readonly expiresInSeconds: number;
    readonly intervalSeconds: number;
    readonly temporary: boolean;
}

export function decodeDeviceLoginStart(value: unknown): DeviceLoginStart {
    const path = "device_login_start";
    const obj = object(value, path);
    return {
        deviceCode: nonEmptyString(obj, "device_code", path),
        userCode: nonEmptyString(obj, "user_code", path),
        verificationUri: nonEmptyString(obj, "verification_uri", path),
        verificationUriComplete: nonEmptyString(obj, "verification_uri_complete", path),
        expiresAt: instant(obj, "expires_at", path),
        expiresInSeconds: integer(obj, "expires_in", path),
        intervalSeconds: integer(obj, "interval", path),
        temporary: boolean(obj, "temporary", path),
    };
}

export interface AccountSummary {
    readonly role?: string;
    readonly id: string;
    readonly username: string;
    readonly passwordChangeRequired: boolean;
}

function decodeAccount(value: unknown, path: string): AccountSummary {
    const obj = object(value, path);
    return {
        ...(obj.role === undefined ? {} : { role: string(obj, "role", path) }),
        id: nonEmptyString(obj, "id", path),
        username: string(obj, "username", path),
        passwordChangeRequired: boolean(obj, "password_change_required", path),
    };
}

export interface IssuedTokens {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly expiresInSeconds: number;
}

function decodeTokens(obj: WireObject, path: string): IssuedTokens {
    return {
        accessToken: nonEmptyString(obj, "access_token", path),
        refreshToken: nonEmptyString(obj, "refresh_token", path),
        expiresInSeconds: integer(obj, "expires_in", path),
    };
}

/** TokenPair: what login and an approved device sign-in hand over. */
export interface TokenPair {
    readonly tokens: IssuedTokens;
    readonly account: AccountSummary;
}

export function decodeTokenPair(value: unknown, path = "token_pair"): TokenPair {
    const obj = object(value, path);
    return { tokens: decodeTokens(obj, path), account: decodeAccount(obj.user, `${path}.user`) };
}

/** listAuthProviders: whether a password is accepted, and the browser (OAuth) providers' names. */
export interface AuthProviders {
    readonly passwordLogin: boolean;
    readonly oauthProviders: readonly string[];
}

export function decodeAuthProviders(value: unknown): AuthProviders {
    const path = "auth_providers";
    const obj = object(value, path);
    const items = obj.items;
    if (!Array.isArray(items)) {
        throw new WireError(`${path}.items`, "an array");
    }
    const oauthProviders: string[] = [];
    items.forEach((entry: unknown, index) => {
        const item = object(entry, `${path}.items[${index}]`);
        if (string(item, "mode", `${path}.items[${index}]`) === "oauth") {
            oauthProviders.push(string(item, "display_name", `${path}.items[${index}]`));
        }
    });
    return { passwordLogin: boolean(obj, "password_login", path), oauthProviders };
}

const POLL_STATUSES = ["pending", "approved", "denied", "consumed", "canceled", "expired"] as const;

export type DeviceLoginPoll =
    | {
          readonly status: "pending";
          readonly pollAfterSeconds: number;
          readonly opened: boolean;
          /** Server clock, epoch ms; absent on servers before the opened signal. */
          readonly expiresAt: number | undefined;
      }
    | {
          readonly status: "approved";
          readonly tokens: IssuedTokens;
          readonly account: AccountSummary;
          readonly temporary: boolean;
      }
    | { readonly status: "denied" | "consumed" | "canceled" | "expired" | "unknown" };

export function decodeDeviceLoginPoll(value: unknown): DeviceLoginPoll {
    const path = "device_login_poll";
    const obj = object(value, path);
    const status = additiveEnum(string(obj, "status", path), POLL_STATUSES);
    if (status === "pending") {
        return {
            status,
            pollAfterSeconds: integer(obj, "poll_after", path),
            opened: boolean(obj, "opened", path),
            expiresAt: optionalInstant(obj, "expires_at", path),
        };
    }
    if (status === "approved") {
        return { status, ...decodeTokenPair(obj.tokens, `${path}.tokens`), temporary: boolean(obj, "temporary", path) };
    }
    return { status };
}

const CANCEL_STATUSES = ["canceled", "denied", "consumed", "expired"] as const;

export function decodeDeviceLoginCancel(value: unknown): (typeof CANCEL_STATUSES)[number] | "unknown" {
    return additiveEnum(string(object(value, "device_login_cancel"), "status", "device_login_cancel"), CANCEL_STATUSES);
}

// --- refreshSession ---

export function decodeRefreshedTokens(value: unknown): IssuedTokens {
    return decodeTokens(object(value, "refreshed_tokens"), "refreshed_tokens");
}

// --- Profiles ---

export interface ProfileSummary {
    readonly id: string;
    readonly name: string;
    readonly hasPin: boolean;
    readonly isPrimary: boolean;
    readonly isChild: boolean;
    /** uri-reference, relative to the server base when not absolute. */
    readonly avatarUrl: string | undefined;
    readonly avatar?: string;
}

export interface ProfileCreateBody {
    readonly name: string;
    readonly avatar?: string;
    readonly pin?: string;
    readonly is_child?: boolean;
    readonly max_content_rating?: string;
    readonly requests_allowed?: boolean;
    readonly library_restrictions_enabled?: boolean;
    readonly allowed_library_ids?: readonly string[];
}

export interface ProfilePatch {
    name?: string;
    avatar?: string | null;
    pin?: string | null;
    is_child?: boolean;
    max_content_rating?: string | null;
    max_advisory_age?: number | null;
    require_advisory_age?: boolean;
    max_playback_quality?: string | null;
    requests_allowed?: boolean;
    library_restrictions_enabled?: boolean;
    allowed_library_ids?: string[];
}

export interface ProfileCollection {
    readonly items: ProfileSummary[];
    readonly farmAvatarsSupported: boolean;
    readonly requestsAllowedSupported: boolean;
    readonly maxProfiles: number | undefined;
}

export function decodeProfileCollection(value: unknown): ProfileCollection {
    const obj = object(value, "profiles");
    const items = obj.items;
    if (!Array.isArray(items)) {
        throw new WireError("profiles.items", "an array");
    }
    return {
        items: items.map((entry: unknown, index: number) => decodeProfileSummary(entry, `profiles.items[${index}]`)),
        farmAvatarsSupported: obj.farm_avatars_supported === true,
        requestsAllowedSupported: obj.requests_allowed_supported === true,
        maxProfiles: obj.max_profiles === undefined ? undefined : integer(obj, "max_profiles", "profiles"),
    };
}

export function decodeProfileSummary(value: unknown, path = "profile"): ProfileSummary {
    const item = object(value, path);
    const avatar = optionalString(item, "avatar", path);
    return {
        id: nonEmptyString(item, "id", path),
        name: string(item, "name", path),
        hasPin: boolean(item, "has_pin", path),
        isPrimary: boolean(item, "is_primary", path),
        isChild: boolean(item, "is_child", path),
        avatarUrl: optionalString(item, "avatar_url", path),
        ...(avatar === undefined ? {} : { avatar }),
    };
}

export function decodeProfileEdit(value: unknown, targetId: string, primaryId: string, verified: boolean) {
    const household = object(value, "profiles");
    const { items, farmAvatarsSupported, requestsAllowedSupported } = decodeProfileCollection(household);
    const primary = items.find(profile => profile.isPrimary);
    if (primary?.id !== primaryId || (primary.hasPin && !verified)) throw new WireError("profiles", "the verified primary");
    const index = items.findIndex(profile => profile.id === targetId);
    const profile = items[index];
    if (!profile || !Array.isArray(household.items)) throw new WireError("profiles", "the chosen profile");
    const row = object(household.items[index], "profile");
    const allowed = row.allowed_library_ids ?? [];
    if (!Array.isArray(allowed) || !allowed.every((id: unknown) => typeof id === "string" && id !== "")) {
        throw new WireError("profile.allowed_library_ids", "library identifiers");
    }
    const ageSupported = household.max_advisory_age_supported === true;
    return {
        profile,
        farmAvatarsSupported,
        rating: optionalString(row, "max_content_rating", "profile") ?? "",
        quality: optionalString(row, "max_playback_quality", "profile") ?? "",
        restricted: row.library_restrictions_enabled === true,
        allowed: new Set<string>(allowed),
        age: !ageSupported ? undefined : row.max_advisory_age == null ? null : integer(row, "max_advisory_age", "profile"),
        requireAge: ageSupported && household.require_advisory_age_supported === true ? boolean(row, "require_advisory_age", "profile") : undefined,
        requests: requestsAllowedSupported ? boolean(row, "requests_allowed", "profile") : undefined,
    };
}

export type ProfileEdit = ReturnType<typeof decodeProfileEdit>;

export function decodeTitleAllowanceCapability(value: unknown): boolean {
    const path = "title_allowances";
    const capability = object(value, path);
    return string(capability, "state", path) === "available" && boolean(capability, "allowed", path);
}

export type ProfileVerification =
    | { readonly valid: true; readonly profileToken: string; readonly expiresAt: number | undefined }
    | { readonly valid: false };

export function decodeProfileVerification(value: unknown): ProfileVerification {
    const path = "profile_verification";
    const obj = object(value, path);
    if (!boolean(obj, "valid", path)) {
        return { valid: false };
    }
    return {
        valid: true,
        profileToken: nonEmptyString(obj, "profile_token", path),
        expiresAt: optionalInstant(obj, "expires_at", path),
    };
}
