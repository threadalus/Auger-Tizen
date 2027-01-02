import { ApiError } from "../api/errors.ts";
import { systemClock, type Clock } from "../api/clock.ts";
import type { RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import type { UserLibrary } from "../contracts/v2/catalog.ts";
import { textLanguage, translate, type MessageKey } from "../i18n/translate.ts";
import { appearanceSaveError } from "./appearanceErrors.ts";
import { AUDIO_KEY, AUDIOBOOK_SEEK_BACK_KEY, AUDIOBOOK_SEEK_FORWARD_KEY, AUTO_NEXT_KEY, BITRATE_KEY, CARD_PRESENTATION_KEY, SEEK_BACK_KEY, SEEK_FORWARD_KEY, HDR_KEY, HIDDEN_KEY, LIVE_BUFFER_KEY, NEXT_UP_KEY, NEXT_UP_ENABLED_KEY, ORIGINAL_AUDIO_LANGUAGE, QUALITY_KEY, SUBTITLE_SYNC_KEY, TITLE_ART_KEY, isOriginalAudioLanguage, isSkipKey, SETTINGS_KEYS, SHOW_FORCED_KEY, SUBTITLE_PROFILE_KEYS, SUBTITLE_FALLBACK_KEY, SUBTITLE_LANGUAGE_KEY, SUBTITLE_MODE_KEY, decodeSettingValue, numericLibraryId, profileSettings, type SettingsIdentity, type SettingsScope, type EffectiveSetting, type ExplicitSetting, type SettingDefinition, type SettingsKey, type SettingValue } from "../contracts/v2/settings.ts";
import { NativeSession, SessionError } from "../session/session.ts";
import { ADVISORY_KEY, APPEARANCE_KEY, BRIGHTNESS_KEY, BUFFERING_MODE_KEY, CHANNEL_LOGOS_KEY, METADATA_KEY, INTRO_SKIP_KEY, RECAP_SKIP_KEY, CREDITS_SKIP_KEY } from "../contracts/v2/settingsRows.ts";
import { DEFAULT_APPEARANCE, completeSubtitleBrightness, sameSubtitleBrightness } from "../contracts/v2/subtitles.ts";

type TitleEdit = { key: typeof TITLE_ART_KEY; kind: "title"; row: "title-art" | "title-art-all"; profile: ExplicitSetting; steps: { scope: SettingsScope; value?: boolean; done?: boolean }[] };
type AppearanceRow = TitleEdit["row"] | "advisory-age";
type SettingsFailure = { key: MessageKey; row?: AppearanceRow; english?: string } | string;

function failureText(failure: SettingsFailure | undefined): string | undefined {
    if (typeof failure !== "object") return failure;
    if (failure.english !== undefined && textLanguage() === "en") return failure.english;
    if (failure.row === "title-art" && failure.key === "shell.error.generic") return `${translate("settings.control.titleArt")} · ${translate(failure.key)}`;
    return translate(failure.key, failure.row === "advisory-age" ? { setting: translate("settings.general.showAdvisoryAge") } : undefined);
}

const NEXT_EPISODE_KEYS = [AUTO_NEXT_KEY, NEXT_UP_KEY, NEXT_UP_ENABLED_KEY] as const;
const PLAYBACK_RESET_KEYS: readonly SettingsKey[] = [QUALITY_KEY, BITRATE_KEY, AUDIO_KEY, ...NEXT_EPISODE_KEYS, BUFFERING_MODE_KEY, LIVE_BUFFER_KEY, INTRO_SKIP_KEY, RECAP_SKIP_KEY, CREDITS_SKIP_KEY, CHANNEL_LOGOS_KEY];
export type NextEpisodeMode = "autoPlay" | "ask" | "off";
const SUBTITLE_KEYS: readonly SettingsKey[] = [APPEARANCE_KEY, BRIGHTNESS_KEY, SUBTITLE_SYNC_KEY];
const ALWAYS_ON_KEYS = [SUBTITLE_LANGUAGE_KEY, SUBTITLE_MODE_KEY] as const;
type AlwaysOnEdit = { kind: "always-on"; language: string; unconfirmed: boolean };
type SubtitleDeviceEdit = { kind: "subtitle-device"; enabled: boolean };
type SubtitleResetEdit = { kind: "subtitle-reset" };
type Edit = TitleEdit | { key: typeof AUTO_NEXT_KEY; kind: "next-episode"; mode: NextEpisodeMode } | SubtitleDeviceEdit | SubtitleResetEdit | AlwaysOnEdit | SingleEdit;
type SingleEdit = { key: SettingsKey; scope?: SettingsScope; snapshot?: ExplicitSetting } & ({ kind: "reset" } | { kind: "device-reset" } | { kind: "value"; value: SettingValue } | { kind: "hidden"; id: number; hidden: boolean });
class SettingsConflict extends Error {}

/** The Server returns a saved object with its members in another order, which is still the same value. */
function sortedJson(value: SettingValue): string {
    return JSON.stringify(value, (_key, member: unknown) => member !== null && typeof member === "object" && !Array.isArray(member)
        ? Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : 1)) : member);
}

export class SettingsState {
    readonly explicit = new Map<SettingsKey, ExplicitSetting>();
    readonly device = new Map<SettingsKey, ExplicitSetting>();
    readonly client = new Map<SettingsKey, ExplicitSetting>();
    readonly effective = new Map<SettingsKey, EffectiveSetting>();
    titleDevice: ExplicitSetting | undefined;
    definitions: readonly SettingDefinition[] = [];
    libraries: readonly UserLibrary[] = [];
    busy = false;
    loaded = false;
    private uiCustomizationUnsupported = false;
    get uiCustomizationMessage(): string | undefined {
        return this.uiCustomizationUnsupported ? translate("settings.general.posterSyncUpgradeTv") : undefined;
    }
    /** The failure on screen: a catalog key resolved each time it is read, so a language file that lands later translates it, or a plain line. */
    private failure: SettingsFailure | undefined;
    private titleReadFailure: SettingsFailure | undefined;
    lastTitleArt: boolean | undefined;
    get titleArtReadError(): string | undefined { return failureText(this.titleReadFailure); }
    get errorRow(): AppearanceRow | undefined { return typeof this.failure === "object" ? this.failure.row : undefined; }
    get error(): string | undefined { return failureText(this.failure); }
    set error(value: string | undefined) { this.failure = value; }
    hiddenChanged = false;
    private retryEdit: Edit | undefined;
    private readonly session: NativeSession;
    private readonly changed: () => void;
    private readonly clock: Clock;
    private retryAt = 0;
    private batchedEffective = false;
    private manifestRevision: number | undefined;
    private negotiatedRevision = 0;
    private advisoryRevision = 0;
    private idleWaiters: (() => void)[] = [];
    private readonly controller = new AbortController();
    private readonly stopAuthority: () => void;

    constructor(session: NativeSession, changed: () => void, clock: Clock = systemClock) {
        this.session = session;
        this.changed = changed;
        this.clock = clock;
        this.stopAuthority = session.onAuthorityChange(() => { this.stop(); this.changed(); });
    }
    whenIdle(): Promise<void> {
        return !this.busy ? Promise.resolve() : new Promise(resolve => { this.idleWaiters.push(resolve); });
    }
    private finishBusy(): void {
        this.busy = false;
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of waiters) resolve();
    }
    get canRetry(): boolean { return this.retryEdit !== undefined; }
    get retryingNextEpisode(): boolean { return this.retryEdit?.kind === "next-episode"; }
    get retryingSubtitleDevice(): boolean { return this.retryEdit?.kind === "subtitle-device"; }
    get availableNextEpisodeModes(): readonly NextEpisodeMode[] {
        if (this.scope(AUTO_NEXT_KEY) !== "profile_device") return [];
        return this.scope(NEXT_UP_ENABLED_KEY) === "profile_device" ? ["autoPlay", "ask", "off"] : ["autoPlay", "ask"];
    }
    nextEpisodeMode(autoNext = this.effective.get(AUTO_NEXT_KEY)?.value): NextEpisodeMode {
        if (this.effective.get(NEXT_UP_ENABLED_KEY)?.value === false) return "off";
        return autoNext === true ? "autoPlay" : "ask";
    }
    get hasNextEpisodeDeviceOverride(): boolean {
        return NEXT_EPISODE_KEYS.some(key => this.device.get(key)?.isSet === true);
    }
    get subtitleDeviceOverride(): boolean {
        return this.device.get(APPEARANCE_KEY)?.isSet === true || this.device.get(BRIGHTNESS_KEY)?.isSet === true;
    }
    subtitleDeviceKeys(): readonly SettingsKey[] {
        const keys = SUBTITLE_KEYS.filter(key => this.definitions.some(def => def.key === key && def.device));
        return keys.some(key => key !== SUBTITLE_SYNC_KEY) ? keys : [];
    }
    setNextEpisodeMode(mode: NextEpisodeMode): Promise<void> {
        if (!this.availableNextEpisodeModes.includes(mode)) return Promise.resolve();
        return this.edit({ key: AUTO_NEXT_KEY, kind: "next-episode", mode });
    }
    get playbackOverrides(): SettingsKey[] {
        return PLAYBACK_RESET_KEYS.filter(key => this.scope(key) === "profile_device" && this.device.get(key)?.isSet);
    }
    scope(key: SettingsKey): SettingsScope {
        if (SUBTITLE_KEYS.includes(key) && this.device.get(key)?.isSet) return "profile_device";
        if (key === CARD_PRESENTATION_KEY && this.definitions.some(def => def.key === key && def.client)) return "profile_client";
        return (key === HDR_KEY || PLAYBACK_RESET_KEYS.includes(key)) && this.definitions.some(def => def.key === key && def.device) ? "profile_device" : "profile";
    }
    stored(key: SettingsKey): ExplicitSetting | undefined { return (this.scope(key) === "profile_device" ? this.device : this.scope(key) === "profile_client" ? this.client : this.explicit).get(key); }
    private get originalAudioByDefault(): boolean { return this.negotiatedRevision >= 35; }
    get audioSelection(): string | null | undefined {
        const stored = this.stored(AUDIO_KEY);
        const value = stored?.isSet ? stored.value : this.scope(AUDIO_KEY) === "profile" ? this.effective.get(AUDIO_KEY)?.value : undefined;
        if (typeof value !== "string") return value === null ? null : undefined;
        if (!isOriginalAudioLanguage(value)) return value;
        return this.originalAudioByDefault ? null : ORIGINAL_AUDIO_LANGUAGE;
    }
    get audioOptions(): readonly (string | null)[] {
        if (!this.loaded) return [];
        const current = this.audioSelection;
        const options = new Set<string | null>();
        if (this.originalAudioByDefault || this.scope(AUDIO_KEY) === "profile" || current === null) options.add(null);
        if (!this.originalAudioByDefault && (this.negotiatedRevision >= 9 || current === ORIGINAL_AUDIO_LANGUAGE)) options.add(ORIGINAL_AUDIO_LANGUAGE);
        const languages = this.definitions.find(def => def.key === AUDIO_KEY)?.options.map(option => option.value) ?? [];
        const effective = this.effective.get(AUDIO_KEY);
        const resolved = this.originalAudioByDefault ? effective?.value : undefined;
        for (const value of [...languages, ...(effective?.suggestedValues ?? []), resolved, current]) {
            if (typeof value === "string" && !isOriginalAudioLanguage(value)) options.add(value);
        }
        return [...options];
    }
    audioLabel(value: SettingValue): string {
        if (value === null && !this.originalAudioByDefault) return translate("settings.noPreference");
        if (value === null || (typeof value === "string" && isOriginalAudioLanguage(value))) return translate("settingsManifest.playback.audio_language.unsetLabel");
        return String(value);
    }
    subtitleOptions(key: typeof SUBTITLE_LANGUAGE_KEY | typeof SUBTITLE_FALLBACK_KEY): readonly string[] {
        return this.definitions.find(def => def.key === key)?.options.flatMap(option => typeof option.value === "string" ? [option.value] : []) ?? [];
    }
    subtitleProfileValue(key: (typeof SUBTITLE_PROFILE_KEYS)[number]): SettingValue {
        const stored = this.explicit.get(key);
        return stored?.isSet ? stored.value : key === SUBTITLE_MODE_KEY ? "auto" : key === SHOW_FORCED_KEY ? true : null;
    }
    get canChooseSubtitleFallback(): boolean {
        const preferred = this.subtitleProfileValue(SUBTITLE_LANGUAGE_KEY);
        return this.loaded && this.subtitleProfileValue(SUBTITLE_MODE_KEY) !== "off"
            && typeof preferred === "string" && preferred.toLowerCase() !== "und" && !isOriginalAudioLanguage(preferred);
    }
    async checkSubtitleLanguage(): Promise<void> {
        if (!this.active || this.busy || !this.loaded || this.canRetry || this.clock.now() < this.retryAt) return;
        this.busy = true;
        this.error = undefined;
        this.effective.delete(SUBTITLE_LANGUAGE_KEY);
        this.changed();
        try {
            const values = await this.call(operations.effectiveSettings([SUBTITLE_LANGUAGE_KEY], this.identity));
            if (!this.active) return;
            const language = values.get(SUBTITLE_LANGUAGE_KEY)!;
            this.effective.set(SUBTITLE_LANGUAGE_KEY, language);
            if (language.value === null && !this.subtitleOptions(SUBTITLE_LANGUAGE_KEY).length) this.failure = { key: "settings.profilePrefs.unsupported" };
        } catch (error) {
            if (this.active) this.fail(error);
        } finally {
            this.finishBusy();
            if (this.active) this.changed();
        }
    }
    setAlwaysOn(language: string): Promise<void> {
        if (!this.subtitleOptions(SUBTITLE_LANGUAGE_KEY).includes(language)) return Promise.resolve();
        return this.edit({ kind: "always-on", language, unconfirmed: false });
    }
    dismissAlwaysOn(): void {
        if (this.retryEdit?.kind !== "always-on" || this.retryEdit.unconfirmed) return;
        this.retryEdit = undefined;
        this.error = undefined;
    }
    get qualityOptions(): SettingDefinition["options"] { return this.definitions.find(def => def.key === QUALITY_KEY)?.options.filter(option => !option.deprecated && option.value !== "original") ?? []; }
    private get active(): boolean { return !this.controller.signal.aborted; }
    private get identity(): SettingsIdentity {
        const profile = this.session.activeProfile;
        if (profile === undefined) throw new SessionError("unavailable");
        return { profileId: profile.id, deviceId: this.session.http.deviceId, ...(this.manifestRevision === undefined ? {} : { manifestRevision: this.manifestRevision }) };
    }
    private call<T>(spec: RequestSpec<T>): Promise<T> {
        return this.session.call({ ...spec, ...(spec.path.includes(CARD_PRESENTATION_KEY) ? { clientFamily: "tv" } : {}), profileScoped: true, replayAfterRefresh: spec.method === "GET", signal: this.controller.signal });
    }

    async refreshAdvisoryAge(): Promise<boolean | undefined> {
        if (!this.active || !this.loaded || this.busy || !this.effective.has(ADVISORY_KEY)) return;
        const revision = ++this.advisoryRevision;
        try {
            const values = await this.call(operations.effectiveSettings([ADVISORY_KEY], this.identity));
            const age = values.get(ADVISORY_KEY);
            if (!this.active || revision !== this.advisoryRevision || typeof age?.value !== "boolean") return;
            this.effective.set(ADVISORY_KEY, age);
            return age.value;
        } catch {
            // Keep the last confirmed switch and any save error on screen.
        }
    }

    async load(): Promise<void> {
        if (!this.active || this.busy || this.clock.now() < this.retryAt) return;
        this.advisoryRevision++;
        this.busy = true;
        this.loaded = false;
        this.uiCustomizationUnsupported = false;
        this.definitions = [];
        const confirmedFallback = this.explicit.get(SUBTITLE_FALLBACK_KEY);
        this.explicit.clear();
        if (confirmedFallback) this.explicit.set(SUBTITLE_FALLBACK_KEY, confirmedFallback);
        this.device.clear();
        this.client.clear();
        const previousTitle = this.effective.get(TITLE_ART_KEY)?.value;
        if (typeof previousTitle === "boolean") this.lastTitleArt = previousTitle;
        this.titleReadFailure = undefined;
        this.effective.clear();
        this.titleDevice = undefined;
        this.libraries = [];
        this.error = undefined;
        this.changed();
        try {
            const capability = await this.call(operations.settingsCapabilities());
            if (!this.active) return;
            if (capability.apiVersion !== 1 || capability.state !== "available" || !capability.allowed || !capability.scopes.includes("profile")) throw new Error("Settings are unavailable for this profile.");
            const contract = await this.call(operations.settingsContract());
            if (!this.active) return;
            if (contract.apiVersion !== 1 || contract.revision < capability.manifestRevision) throw new Error("The server settings contract changed. Try again.");
            const revision = Math.min(contract.revision, capability.manifestRevision);
            // UICustomizationPreferences.swift:156-157, 405-417: require revision >= 5, batched/atomic/client support, and tv family.
            const supportsUiCustomization = capability.manifestRevision >= 5 && capability.supportsBatchedEffective && capability.supportsAtomicShortcuts && capability.scopes.includes("profile_client") && capability.clientFamilies.includes("tv");
            this.definitions = profileSettings(contract, capability).filter(def => def.key !== CARD_PRESENTATION_KEY || (supportsUiCustomization && def.client));
            this.uiCustomizationUnsupported = !this.definitions.some(def => def.key === CARD_PRESENTATION_KEY);
            this.manifestRevision = contract.revision;
            this.negotiatedRevision = revision;
            this.batchedEffective = capability.supportsBatchedEffective;
            const keys: SettingsKey[] = [...SETTINGS_KEYS, ...SUBTITLE_PROFILE_KEYS].filter(key => this.definitions.some(def => def.key === key));
            if (!keys.includes(SUBTITLE_FALLBACK_KEY)) this.explicit.delete(SUBTITLE_FALLBACK_KEY);
            if (keys.length > 0) await this.readValues(keys);
            const libraries = keys.includes(HIDDEN_KEY) ? await this.call(operations.listUserLibraries(true)) : [];
            if (!this.active) return;
            this.libraries = libraries;
            this.loaded = true;
            this.retryEdit = undefined;
            if (capability.manifestRevision < 16) this.lastTitleArt = undefined;
            else if (!this.effective.has(TITLE_ART_KEY)) this.titleReadFailed();
        } catch (error) {
            if (this.active) this.fail(error);
        } finally {
            this.finishBusy();
            if (this.active) this.changed();
        }
    }

    private titleReadFailed(): void {
        this.titleReadFailure = { row: "title-art", key: this.lastTitleArt === undefined ? "shell.error.generic" : "settings.titleArt.readFailed" };
        this.failure = this.titleReadFailure;
    }

    private async readValues(keys: readonly SettingsKey[]): Promise<void> {
        const identity = this.identity;
        const clientKeys = keys.filter(key => this.scope(key) === "profile_client");
        if (clientKeys.length > 0) {
            const values = await this.call(operations.settingsValues(clientKeys, "profile_client", identity));
            if (!this.active) return;
            for (const [key, value] of values) this.client.set(key, value);
        }
        const deviceKeys = keys.filter(key => key === TITLE_ART_KEY || ((SUBTITLE_KEYS.includes(key) || key === CARD_PRESENTATION_KEY) && this.definitions.some(def => def.key === key && def.device)) || this.scope(key) === "profile_device");
        // HDR allows only profile_device. A profile-scope read is scope_not_allowed.
        const explicitKeys = keys.filter(key => key !== HDR_KEY);
        const empty = new Map<SettingsKey, ExplicitSetting>();
        const read = async <T>(group: readonly SettingsKey[], spec: RequestSpec<Map<SettingsKey, T>>): Promise<Map<SettingsKey, T>> => {
            try { return await this.call(spec); }
            catch (error) {
                // An isolated read can fail without taking the other rows away. Behavior can still cycle to Off.
                if (!this.loaded && this.active && group.length === 1 && (group[0] === TITLE_ART_KEY || group[0] === SUBTITLE_LANGUAGE_KEY)
                    && error instanceof ApiError && error.status !== 429) return new Map();
                throw error;
            }
        };
        const [explicit, effective, device] = await Promise.all([
            explicitKeys.length > 0 ? read(explicitKeys, operations.settingsValues(explicitKeys, "profile", identity)) : empty,
            Promise.all((this.batchedEffective ? [keys] : keys.map(key => [key])).map(group => read(group, operations.effectiveSettings(group, identity)))),
            deviceKeys.length > 0 ? read(deviceKeys, operations.settingsValues(deviceKeys, "profile_device", identity)) : undefined,
        ]);
        if (!this.active) return;
        for (const [key, value] of explicit) this.explicit.set(key, value);
        for (const values of effective) for (const [key, value] of values) this.effective.set(key, value);
        if (device !== undefined) {
            for (const [key, value] of device) this.device.set(key, value);
            if (keys.includes(TITLE_ART_KEY)) this.titleDevice = device.get(TITLE_ART_KEY);
        }
        if (keys.includes(TITLE_ART_KEY) && (!explicit.has(TITLE_ART_KEY) || !device?.has(TITLE_ART_KEY))) this.effective.delete(TITLE_ART_KEY);
    }

    save(key: SettingsKey, value: SettingValue): Promise<void> {
        if (key === AUDIO_KEY && value === null && this.scope(key) === "profile_device") {
            if (this.originalAudioByDefault) return this.edit({ key, kind: "value", value: ORIGINAL_AUDIO_LANGUAGE });
            // On older servers, preserve a stored null but clear the row for a new No preference choice.
            const stored = this.stored(key);
            if (stored?.isSet && stored.value === null) return Promise.resolve();
            return this.reset(key);
        }
        if (key === CHANNEL_LOGOS_KEY) return this.edit({ key, kind: "value", value, scope: "profile" });
        if (key !== TITLE_ART_KEY) return this.edit({ key, kind: "value", value });
        decodeSettingValue(key, value);
        const effective = this.effective.get(key);
        if (effective === undefined || effective.value === value) return Promise.resolve();
        return this.titleEdit("title-art", [{ scope: effective.source === "profile" ? "profile" : "profile_device", value: value as boolean }]);
    }
    setTitleArtScope(all: boolean): Promise<void> {
        const effective = this.effective.get(TITLE_ART_KEY);
        if (effective === undefined || typeof effective.value !== "boolean" || all === (effective.source === "profile")) return Promise.resolve();
        return this.titleEdit("title-art-all", all ? [{ scope: "profile", value: effective.value }] : [{ scope: "profile_device", value: effective.value }, { scope: "profile" }]);
    }
    private titleEdit(row: TitleEdit["row"], steps: TitleEdit["steps"]): Promise<void> {
        const profile = this.explicit.get(TITLE_ART_KEY);
        return profile === undefined ? Promise.resolve() : this.edit({ key: TITLE_ART_KEY, kind: "title", row, profile, steps });
    }
    reset(key: SettingsKey): Promise<void> { return this.edit({ key, kind: "reset" }); }
    resetPosterDevice(): Promise<void> { return this.edit({ key: "ui.card_presentation", kind: "device-reset" }); }
    setSubtitleDevice(enabled: boolean): Promise<void> {
        return this.edit({ kind: "subtitle-device", enabled });
    }
    resetSubtitleStyle(): Promise<void> { return this.edit({ kind: "subtitle-reset" }); }
    setHidden(id: string, hidden: boolean): Promise<void> { return this.edit({ key: HIDDEN_KEY, kind: "hidden", id: numericLibraryId(id), hidden }); }
    retry(): Promise<void> { return this.retryEdit === undefined ? this.load() : this.edit(this.retryEdit); }

    private achieved(edit: SingleEdit): boolean {
        const scope = edit.kind === "device-reset" ? "profile_device" : edit.scope ?? this.scope(edit.key);
        const stored = (scope === "profile_device" ? this.device : scope === "profile_client" ? this.client : this.explicit).get(edit.key);
        if (stored === undefined) return false;
        if (edit.kind === "reset" || edit.kind === "device-reset") return !stored.isSet;
        if (!stored.isSet) return false;
        if (edit.kind === "hidden") return (Array.isArray(stored.value) && stored.value.includes(edit.id)) === edit.hidden;
        if (edit.kind !== "value") return false;
        return edit.key === BRIGHTNESS_KEY ? sameSubtitleBrightness(stored.value, edit.value) : sortedJson(stored.value) === sortedJson(edit.value);
    }

    private async edit(edit: Edit): Promise<void> {
        if (!this.active || this.busy || this.clock.now() < this.retryAt || !this.loaded) return;
        if (this.retryEdit !== undefined && this.retryEdit !== edit) return;
        const requestedKey = "key" in edit ? edit.key : undefined;
        if (requestedKey !== undefined && !this.definitions.some(def => def.key === requestedKey)) return;
        if (requestedKey === SUBTITLE_FALLBACK_KEY && !this.canChooseSubtitleFallback) return;
        if (requestedKey === ADVISORY_KEY) this.advisoryRevision++;
        if ("key" in edit && edit.kind !== "title" && edit.kind !== "next-episode") {
            if (edit.scope === undefined) edit = { ...edit, scope: this.writeScope(edit.key) };
            if (edit.kind === "value" && edit.value !== null && typeof edit.value === "object" && !Array.isArray(edit.value) && edit.snapshot === undefined) edit = { ...edit, snapshot: this.stored(edit.key) ?? { isSet: false } };
        }
        this.busy = true;
        this.error = undefined;
        this.retryEdit = undefined;
        this.changed();
        try {
            if (edit.kind === "title") return await this.applyTitleEdit(edit);
            if (edit.kind === "always-on") return await this.applyAlwaysOn(edit);
            if (edit.kind === "subtitle-device") return await this.applySubtitleDeviceEdit(edit.enabled, this.subtitleDeviceKeys());
            if (edit.kind === "subtitle-reset") return await this.applySubtitleResetEdit();
            if (edit.kind === "next-episode") {
                if (this.scope(NEXT_UP_ENABLED_KEY) === "profile_device") {
                    await this.applyEdit({ key: NEXT_UP_ENABLED_KEY, kind: "value", value: edit.mode !== "off" });
                    if (!this.active) return;
                }
                return await this.applyEdit({ key: AUTO_NEXT_KEY, kind: "value", value: edit.mode === "autoPlay" });
            }
            if (edit.kind === "value" && SUBTITLE_KEYS.includes(edit.key) && this.subtitleDeviceOverride) {
                if (edit.key === BRIGHTNESS_KEY && edit.scope === "profile_device" && !this.device.get(edit.key)?.isSet) {
                    edit = { ...edit, value: completeSubtitleBrightness(edit.value) };
                }
                const editedKey = edit.key;
                const missing = this.subtitleDeviceKeys().filter(key => key !== editedKey && !this.device.get(key)?.isSet);
                await this.applySubtitleDeviceEdit(true, missing);
            }
            await this.applyEdit(edit);
            // PlayerSettings.enqueueProfileValue: a value on this TV would keep hiding the Profile's, so the save clears it.
            if (edit.key === CHANNEL_LOGOS_KEY && edit.kind === "value" && this.active && this.device.get(edit.key)?.isSet) await this.applyEdit({ key: edit.key, kind: "device-reset" });
        } catch (error) {
            if (!this.active) return;
            this.fail(error, edit);
            const retryable = !(error instanceof ApiError) || error.transient || error.status === 404 || error.failure.kind === "invalid_response";
            if (edit.kind === "always-on" || (retryable && !(error instanceof SettingsConflict))) this.retryEdit = edit;
        } finally {
            this.finishBusy();
            if (this.active) this.changed();
        }
    }

    private async applyAlwaysOn(edit: AlwaysOnEdit): Promise<void> {
        const confirmed = async (): Promise<boolean> => {
            await this.readValues(ALWAYS_ON_KEYS);
            edit.unconfirmed = false;
            return this.subtitleProfileValue(SUBTITLE_LANGUAGE_KEY) === edit.language && this.subtitleProfileValue(SUBTITLE_MODE_KEY) === "always";
        };
        // A retry after losing both the PATCH reply and its check must first find out whether it committed.
        if (edit.unconfirmed && (await confirmed() || !this.active)) return;
        let refused: unknown;
        try {
            await this.call(operations.updateProfile(this.identity.profileId, { subtitle_language: edit.language, subtitle_mode: "always" }));
        } catch (error) {
            if (error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501)) {
                if (this.active) this.failure = { key: "settings.profilePrefs.unsupported" };
                return;
            }
            refused = error;
        }
        if (!this.active) return;
        edit.unconfirmed = true;
        if (await confirmed() || !this.active) return;
        throw refused ?? new Error("The server did not confirm the change. Check again before retrying.");
    }

    private async applyEdit(edit: SingleEdit): Promise<void> {
        const originalScope = this.scope(edit.key);
        if (edit.kind === "value") {
            decodeSettingValue(edit.key, edit.value);
            if (edit.key === QUALITY_KEY && !this.qualityOptions.some(option => option.value === edit.value)) throw new Error("Choose a supported quality.");
            if (isSkipKey(edit.key) && !this.definitions.find(def => def.key === edit.key)?.options.some(option => option.value === edit.value)) throw new Error("Choose a supported seek interval.");
        }
        await this.readValues([edit.key]);
        if ((edit.kind === "value" || edit.kind === "reset") && originalScope !== this.scope(edit.key)) throw new SettingsConflict("The setting scope changed. Reload settings before editing it.");
        if (!this.active || this.achieved(edit)) {
            if (edit.key === HIDDEN_KEY || edit.key === METADATA_KEY) this.hiddenChanged = true;
            return;
        }
        if (edit.snapshot !== undefined && JSON.stringify(edit.snapshot) !== JSON.stringify(this.stored(edit.key))) throw new SettingsConflict("The setting changed on another device. Reload settings before editing it.");
        let value: SettingValue = null;
        if (edit.kind === "value") value = decodeSettingValue(edit.key, edit.value);
        if (edit.kind === "hidden") {
            const stored = this.explicit.get(HIDDEN_KEY);
            const ids = stored?.isSet && Array.isArray(stored.value) ? stored.value : [];
            value = decodeSettingValue(HIDDEN_KEY, edit.hidden ? [...ids.filter(id => id !== edit.id), edit.id] : ids.filter(id => id !== edit.id));
        }
        if (edit.key === HIDDEN_KEY || edit.key === METADATA_KEY) this.hiddenChanged = true;
        let refused: unknown;
        try {
            const scope = edit.kind === "device-reset" ? "profile_device" : edit.scope ?? this.scope(edit.key);
            await this.call(edit.kind === "reset" || edit.kind === "device-reset" ? operations.deleteSetting(edit.key, scope) : operations.putSetting(edit.key, value, scope, this.identity));
        } catch (error) {
            if (error instanceof ApiError && (error.status === 403 || error.status === 422 || error.status === 429)) throw error;
            refused = error;
        }
        if (!this.active) return;
        // A failed answer can still have committed. Read this exact scope before offering retry.
        await this.readValues([edit.key]);
        if (!this.active || this.achieved(edit)) return;
        if (refused !== undefined) throw refused;
        throw new Error("The server did not confirm the change. Check again before retrying.");
    }

    private writeScope(key: SettingsKey): SettingsScope {
        return this.subtitleDeviceOverride && this.subtitleDeviceKeys().includes(key) ? "profile_device" : this.scope(key);
    }

    private async applySubtitleDeviceEdit(enabled: boolean, keys: readonly SettingsKey[]): Promise<void> {
        if (keys.length === 0) return;
        await this.readValues(keys);
        const pending = keys.filter(key => this.device.get(key)?.isSet !== enabled);
        if (!this.active || pending.length === 0) return;
        let refused: unknown;
        try {
            for (const key of pending) {
                if (!this.active) return;
                if (enabled) {
                    const value = this.effective.get(key)!.value;
                    await this.call(operations.putSetting(key, key === BRIGHTNESS_KEY ? completeSubtitleBrightness(value) : value, "profile_device", this.identity));
                } else {
                    await this.call(operations.deleteSetting(key, "profile_device"));
                }
            }
        } catch (error) {
            refused = error;
        }
        if (!this.active) return;
        // Even a lost reply can have committed. Retry only rows still missing after a fresh read.
        await this.readValues(keys);
        if (!this.active || keys.every(key => this.device.get(key)?.isSet === enabled)) return;
        throw refused ?? new Error("The server did not confirm the change. Check again before retrying.");
    }

    private async applySubtitleResetEdit(): Promise<void> {
        if (!this.definitions.some(def => def.key === APPEARANCE_KEY)) return;
        if (this.writeScope(SUBTITLE_SYNC_KEY) === "profile_device" && !this.device.get(SUBTITLE_SYNC_KEY)?.isSet) {
            await this.applySubtitleDeviceEdit(true, [SUBTITLE_SYNC_KEY]);
        }
        await this.applyEdit({ key: APPEARANCE_KEY, kind: "value", value: { ...DEFAULT_APPEARANCE }, scope: this.writeScope(APPEARANCE_KEY) });
        if (!this.active || !this.definitions.some(def => def.key === BRIGHTNESS_KEY)) return;
        const levels = completeSubtitleBrightness(this.effective.get(BRIGHTNESS_KEY)?.value);
        await this.applyEdit({
            key: BRIGHTNESS_KEY, kind: "value", value: { ...levels, sdr: 100, hdr: 100 },
            scope: this.writeScope(BRIGHTNESS_KEY), snapshot: this.stored(BRIGHTNESS_KEY) ?? { isSet: false },
        });
    }

    private async applyTitleEdit(edit: TitleEdit): Promise<void> {
        const conflict = new SettingsConflict("Title art changed on another device. Reload settings before changing it.");
        const checkSnapshot = (): void => {
            const profile = this.explicit.get(TITLE_ART_KEY);
            const effective = this.effective.get(TITLE_ART_KEY);
            const winner = profile?.isSet ? profile : this.titleDevice?.isSet ? this.titleDevice : undefined;
            const source = profile?.isSet ? "profile" : winner === undefined ? "default" : "profile_device";
            if (effective?.source !== source || (winner !== undefined && effective.value !== winner.value)) throw conflict;
        };
        await this.readValues([TITLE_ART_KEY]);
        if (!this.active) return;
        checkSnapshot();
        for (const step of edit.steps) {
            if (!this.active) return;
            const profile = this.explicit.get(TITLE_ART_KEY);
            const stored = step.scope === "profile" ? profile : this.titleDevice;
            const achieved = (): boolean => {
                const row = step.scope === "profile" ? this.explicit.get(TITLE_ART_KEY) : this.titleDevice;
                return row !== undefined && (step.value === undefined ? !row.isSet : row.isSet && row.value === step.value);
            };
            if (step.done && !achieved()) throw conflict;
            if (achieved()) { step.done = true; continue; }
            // Reconcile a newer profile choice rather than clearing or overwriting it.
            if (JSON.stringify(profile) !== JSON.stringify(edit.profile)) throw conflict;
            let lostAnswer: unknown;
            try {
                step.value === undefined
                    ? await this.call(operations.deleteSetting(TITLE_ART_KEY, step.scope))
                    : await this.call(operations.putSetting(TITLE_ART_KEY, step.value, step.scope, this.identity, stored?.isSet ? stored.revision : 0));
            } catch (error) {
                if (error instanceof ApiError && error.status === 404 && step.value === undefined) { /* Already absent. */ }
                else if (error instanceof ApiError && [403, 422, 429].includes(error.status ?? 0)) throw error;
                else lostAnswer = error;
            }
            if (!this.active) return;
            await this.readValues([TITLE_ART_KEY]);
            if (!this.active) return;
            checkSnapshot();
            if (!achieved()) throw lostAnswer ?? new Error("The server did not confirm the title-art change. Check and retry.");
            const confirmed = step.scope === "profile" ? this.explicit.get(TITLE_ART_KEY) : this.titleDevice;
            if (step.value !== undefined && stored?.isSet && confirmed?.isSet && confirmed.revision <= stored.revision) throw new Error("The server did not advance the title-art row revision. Reload settings.");
            step.done = true;
        }
    }

    stop(): void {
        this.controller.abort();
        this.finishBusy();
        this.stopAuthority();
        this.explicit.clear();
        this.device.clear();
        this.effective.clear();
        this.titleDevice = undefined;
        this.lastTitleArt = undefined;
        this.titleReadFailure = undefined;
        this.definitions = [];
        this.libraries = [];
        this.retryEdit = undefined;
        this.loaded = false;
        this.uiCustomizationUnsupported = false;
        this.error = undefined;
    }

    private fail(error: unknown, edit?: Edit): void {
        const key = edit && "key" in edit ? edit.key : undefined;
        if (key === TITLE_ART_KEY) {
            const conflict = error instanceof SettingsConflict;
            // Keep Tizen's more specific recovery advice where we have it.
            const specific = conflict || (error instanceof ApiError && error.failure.kind === "invalid_response");
            this.failure = {
                row: edit?.kind === "title" ? edit.row : "title-art",
                key: conflict ? "error.precondition_failed" : appearanceSaveError("titleArt", error),
                ...(specific ? { english: settingsError(error) } : {}),
            };
        } else if (key === ADVISORY_KEY) {
            this.failure = { row: "advisory-age", key: appearanceSaveError("advisoryAge", error) };
        } else {
            const skip = key === undefined ? undefined : skipSaveError(key, error);
            this.failure = skip === undefined ? settingsError(error) : { key: skip };
        }
        if (error instanceof ApiError && error.retryAfterSeconds !== undefined) this.retryAt = this.clock.now() + error.retryAfterSeconds * 1000;
    }
}

/**
 * silo-apple's SeekIntervalPreferences.writeFailureMessage for the causes Tizen words the same way: a request that never reached the
 * server or an answer that did not parse is the connection message, and a 422 at the key (an unknown setting) is the unsupported one,
 * each for the interval being saved. Every other failure keeps Tizen's own wording, whose 429 retry-after and 422 reload advice Apple's
 * single "rejected" line has no room for (#592).
 */
function skipSaveError(key: string, error: unknown): MessageKey | undefined {
    if (!(error instanceof ApiError)) return undefined;
    const failure = error.failure;
    const connection = failure.kind === "network" || failure.kind === "timeout" || failure.kind === "invalid_response";
    const unsupported = failure.kind === "problem" && failure.problem.status === 422 && failure.problem.errors.some(field => field.location === "path.key" || field.location === "query.keys");
    if (!connection && !unsupported) return undefined;
    switch (key) {
        case SEEK_BACK_KEY: return connection ? "player.seekInterval.saveConnectionVideoRewind" : "player.seekInterval.saveUnsupportedVideoRewind";
        case SEEK_FORWARD_KEY: return connection ? "player.seekInterval.saveConnectionVideoFastForward" : "player.seekInterval.saveUnsupportedVideoFastForward";
        case AUDIOBOOK_SEEK_BACK_KEY: return connection ? "player.seekInterval.saveConnectionAudiobookRewind" : "player.seekInterval.saveUnsupportedAudiobookRewind";
        case AUDIOBOOK_SEEK_FORWARD_KEY: return connection ? "player.seekInterval.saveConnectionAudiobookFastForward" : "player.seekInterval.saveUnsupportedAudiobookFastForward";
        default: return undefined;
    }
}

function settingsError(error: unknown): string {
    if (error instanceof SessionError) return "The session is unavailable. Try again.";
    if (error instanceof ApiError) {
        if (error.status === 429) return `Too many requests.${error.retryAfterSeconds === undefined ? " Try again later." : ` Try again after ${error.retryAfterSeconds} seconds.`}`;
        if (error.status === 422) return "The server refused this value. Reload settings before choosing another value.";
        if (error.status === 403) return "This profile cannot change the setting.";
        if (error.failure.kind === "invalid_response") return "The server sent an unreadable settings answer. Check again.";
        return "Could not confirm settings with the server. Check the connection and try again.";
    }
    return error instanceof Error ? error.message : "Could not load settings. Try again.";
}
