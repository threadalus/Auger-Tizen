import assert from "node:assert/strict";

export const ACCOUNT_LIST_KEY = "silo.native.accounts.v1";
export const DEVICE_ID_KEY = "silo.native.deviceId";

type StorageEntries = ReadonlyArray<readonly [key: string, value: string]>;
type JsonObject = Record<string, unknown>;

const accountStrings = ["id", "baseUrl", "serverId", "accountId", "username"];
const credentialRequiredStrings = ["baseUrl", "serverId", "accountId", "accessToken", "refreshToken"];
const fieldNames = new Set([
    ...accountStrings, ...credentialRequiredStrings, "accounts", "selected", "lastUsedAt", "profileCount", "maxProfiles", "needsSignIn",
    "v", "generation", "role", "signInEpoch", "accessExpiresAt",
]);
const credentialAlias = /^silo\.native\.v1\.[a-f0-9]{8}\.[ab]$/;

function isObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}

function savedAccounts(value: unknown): JsonObject[] | undefined {
    if (!isObject(value) || !Array.isArray(value.accounts) || !value.accounts.every(isSavedAccount) ||
        (value.selected !== undefined && typeof value.selected !== "string")) return undefined;
    return value.accounts;
}

function isSavedAccount(row: unknown): row is JsonObject {
    return isObject(row) && accountStrings.every(key => typeof row[key] === "string") &&
        typeof row.profileCount === "number" && typeof row.needsSignIn === "boolean" &&
        (row.lastUsedAt === undefined || typeof row.lastUsedAt === "number") &&
        (row.maxProfiles === undefined || Number.isInteger(row.maxProfiles));
}

function isEpochMilliseconds(value: unknown): boolean {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1e12 && value < 1e13;
}

function isGeneratedHex(value: unknown): value is string {
    return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

export function savedLastUsedAt(raw: string | undefined): number | undefined {
    const value = raw === undefined ? undefined : savedAccounts(readJson(raw))?.[0]?.lastUsedAt;
    return typeof value === "number" ? value : undefined;
}

type Exemptions = Map<JsonObject, readonly string[]>;

function accountExemptions(value: unknown): Exemptions {
    const exemptions: Exemptions = new Map();
    if (!isObject(value)) return exemptions;
    const accounts = savedAccounts(value);
    if (accounts === undefined) return exemptions;
    const selectedRows = isGeneratedHex(value.selected) ? accounts.filter(row => row.id === value.selected) : [];
    const selected = selectedRows.length === 1 ? selectedRows[0] : undefined;
    if (selected) exemptions.set(value, ["selected"]);
    for (const row of accounts) {
        const fields = [];
        if (isEpochMilliseconds(row.lastUsedAt)) fields.push("lastUsedAt");
        if (row === selected) fields.push("id");
        if (fields.length) exemptions.set(row, fields);
    }
    return exemptions;
}

function isCredentialRecord(value: unknown): value is JsonObject {
    return isObject(value) && value.v === 1 && Number.isInteger(value.generation) && Number.isInteger(value.accessExpiresAt) &&
        credentialRequiredStrings.every(key => typeof value[key] === "string" && value[key] !== "") &&
        typeof value.username === "string" && (value.role === undefined || typeof value.role === "string") &&
        (value.signInEpoch === undefined || (typeof value.signInEpoch === "string" && value.signInEpoch !== ""));
}

function credentialExemptions(value: unknown): Exemptions {
    const exemptions: Exemptions = new Map();
    if (!isCredentialRecord(value)) return exemptions;
    const fields = [];
    if (isEpochMilliseconds(value.accessExpiresAt)) fields.push("accessExpiresAt");
    if (isGeneratedHex(value.signInEpoch)) fields.push("signInEpoch");
    if (fields.length) exemptions.set(value, fields);
    return exemptions;
}

function findMatch(value: unknown, needle: string, location: string, exemptions?: Exemptions): string | undefined {
    if (typeof value === "string" || typeof value === "number") {
        return String(value).includes(needle) ? location : undefined;
    }
    if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) {
            const match = findMatch(item, needle, `${location}[${index}]`, exemptions);
            if (match) return match;
        }
    } else if (isObject(value)) {
        for (const [index, [key, item]] of Object.entries(value).entries()) {
            const field = `${location}${fieldNames.has(key) ? `.${key}` : `[field ${index + 1}]`}`;
            if (key.includes(needle)) return `${field} (property name)`;
            if (exemptions?.get(value)?.includes(key)) continue;
            const match = findMatch(item, needle, field, exemptions);
            if (match) return match;
        }
    }
    return undefined;
}

function compactJson(raw: string): string {
    return raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => {
        if (!token.startsWith('"')) return "";
        return token.includes("\\") ? JSON.stringify(readJson(token)) : token;
    });
}

export function assertNoKeptProfilePin(pin: string, snapshot: {
    dom: string;
    publicEntries: StorageEntries;
    protectedEntries: StorageEntries;
}): void {
    assert.ok(!snapshot.dom.includes(pin), "Profile PIN found in page content");
    for (const [entries, storage] of [[snapshot.publicEntries, "public storage"], [snapshot.protectedEntries, "protected storage"]] as const) {
        for (const [key, raw] of entries) {
            const isAccountList = storage === "public storage" && key === ACCOUNT_LIST_KEY;
            const isDeviceId = storage === "public storage" && key === DEVICE_ID_KEY;
            const isCredential = storage === "protected storage" && credentialAlias.test(key);
            const location = isAccountList ? `${storage} account list` : isDeviceId ? `${storage} device ID` :
                isCredential ? `${storage} credential` : storage;
            const record = readJson(raw);
            const serialized = record === undefined ? raw : compactJson(raw);
            if (!isDeviceId) {
                const exemptions = isAccountList ? accountExemptions(record) : isCredential ? credentialExemptions(record) : undefined;
                const match = findMatch(record, pin, location, exemptions);
                assert.ok(!match, `Profile PIN found in ${match}`);
                const serializedHasPin = serialized.includes(pin);
                if (raw.includes(pin) || serializedHasPin) {
                    assert.ok(exemptions?.size && serializedHasPin && serialized === JSON.stringify(record), `Profile PIN found in ${location}`);
                }
            }
            const proof = findMatch(record, "pvt-", location);
            assert.ok(!proof, `Profile proof found in ${proof}`);
            assert.ok(!raw.includes("pvt-") && !serialized.includes("pvt-"), `Profile proof found in ${location}`);
        }
    }
}
