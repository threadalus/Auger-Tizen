import type { FakeSilo, Reply } from "./fakeSilo.ts";
import { fixture, problem } from "./fakeSilo.ts";
import { AUDIO_KEY, AUDIOBOOK_SEEK_BACK_KEY, AUDIOBOOK_SEEK_FORWARD_KEY, HDR_KEY, QUALITY_KEY, SEEK_BACK_KEY, SEEK_FORWARD_KEY, SETTINGS_KEYS, SHOW_FORCED_KEY, SPOILER_IMAGE_KEY, SPOILER_OVERVIEW_KEY, THEME_MUSIC_ENABLED_KEY, THEME_MUSIC_LOOP_KEY, APP_LANGUAGE_KEY, SUBTITLE_LANGUAGE_KEY, SUBTITLE_MODE_KEY, SUBTITLE_SYNC_KEY, type SettingsKey, type SettingValue } from "../../../src/contracts/v2/settings.ts";
const BUFFERING_MODE_KEY = "playback.buffering_quality_mode";
const DOLBY_VISION_KEY = "player.dolby_vision_enabled";
const SEEK_CACHE_KEY = "player.seek_cache_enabled";
const TITLE = "ui.title_art" as SettingsKey;
/** Video and audiobook skip intervals are profile-only enums, 10 back and 30 forward by default. */
const SKIP_BACK: readonly SettingsKey[] = [SEEK_BACK_KEY, AUDIOBOOK_SEEK_BACK_KEY];
const SKIP_FORWARD: readonly SettingsKey[] = [SEEK_FORWARD_KEY, AUDIOBOOK_SEEK_FORWARD_KEY];

/** silo-server contracts/settings/v1/manifest.json (revision 24), without labels and notes. */
const HOME_OPTION_DEFINITIONS = [
    { key: "ui.next_up_mode", introduced_in: 1, persistence: "remote", allowed_scopes: ["profile"], resolution_order: ["profile", "default"], value_schema: { type: "enum", values: [{ value: "combined", label: "With Continue Watching" }, { value: "separate", label: "Separate row" }] }, default_value: "combined", category: "navigation", recommended_control: "select", admin_default: true },
    { key: "ui.next_up_new_releases_first", introduced_in: 18, persistence: "remote", allowed_scopes: ["profile"], resolution_order: ["profile", "default"], value_schema: { type: "boolean" }, default_value: false, category: "navigation", recommended_control: "switch", admin_default: true },
    { key: "home.hide_watched_items", introduced_in: 12, persistence: "remote", allowed_scopes: ["profile"], resolution_order: ["profile", "default"], value_schema: { type: "boolean" }, default_value: false, platforms: ["web", "ios", "tvos", "macos", "android", "android_tv"], category: "navigation", recommended_control: "switch" },
] as const;

/** The live Server returns a saved object with its members reordered: shorter names first, then alphabetical. */
function storedOrder(value: unknown): unknown {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)).map(([name, member]) => [name, storedOrder(member)]));
}

export class FakeSettings {
    readonly rows = new Map<string, Map<SettingsKey, SettingValue>>();
    readonly overrides = new Map<SettingsKey, SettingValue>();
    readonly devices = new Map<string, Map<SettingsKey, SettingValue>>();
    readonly rowRevisions = new Map<string, number>();
    titleDefault = true;
    revision = 24;
    allowed = true;
    scopes: string[] = ["profile", "profile_client", "profile_device"];
    supportsBatchedEffective = true;
    clientFamilies: string[] = ["tv"];
    supportsAtomicShortcuts = true;
    cardClientFamily: string | undefined;
    constrained = false;
    devicePlayback = true;
    audioSuggestions?: readonly (string | null)[];
    /** Adds the profile subtitle definitions Apple TV edits. The vendored fixture omits them. */
    profileSubtitles = false;
    subtitleLanguages = ["en", "fr"];
    /** Offers device-only HDR, plus Dolby Vision and Seek Cache, which this client must not read or write. The vendored fixture omits all three. */
    hdrRows = false;
    remainingRows = false;
    recapRows = false;
    /** Offers `tv.on_screen_logos` as silo-server's manifest revision 39 defines it. The vendored fixture omits it. */
    channelLogos = false;
    liveBufferDefault: number | undefined;
    subtitleBrightness = false;
    subtitleSync = false;
    brightnessScopes: readonly string[] = ["profile", "profile_device"];
    /** Offers `playback.buffering_quality_mode` (settings revision 23), default "always". */
    bufferingRows = false;
    /** Offers the rows editor's Home Options keys as silo-server's manifest defines them. The vendored fixture omits them. */
    homeOptionRows = false;
    /** `GET /settings/overlay-config`; undefined answers 404. */
    overlayConfig: { enabled: boolean; defaults?: string; images?: readonly { ref: string; name?: string; url: string; width: number; height: number }[] } | undefined = { enabled: true };
    constructor(fake: FakeSilo) {
        const catalog = fake.catalog;
        fake.catalog = { route: (method, path, profile, body, headers) => {
            if (path.includes("ui.card_presentation")) this.cardClientFamily = headers?.["x-silo-client-family"];
            return this.route(method, path, profile, body, headers?.["x-silo-device-id"]) ?? catalog?.route(method, path, profile, body, headers);
        } };
    }
    profile(id = "p-owner"): Map<SettingsKey, SettingValue> {
        let rows = this.rows.get(id);
        if (rows === undefined) { rows = new Map(); this.rows.set(id, rows); }
        return rows;
    }
    device(profile: string, device: string): Map<SettingsKey, SettingValue> {
        const id = JSON.stringify([profile, device]);
        let rows = this.devices.get(id);
        if (rows === undefined) { rows = new Map(); this.devices.set(id, rows); }
        return rows;
    }
    private route(method: string, path: string, profile: string | undefined, body: Record<string, unknown> | undefined, device?: string): Reply | undefined {
        const url = new URL(path, "https://fake.invalid");
        const pathname = url.pathname;
        if (pathname === "/settings/contract/capabilities") return { status: 200, body: { api_version: 1, revision: "opaque-24", manifest_revision: this.revision, state: "available", allowed: this.allowed, scopes: this.scopes, supports_batched_effective: this.supportsBatchedEffective, supports_atomic_shortcuts: this.supportsAtomicShortcuts, client_families: this.clientFamilies } };
        if (pathname === "/settings/contract") {
            const contract = fixture("settings_contract_ok");
            // A server at revision N serves its contract at revision N, matching capabilities and values.
            contract.revision = this.revision;
            if (this.revision >= 33 && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "playback.next_up_enabled", introduced_in: 33, persistence: "remote", allowed_scopes: ["profile", "profile_device"],
                    resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "boolean" }, default_value: true,
                });
            }
            if (this.remainingRows && Array.isArray(contract.definitions)) {
                const extra = fixture("settings_rows_216");
                if (Array.isArray(extra.definitions)) {
                    const keys = extra.definitions.map(def => def.key);
                    contract.definitions = [...contract.definitions.filter(def => !keys.includes(def.key)), ...extra.definitions];
                }
                if (typeof contract.option_sets === "object" && contract.option_sets !== null) Object.assign(contract.option_sets, extra.option_sets);
            }
            if (this.recapRows && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "playback.auto_skip_recap", introduced_in: 1, persistence: "remote",
                    allowed_scopes: this.devicePlayback ? ["profile", "profile_device"] : ["profile"],
                    resolution_order: this.devicePlayback ? ["profile_device", "profile", "default"] : ["profile", "default"],
                    value_schema: { type: "boolean" }, default_value: false, recommended_control: "switch",
                });
            }
            if (this.revision >= 39 && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "tv.last_channel", introduced_in: 39, persistence: "remote", allowed_scopes: ["profile_device"],
                    resolution_order: ["profile_device", "default"], value_schema: { type: "string", min_length: 1, max_length: 64, nullable: true }, default_value: null,
                });
            }
            if (this.liveBufferDefault !== undefined && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "tv.live_buffer_seconds", introduced_in: 39, persistence: "remote", allowed_scopes: ["profile", "profile_device"],
                    resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "enum", values: [
                        { value: 0, label: "Automatic" }, { value: 5, label: "5 seconds extra" }, { value: 10, label: "10 seconds extra" },
                    ] }, default_value: 0, admin_default: true, recommended_control: "select",
                });
            }
            if (this.channelLogos && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "tv.on_screen_logos", introduced_in: 39, persistence: "remote", allowed_scopes: ["profile", "profile_device"],
                    resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "boolean" }, default_value: true, recommended_control: "switch",
                });
            }
            if (this.bufferingRows && Array.isArray(contract.definitions)) {
                contract.definitions = [...contract.definitions.filter(def => def.key !== BUFFERING_MODE_KEY), {
                    key: BUFFERING_MODE_KEY, introduced_in: 23, persistence: "remote", allowed_scopes: ["profile", "profile_device"], resolution_order: ["profile_device", "profile", "default"],
                    value_schema: { type: "enum", nullable: false, values: [{ value: "never", label: "Never" }, { value: "ask", label: "Ask first" }, { value: "always", label: "Automatically" }] },
                    default_value: "always", recommended_control: "select",
                }];
            }
            if (!this.devicePlayback && Array.isArray(contract.definitions)) contract.definitions = contract.definitions.map(def => [AUDIO_KEY, QUALITY_KEY, "playback.max_bitrate_kbps"].includes(String(def.key)) ? { ...def, allowed_scopes: ["profile"] } : def);
            if (this.hdrRows && Array.isArray(contract.definitions)) {
                const hdrDefinition = (key: string, label: string, description: string) => ({
                    key, label, description, introduced_in: 1, persistence: "remote", allowed_scopes: ["profile_device"], resolution_order: ["profile_device", "default"],
                    value_schema: { type: "boolean" }, default_value: true, platforms: ["ios", "tvos", "macos", "android", "android_tv"], category: "player", recommended_control: "switch",
                });
                contract.definitions = [...contract.definitions.filter(def => def.key !== HDR_KEY && def.key !== DOLBY_VISION_KEY && def.key !== SEEK_CACHE_KEY), hdrDefinition(HDR_KEY, "HDR", "Allow HDR output on this device."), hdrDefinition(DOLBY_VISION_KEY, "Dolby Vision", "Allow Dolby Vision output on this device."), hdrDefinition(SEEK_CACHE_KEY, "Seek Cache", "Keep recently played video buffered so seeking back is instant.")];
            }
            if (this.subtitleBrightness && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: "playback.subtitle_brightness", introduced_in: 32, persistence: "remote", allowed_scopes: this.brightnessScopes,
                    resolution_order: [...this.brightnessScopes].reverse().concat("default"), value_schema: { type: "object", schema_ref: "subtitle-brightness.json" },
                    default_value: { sdr: 100, hdr: 100, dolbyVision: 100 },
                });
            }
            if (this.subtitleSync && Array.isArray(contract.definitions)) {
                contract.definitions.push({
                    key: SUBTITLE_SYNC_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: [{ scope: "profile", introduced_in: 19 }, "profile_device"],
                    resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "integer", minimum: -10000, maximum: 10000 },
                    default_value: 0, unit: "milliseconds", recommended_control: "slider",
                });
            }
            if (this.profileSubtitles && Array.isArray(contract.definitions)) {
                const sets = contract.option_sets;
                if (typeof sets === "object" && sets !== null) Object.assign(sets, { playback_subtitle_languages: { type: "language_tag", options: this.subtitleLanguages.map(value => ({ value, introduced_in: 1 })) } });
                const scopes = ["profile", "profile_device", "profile_library", "profile_series"];
                const order = ["profile_series", "profile_library", "profile_device", "profile", "default"];
                const language = {
                    persistence: "remote", allowed_scopes: scopes, resolution_order: order,
                    value_schema: { type: "language_tag", nullable: true }, default_value: null, recommended_control: "select", suggested_options: "playback_subtitle_languages", unset_label: "None",
                };
                contract.definitions = [...contract.definitions,
                    { ...language, key: SUBTITLE_LANGUAGE_KEY, introduced_in: 1 },
                    ...(this.revision >= 40 ? [{ ...language, key: "playback.subtitle_fallback_language", introduced_in: 40 }] : []), {
                    key: SUBTITLE_MODE_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: scopes, resolution_order: order,
                    value_schema: { type: "enum", nullable: false, values: [{ value: "auto", label: "Auto" }, { value: "always", label: "Always on" }, { value: "off", label: "Off" }] },
                    default_value: "auto", recommended_control: "select",
                }, {
                    key: SHOW_FORCED_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: scopes, resolution_order: order,
                    value_schema: { type: "boolean", nullable: false }, default_value: true, recommended_control: "switch",
                }];
            }
            if (this.homeOptionRows && Array.isArray(contract.definitions)) contract.definitions = [...contract.definitions, ...HOME_OPTION_DEFINITIONS];
            return { status: 200, body: contract };
        }
        if (pathname === "/settings/overlay-config") return this.overlayConfig === undefined ? problem(404, "not_found", "Not found") : { status: 200, body: { quick_actions_enabled: false, quick_actions_default: "both", ...this.overlayConfig } };
        if (pathname === "/settings/subtitle-appearance/effective" && this.remainingRows && profile !== undefined) {
            const key = "playback.subtitle_appearance";
            const appearance = this.device(profile, device ?? "").get(key) ?? this.profile(profile).get(key) ?? {};
            return { status: 200, body: { profile_id: profile, effective_value: JSON.stringify(appearance) } };
        }
        if (this.profileSubtitles && method === "PATCH" && profile && pathname === `/profiles/${profile}` && body?.subtitle_mode === "always" && typeof body.subtitle_language === "string") {
            this.profile(profile).set(SUBTITLE_LANGUAGE_KEY, body.subtitle_language).set(SUBTITLE_MODE_KEY, "always");
            return { status: 200, body: { id: profile, name: "Laura", has_pin: false, is_primary: true, is_child: false, ...body } };
        }
        if (!pathname.startsWith("/settings/values")) return undefined;
        if (profile === undefined) return problem(422, "validation_failed", "Profile required");
        const scope = url.searchParams.get("scope") ?? "profile";
        const profileRows = this.profile(profile);
        const deviceRows = this.device(profile, device ?? "");
        const familyRows = this.device(profile, "client:tv");
        const rows = scope === "profile_device" ? deviceRows : scope === "profile_client" ? familyRows : profileRows;
        const rowRevision = (key: string, rowScope = scope): number => this.rowRevisions.get(JSON.stringify([profile, rowScope, rowScope === "profile_device" ? device : undefined, key])) ?? 7;
        if (pathname === "/settings/values" || pathname === "/settings/values/effective") {
            const effective = pathname.endsWith("/effective");
            if (effective && !this.supportsBatchedEffective && url.searchParams.getAll("keys").length > 1) return problem(422, "validation_failed", "Batch not supported");
            const items = url.searchParams.getAll("keys").map(key => {
                const typed = key as SettingsKey;
                const base = { key, scope, profile_id: profile, ...(scope === "profile_device" ? { device_id: device } : {}) };
                if (!effective) return rows.has(typed) ? { ...base, is_set: true, value: rows.get(typed), revision: rowRevision(key) } : { ...base, is_set: false };
                if (typed === TITLE) {
                    const source = profileRows.has(typed) ? "profile" : deviceRows.has(typed) ? "profile_device" : "default";
                    return { key, value: source === "profile" ? profileRows.get(typed) : source === "profile_device" ? deviceRows.get(typed) : this.titleDefault, source, definition_revision: 16,
                        ...(source === "default" ? {} : { scope: source, profile_id: profile, ...(source === "profile_device" ? { device_id: device } : {}), source_context: { profile_id: profile, ...(source === "profile_device" ? { device_id: device } : {}) } }) };
                }
                if (typed === "ui.card_presentation" && familyRows.has(typed) && !deviceRows.has(typed)) return { key, value: familyRows.get(typed), source: "profile_client", definition_revision: this.revision };
                const deviceOverride = !SKIP_BACK.includes(typed) && !SKIP_FORWARD.includes(typed) && deviceRows.has(typed);
                const override = this.overrides.has(typed) || deviceOverride;
                const defaults = fixture("settings_rows_216").definitions;
                const fallback = key === "tv.live_buffer_seconds" ? this.liveBufferDefault : typed === "playback.subtitle_brightness" ? { sdr: 100, hdr: 100, dolbyVision: 100 } : typed === SUBTITLE_SYNC_KEY ? 0 : key === "playback.next_up_enabled" || key === "tv.on_screen_logos" ? true : typed === "playback.auto_skip_recap" || typed === SPOILER_IMAGE_KEY || typed === SPOILER_OVERVIEW_KEY || typed === THEME_MUSIC_ENABLED_KEY || typed === THEME_MUSIC_LOOP_KEY ? false : Array.isArray(defaults) ? defaults.find(def => def.key === key)?.default_value : undefined;
                const value = this.overrides.has(typed) ? this.overrides.get(typed) : deviceOverride ? deviceRows.get(typed) : profileRows.has(typed) ? profileRows.get(typed) : key === "ui.card_presentation" ? { poster_size: "standard", caption: "title_metadata" } : typed === QUALITY_KEY ? "auto" : SKIP_BACK.includes(typed) ? 10 : SKIP_FORWARD.includes(typed) ? 30 : typed === SUBTITLE_MODE_KEY ? "auto" : typed === SHOW_FORCED_KEY || typed === HDR_KEY ? true : key === BUFFERING_MODE_KEY ? "always" : HOME_OPTION_DEFINITIONS.find(def => def.key === key)?.default_value ?? fallback ?? null;
                return { key, value, source: override ? "profile_device" : rows.has(typed) ? "profile" : "default", definition_revision: this.revision,
                    ...(typed === AUDIO_KEY && this.audioSuggestions !== undefined ? { suggested_values: this.audioSuggestions } : {}),
                    ...(this.constrained && typed === AUDIO_KEY ? { constrained: true, requested_value: rows.get(typed) ?? null, permitted_values: [null, "en"] } : {}) };
            });
            return { status: 200, body: { items, revision: this.revision } };
        }
        const key = pathname.slice("/settings/values/".length) as SettingsKey;
        if (!SETTINGS_KEYS.some(known => known === key) && key !== TITLE && key !== SPOILER_IMAGE_KEY && key !== SPOILER_OVERVIEW_KEY && key !== THEME_MUSIC_ENABLED_KEY && key !== THEME_MUSIC_LOOP_KEY && key !== APP_LANGUAGE_KEY && key !== SUBTITLE_LANGUAGE_KEY && key !== "playback.subtitle_fallback_language" && key !== SUBTITLE_MODE_KEY && key !== SHOW_FORCED_KEY) return problem(422, "validation_failed", "Unknown setting");
        if (scope !== "profile" && !(key === "ui.card_presentation" && scope === "profile_client") && !([TITLE, "playback.subtitle_appearance", "playback.subtitle_brightness", SUBTITLE_SYNC_KEY, "ui.card_presentation", AUDIO_KEY, QUALITY_KEY, "playback.max_bitrate_kbps", "playback.auto_play_next", "playback.next_up_prompt_seconds", "playback.next_up_enabled", "playback.intro_skip_mode", "playback.auto_skip_recap", "playback.auto_skip_credits", "tv.on_screen_logos", "tv.live_buffer_seconds", "tv.last_channel", BUFFERING_MODE_KEY, HDR_KEY, THEME_MUSIC_ENABLED_KEY, THEME_MUSIC_LOOP_KEY, APP_LANGUAGE_KEY].includes(key) && scope === "profile_device" && device)) return problem(422, "validation_failed", "Invalid scope");
        if (method === "DELETE") {
            if (!rows.delete(key)) return problem(404, "not_found", "Unset");
            return { status: 204 };
        }
        if (method === "PUT") {
            rows.set(key, storedOrder(body?.value) as SettingValue);
            if (key === TITLE) this.rowRevisions.set(JSON.stringify([profile, scope, scope === "profile_device" ? device : undefined, key]), rowRevision(key) + 1);
        }
        return rows.has(key) ? { status: 200, body: { key, scope, profile_id: profile, ...(scope === "profile_device" ? { device_id: device } : {}), value: rows.get(key), revision: rowRevision(key) } } : problem(404, "not_found", "Unset");
    }
}
