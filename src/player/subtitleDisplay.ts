import { ApiError } from "../api/errors.ts";
import type { JsonValue, RequestSpec } from "../api/http.ts";
import { subtitleDisplayOperations as operations } from "../api/subtitleDisplayOperations.ts";
import { settingsOperations } from "../api/settingsOperations.ts";
import { BRIGHTNESS_KEY } from "../contracts/v2/settingsRows.ts";
import { subtitleOperations } from "../api/subtitleOperations.ts";
import { decodeSettingsCapabilities } from "../contracts/v2/settings.ts";
import { DEFAULT_APPEARANCE, completeSubtitleBrightness, decodeSubtitleBrightness, sameSubtitleBrightness, type SubtitleAppearance, type SubtitleBrightness, type SubtitleRange } from "../contracts/v2/subtitles.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import type { NativeSession } from "../session/session.ts";
import { allowedScopes, appearanceValue, APPEARANCE_KEY, clampDelay, editAppearance, type AppearanceMember, subtitleControlSupport, type SubtitleControlSupport, SYNC_KEY, syncWriteScope } from "./subtitleAppearance.ts";

type WriteTarget = "appearance" | "delay" | "both" | "brightness";

interface BrightnessPreference {
    readonly levels: SubtitleBrightness;
    readonly deviceOverride: boolean;
    readonly deviceScope: boolean;
}

export interface SubtitleDisplayView {
    readonly brightness?: BrightnessPreference & { readonly range: SubtitleRange };
    readonly delay: boolean;
    readonly styling: boolean;
    readonly deviceScope: boolean;
    readonly textOpacity: boolean;
    readonly delayMs: number;
    readonly appearance: SubtitleAppearance;
    readonly deviceOverride: boolean;
    readonly retryDevice?: boolean;
    readonly busy: boolean;
    readonly message: string;
}

export type SubtitleDisplayLoadResult =
    | { readonly kind: "loaded"; readonly readAppearance: boolean; readonly readSync: boolean }
    | { readonly kind: "legacy" }
    | { readonly kind: "failed" }
    | { readonly kind: "aborted" };

const FAILED = "Couldn't save that change. Try again.";
const LOAD_FAILED = "Could not load subtitle preferences. Reopen playback to retry.";
const MARKER_PREFIX = "silo.native.player.leftoverDeviceSubtitleOffsetCleared.";
const OWED_DELETE_PREFIX = "silo.native.player.pendingDeviceSettingWrites.";
const MIGRATION_PREFIX = "silo.native.player.serverDeviceSettingsMigration.";

/**
 * Settings scope for this server, account, profile and device. Apple's marker key is
 * `player.leftoverDeviceSubtitleOffsetCleared.<scope>` in UserDefaults
 * (`PlayerSettings.leftoverSubtitleOffsetClearKey`, silo-apple 2ef3a171). This client
 * keeps that name in the public per-install store, which never holds tokens.
 */
export function subtitleSettingsScope(session: NativeSession, profileId: string): string | undefined {
    const accountId = session.account?.id;
    if (accountId === undefined || session.activeProfile?.id !== profileId) return undefined;
    return JSON.stringify([session.http.base.baseUrl, session.server.serverId, accountId, profileId, session.http.deviceId]);
}

export class SubtitleDisplay {
    private readonly session: NativeSession;
    private readonly profileId: string;
    private readonly onChange: (appearance: SubtitleAppearance, sync: number) => void;
    private readonly changed: () => void;
    private readonly storage: PublicStorage | undefined;
    private readonly abort = new AbortController();
    private support: SubtitleControlSupport = { delay: false, styling: false, deviceScope: false, syncDevice: false, syncAtProfile: false, textOpacity: false };
    private syncScopes: readonly string[] = [];
    private manifest = 0;
    private revisionScope: string | undefined;
    private appearance: SubtitleAppearance = DEFAULT_APPEARANCE;
    private brightness: BrightnessPreference | undefined;
    private delayMs = 0;
    private appearanceDeviceOverride = false;
    private syncDeviceOverride: boolean | undefined;
    private retryDevice: boolean | undefined;
    /** The last read of the rows failed, so the override flags may name rows that are gone. */
    private rowsUnread = false;
    private pendingWrite: WriteTarget | undefined;
    private message = "";
    private loaded = false;
    private styleEdited = false;
    private delayEdited = false;
    private decided = false;
    private unsettledSync = 0;
    private clearing: Promise<void> | undefined;

    constructor(session: NativeSession, profileId: string, onChange: (appearance: SubtitleAppearance, sync: number) => void, changed: () => void, storage?: PublicStorage) {
        this.session = session;
        this.profileId = profileId;
        this.onChange = onChange;
        this.changed = changed;
        this.storage = storage;
    }

    get view(): SubtitleDisplayView | undefined {
        if (!this.loaded) return undefined;
        return {
            delay: this.support.delay, styling: this.support.styling, deviceScope: this.support.deviceScope || this.brightness?.deviceScope === true, textOpacity: this.support.textOpacity,
            ...(this.retryDevice === undefined ? {} : { retryDevice: this.retryDevice }),
            delayMs: this.delayMs, appearance: this.appearance, deviceOverride: this.deviceOverride, busy: this.pendingWrite !== undefined, message: this.message,
        };
    }

    get brightnessPreference(): BrightnessPreference | undefined { return this.brightness; }

    private async readBrightness(deviceScope: boolean): Promise<BrightnessPreference> {
        const effective = (await this.call(settingsOperations.effectiveSettings([BRIGHTNESS_KEY]))).get(BRIGHTNESS_KEY);
        if (!effective || !["default", "profile", "profile_device"].includes(effective.source)) throw new Error("Unknown subtitle brightness scope");
        return { levels: decodeSubtitleBrightness(effective.value), deviceScope, deviceOverride: effective.source === "profile_device" };
    }

    private get deviceOverride(): boolean {
        return this.appearanceDeviceOverride || this.brightness?.deviceOverride === true;
    }

    private get syncDeviceScope(): boolean { return this.support.syncAtProfile && this.support.syncDevice; }

    get editedAppearance(): boolean { return this.styleEdited; }

    get editedDelay(): boolean { return this.delayEdited; }

    destroy(): void { this.abort.abort(); }

    async load(): Promise<SubtitleDisplayLoadResult> {
        let effectiveSupported = false;
        try {
            const capability = await this.call(operations.capabilities());
            const contract = await this.call(operations.contract());
            const support = subtitleControlSupport(contract, capability);
            effectiveSupported = support.styling || support.delay || support.deviceScope || support.brightness !== undefined;
            const device = support.deviceScope ? await this.call(operations.deviceAppearance(this.profileId, this.session.http.deviceId)) : false;
            if (this.abort.signal.aborted) return { kind: "aborted" };
            this.manifest = decodeSettingsCapabilities(capability).manifestRevision;
            this.revisionScope = subtitleSettingsScope(this.session, this.profileId);
            this.appearanceDeviceOverride = device;
            this.syncDeviceOverride = undefined;
            this.retryDevice = undefined;
            this.rowsUnread = false;
            // A delete left owed is flushed before the effective read, as Apple's refresh
            // drains the journal before it paints. The decision itself stays once.
            // Support stays hidden until those reads succeed, so a missing preference
            // does not offer edits.
            await this.flushOwedDelete(support);
            const [appearance, readDelay, brightness] = await Promise.all([
                support.styling ? this.call(subtitleOperations.subtitleAppearance(this.profileId)) : this.appearance,
                support.delay ? this.call(subtitleOperations.subtitleSync()) : this.delayMs,
                support.brightness ? this.readBrightness(support.brightness.deviceScope).catch(() => undefined) : undefined,
            ]);
            if (this.abort.signal.aborted) return { kind: "aborted" };
            this.support = support;
            this.syncScopes = allowedScopes(contract, SYNC_KEY);
            this.brightness = brightness;
            if (support.brightness && brightness === undefined) this.message = LOAD_FAILED;
            this.appearance = appearance;
            this.delayMs = readDelay;
            await this.finishLeftoverClear();
            if (this.abort.signal.aborted) return { kind: "aborted" };
            this.loaded = true;
            this.onChange(appearance, this.delayMs);
            this.changed();
            return { kind: "loaded", readAppearance: support.styling, readSync: support.delay };
        } catch (error) {
            if (this.abort.signal.aborted) return { kind: "aborted" };
            this.loaded = true;
            const legacy = error instanceof ApiError && error.status === 404 && !effectiveSupported;
            if (!legacy) this.message = LOAD_FAILED;
            this.changed();
            return legacy ? { kind: "legacy" } : { kind: "failed" };
        }
    }

    adopt(appearance: SubtitleAppearance, sync: number): void {
        if (this.abort.signal.aborted) return;
        const writingStyle = this.pendingWrite === "appearance" || this.pendingWrite === "both";
        const writingDelay = this.pendingWrite === "delay" || this.pendingWrite === "both";
        let updated = false;
        if (!this.styleEdited && !writingStyle) { this.appearance = appearance; updated = true; }
        if (!this.delayEdited && !writingDelay) { this.delayMs = sync; updated = true; }
        if (updated && this.loaded) this.changed();
    }

    async setDelay(milliseconds: number): Promise<void> {
        if (!this.support.delay) return;
        const next = clampDelay(milliseconds);
        await this.commit(async () => {
            if (this.deviceOverride) await this.seedDeviceValues("delay");
            const scope = syncWriteScope(this.deviceOverride && this.support.syncDevice, this.syncScopes, this.manifest);
            await this.call(operations.put(SYNC_KEY, next, scope));
            if (scope === "profile_device") this.confirmDeviceTiming();
        }, () => { this.delayMs = next; }, "delay");
    }

    async setSize(size: SubtitleAppearance["fontSize"]): Promise<void> {
        await this.writeAppearance(editAppearance(this.appearance, "fontSize", size));
    }

    async setPosition(position: SubtitleAppearance["position"]): Promise<void> {
        await this.writeAppearance(editAppearance(this.appearance, "position", position));
    }

    async setAppearance(member: AppearanceMember, value: string | number | boolean): Promise<void> {
        await this.writeAppearance(editAppearance(this.appearance, member, value));
    }

    async setBrightness(range: SubtitleRange, percent: number): Promise<void> {
        const current = this.brightness;
        if (!current || !Number.isInteger(percent) || percent < 10 || percent > 100) return;
        const deviceOverride = this.deviceOverride && current.deviceScope;
        const base = deviceOverride && !current.deviceOverride ? completeSubtitleBrightness(current.levels) : current.levels;
        const levels = { ...base, [range]: percent };
        await this.commit(async () => {
            if (this.deviceOverride) await this.seedDeviceValues("brightness");
            await this.saveBrightness(levels, deviceOverride);
            return { ...current, levels, deviceOverride };
        }, next => { this.brightness = next; }, "brightness");
    }

    private async saveBrightness(levels: SubtitleBrightness, device: boolean): Promise<void> {
        const saved = await this.call(settingsOperations.putSetting(BRIGHTNESS_KEY, levels, device ? "profile_device" : "profile"));
        if (!sameSubtitleBrightness(saved.value, levels)) throw new Error(FAILED);
    }

    async setDeviceOverride(enabled: boolean): Promise<void> {
        if (!(this.support.deviceScope || this.brightness?.deviceScope) || this.pendingWrite !== undefined) return;
        await this.commit(async () => {
            // Keep the requested direction even if a partial write changes the switch.
            this.retryDevice = enabled;
            try {
                if (enabled) await this.seedDeviceValues("both");
                else {
                    // The switch stays on until the Profile's values are read, so a failed read cannot send this TV's values to the Profile.
                    if (this.appearanceDeviceOverride) await this.deleteDeviceValue(APPEARANCE_KEY);
                    if (this.syncDeviceScope && this.syncDeviceOverride !== false) {
                        await this.deleteDeviceValue(SYNC_KEY);
                        this.syncDeviceOverride = undefined;
                    }
                    if (this.brightness?.deviceOverride) await this.deleteDeviceValue(BRIGHTNESS_KEY);
                }
            } catch (error) {
                if (!this.stopped(error)) await this.refreshDeviceValues();
                throw error;
            }
            if (!enabled) {
                await this.refreshDeviceValues();
                if (this.deviceOverride || this.syncDeviceOverride) throw new Error(FAILED);
            }
        }, () => { this.retryDevice = undefined; }, "both");
    }

    private async refreshDeviceValues(): Promise<void> {
        this.rowsUnread = true;
        const [appearance, delay, brightness, appearanceDevice, syncDevice] = await Promise.all([
            this.support.styling ? this.call(subtitleOperations.subtitleAppearance(this.profileId)) : this.appearance,
            this.support.delay ? this.call(subtitleOperations.subtitleSync()) : this.delayMs,
            this.support.brightness ? this.readBrightness(this.support.brightness.deviceScope) : undefined,
            this.support.deviceScope ? this.call(operations.deviceAppearance(this.profileId, this.session.http.deviceId)) : false,
            this.syncDeviceScope ? this.call(operations.deviceTiming(this.profileId, this.session.http.deviceId)) : false,
        ]);
        if (this.abort.signal.aborted) return;
        this.appearance = appearance;
        this.delayMs = delay;
        this.brightness = brightness;
        this.appearanceDeviceOverride = appearanceDevice;
        this.syncDeviceOverride = syncDevice;
        this.rowsUnread = false;
    }

    private async writeAppearance(next: SubtitleAppearance): Promise<void> {
        if (!this.support.styling) return;
        await this.commit(async () => {
            if (this.deviceOverride) await this.seedDeviceValues("appearance");
            const device = this.deviceOverride && this.support.deviceScope;
            await this.call(operations.put(APPEARANCE_KEY, appearanceJson(next, this.support.textOpacity), device ? "profile_device" : "profile"));
            this.appearanceDeviceOverride = device;
        }, () => { this.appearance = next; }, "appearance");
    }

    // A released TV can have just style or brightness. Fill missing rows only on an edit.
    private async seedDeviceValues(editing: WriteTarget): Promise<void> {
        if (editing !== "appearance" && this.support.deviceScope && (this.rowsUnread || !this.appearanceDeviceOverride)) {
            await this.call(operations.put(APPEARANCE_KEY, appearanceJson(this.appearance, this.support.textOpacity), "profile_device"));
            this.appearanceDeviceOverride = true;
        }
        if (editing !== "delay" && this.syncDeviceScope) {
            if (this.syncDeviceOverride === undefined && editing !== "both") {
                this.syncDeviceOverride = await this.call(operations.deviceTiming(this.profileId, this.session.http.deviceId));
            }
            const scope = this.currentScope();
            if (!this.syncDeviceOverride || (scope !== undefined && this.read(owedDeleteKey(scope)) === "true")) {
                await this.call(operations.put(SYNC_KEY, this.delayMs, "profile_device"));
                this.confirmDeviceTiming();
            }
        }
        if (editing !== "brightness" && this.support.brightness?.deviceScope) {
            const current = this.brightness ?? await this.readBrightness(true);
            const levels = completeSubtitleBrightness(current.levels);
            if (this.rowsUnread || !current.deviceOverride) await this.saveBrightness(levels, true);
            this.brightness = { ...current, levels, deviceOverride: true };
        }
    }

    private confirmDeviceTiming(): void {
        this.syncDeviceOverride = true;
        const scope = this.currentScope();
        if (scope !== undefined) this.erase(owedDeleteKey(scope));
    }

    private async deleteDeviceValue(key: string): Promise<void> {
        await this.call(operations.delete(key, "profile_device")).catch(error => {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
        });
    }

    private async commit<T>(send: () => Promise<T>, apply: (result: T) => void, target: WriteTarget): Promise<void> {
        if (this.pendingWrite !== undefined || this.abort.signal.aborted) return;
        const touchesSync = target === "delay" || target === "both";
        this.pendingWrite = target;
        if (target !== "both") this.retryDevice = undefined;
        this.message = "";
        this.changed();
        if (touchesSync) this.beginUnsettledSync();
        try {
            // Without the brightness row, this TV's own settings may be unknown. Read it before choosing where to save.
            if (this.support.brightness?.deviceScope && !this.brightness) this.brightness = await this.readBrightness(true);
            const result = await send();
            if (this.abort.signal.aborted) return;
            this.rowsUnread = false;
            if (target === "appearance" || target === "both") this.styleEdited = true;
            if (touchesSync) this.delayEdited = true;
            apply(result);
            this.onChange(this.appearance, this.delayMs);
        } catch (error) {
            if (this.abort.signal.aborted || (error instanceof ApiError && error.aborted)) return;
            if (target === "both") this.onChange(this.appearance, this.delayMs);
            this.message = FAILED;
        } finally {
            if (touchesSync) await this.endUnsettledSync();
            this.pendingWrite = undefined;
            if (!this.abort.signal.aborted) this.changed();
        }
    }

    private call<T>(spec: RequestSpec<T>): Promise<T> {
        return this.session.call({ ...spec, profileScoped: true, replayAfterRefresh: spec.method === "GET", signal: this.abort.signal });
    }

    /**
     * Clear a subtitle offset an older build left on this device, once per settings scope.
     * Apple `clearLeftoverDeviceSubtitleOffsetIfNeeded` (PlayerSettings.swift:1268-1298 at
     * 2ef3a171): the marker is stored before the delete, a timing write still owed waits,
     * and a failed delete stays in the journal until a later flush sends it. A server that
     * no longer accepts the offset per profile drops that owed delete without sending it.
     */
    private finishLeftoverClear(): Promise<void> {
        if (this.clearing !== undefined) return this.clearing;
        const run = this.decideLeftoverClear();
        this.clearing = run.finally(() => { this.clearing = undefined; });
        return this.clearing;
    }

    private async decideLeftoverClear(): Promise<void> {
        const scope = this.currentScope();
        if (scope === undefined) return;
        if (this.read(markerKey(scope)) === "true") {
            this.decided = true;
            return;
        }
        // Revision 19 is the first that stores the offset on the profile. An unknown
        // revision, or one read for a different scope, does not decide.
        if (!this.syncDeviceScope || (this.support.brightness?.deviceScope && !this.brightness)) return;
        // No pre-contract import runs here. Apple marks that migration complete before
        // this clear when nothing is owed, and waits while the marker is still false.
        if (this.read(migrationKey(scope)) === "false") return;
        if (this.syncUnsettled(scope)) return;
        if (this.syncDeviceOverride === undefined) {
            try {
                this.syncDeviceOverride = await this.call(operations.deviceTiming(this.profileId, this.session.http.deviceId));
            } catch { return; }
        }
        const still = this.currentScope();
        if (still === undefined || still !== scope || this.abort.signal.aborted) return;
        if (this.read(migrationKey(scope)) === "false" || this.syncUnsettled(scope)) return;
        if (this.storage !== undefined && !this.write(markerKey(scope), "true")) return;
        this.decided = true;
        // The marker is already stored. An override, or no device row, is not cleared
        // again on a later open.
        if (this.deviceOverride || !this.syncDeviceOverride) return;
        await this.sendDelete(scope, true);
    }

    /** Replay a delete the journal still owes. Apple flushes this before the next read. */
    private async flushOwedDelete(support: SubtitleControlSupport = this.support): Promise<void> {
        const scope = this.currentScope();
        if (scope === undefined || this.read(markerKey(scope)) !== "true" || this.read(owedDeleteKey(scope)) !== "true") return;
        if (this.syncUnsettled(scope)) return;
        if (!support.syncAtProfile || !support.syncDevice) {
            this.erase(owedDeleteKey(scope));
            return;
        }
        await this.sendDelete(scope, false);
    }

    private async sendDelete(scope: string, reread: boolean): Promise<void> {
        try {
            await this.call(operations.delete(SYNC_KEY, "profile_device"));
        } catch (error) {
            if (this.stopped(error)) return;
            if (this.storage !== undefined) this.write(owedDeleteKey(scope), "true");
            return;
        }
        this.syncDeviceOverride = false;
        this.erase(owedDeleteKey(scope));
        if (!reread) return;
        try {
            this.delayMs = await this.call(subtitleOperations.subtitleSync());
            this.onChange(this.appearance, this.delayMs);
        } catch (error) {
            if (this.stopped(error)) return;
        }
    }

    private currentScope(): string | undefined {
        const scope = subtitleSettingsScope(this.session, this.profileId);
        if (scope === undefined || this.revisionScope !== scope) return undefined;
        return scope;
    }

    private syncUnsettled(scope: string): boolean {
        return this.unsettledSync > 0 || this.read(unsettledSyncKey(scope)) === "true";
    }

    private beginUnsettledSync(): void {
        this.unsettledSync += 1;
        const scope = subtitleSettingsScope(this.session, this.profileId);
        if (scope !== undefined) this.write(unsettledSyncKey(scope), "true");
    }

    private async endUnsettledSync(): Promise<void> {
        this.unsettledSync = Math.max(0, this.unsettledSync - 1);
        if (this.unsettledSync > 0) return;
        const scope = subtitleSettingsScope(this.session, this.profileId);
        if (scope !== undefined) this.erase(unsettledSyncKey(scope));
        const pending = this.clearing;
        if (pending !== undefined) await pending;
        await this.flushOwedDelete();
        if (!this.decided && !this.abort.signal.aborted) await this.finishLeftoverClear();
    }

    private read(key: string): string | null {
        try { return this.storage?.getItem(key) ?? null; }
        catch { return null; }
    }

    private write(key: string, value: string): boolean {
        if (this.storage === undefined) return false;
        try {
            this.storage.setItem(key, value);
            return this.storage.getItem(key) === value;
        } catch { return false; }
    }

    private erase(key: string): void {
        try { this.storage?.removeItem(key); }
        catch { /* A key left behind is read again on the next open. */ }
    }

    private stopped(error: unknown): boolean {
        return this.abort.signal.aborted || (error instanceof ApiError && error.aborted);
    }
}

function markerKey(scope: string): string {
    return `${MARKER_PREFIX}${scope}`;
}

function owedDeleteKey(scope: string): string {
    return `${OWED_DELETE_PREFIX}${scope}.${SYNC_KEY}.delete`;
}

function unsettledSyncKey(scope: string): string {
    return `${OWED_DELETE_PREFIX}${scope}.${SYNC_KEY}`;
}

function migrationKey(scope: string): string {
    return `${MIGRATION_PREFIX}${scope}`;
}

function appearanceJson(appearance: SubtitleAppearance, includeTextOpacity: boolean): JsonValue {
    const value: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(appearanceValue(appearance, includeTextOpacity))) {
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") value[key] = item;
    }
    return value;
}
