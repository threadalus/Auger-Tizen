import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import type { RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import type { PlaybackDefaults } from "../contracts/v2/playback.ts";
import { AUTO_NEXT_KEY, BITRATE_KEY, HDR_KEY, NEXT_UP_ENABLED_KEY, NEXT_UP_KEY, profileSettings, QUALITY_KEY, SEEK_BACK_KEY, SEEK_FORWARD_KEY, SEEK_KEYS, type SettingsKey, type SettingValue } from "../contracts/v2/settings.ts";
import { BUFFERING_MODE_KEY, CREDITS_SKIP_KEY, INTRO_SKIP_KEY, RECAP_SKIP_KEY } from "../contracts/v2/settingsRows.ts";
import type { BufferingQualityMode } from "./bufferingQuality.ts";
import type { PlayerSettingsFlusher } from "./playerSettingsFlusher.ts";

/** What a playback start reads from the settings API before it asks for a plan: Apple's `PlayerSettings.refreshFromServer`. */
export interface StartupSettings {
    readonly promptSeconds: number;
    /** Older servers always show Up Next. A failed read on a newer server cannot authorize Auto-play. */
    readonly nextUpEnabled: boolean | undefined;
    readonly introMode: "never" | "ask" | "always";
    readonly skipRecap: boolean;
    readonly skipCredits: boolean;
    readonly bufferingMode: BufferingQualityMode;
    readonly autoNextSupported: boolean;
    /** The server's answer; undefined when it was not read. */
    readonly autoNext: boolean | undefined;
    readonly hdrEnabled: boolean;
    readonly seekIntervals: { readonly backward: number; readonly forward: number };
    /** A channel can still play its scheduled file if the Server lacks playback defaults. */
    readonly qualityPreference: string | undefined;
    readonly bandwidthCapKbps: number | undefined;
}

type Call = <T>(spec: RequestSpec<T>) => Promise<T>;

/** What the server offers this profile. A server without the settings API, or one that refuses it, offers nothing. */
async function offeredSettings(call: Call): Promise<{ readonly answered: boolean; readonly batched: boolean; readonly required: boolean; readonly keys: readonly SettingsKey[] }> {
    let capability;
    try {
        capability = await call(operations.settingsCapabilities());
    } catch (error) {
        if (error instanceof ApiError && [403, 404, 501].includes(error.status ?? 0)) return { answered: false, batched: true, required: false, keys: [] };
        throw error;
    }
    const batched = capability.supportsBatchedEffective;
    if (capability.apiVersion !== 1 || capability.state !== "available" || !capability.allowed || !capability.scopes.includes("profile")) return { answered: true, batched, required: false, keys: [] };
    // Seek intervals came with revision 9; before it every setting is optional.
    const required = capability.manifestRevision >= 9;
    try {
        const contract = await call(operations.settingsContract());
        if (contract.apiVersion !== 1 || contract.revision < capability.manifestRevision) throw new Error("Settings contract changed");
        return { answered: true, batched, required, keys: profileSettings(contract, capability).map(def => def.key) };
    } catch (error) {
        if (required) throw error;
        return { answered: false, batched, required, keys: [] };
    }
}

/**
 * Reads every startup setting, all values at once and each on its own request, so one that fails keeps its default and leaves the rest.
 * `complete` is false when any did. Undefined when the settings a start cannot do without are unreadable; a failed read of the
 * playback defaults throws except on a scheduled channel. `bufferingMode` stands where the server has no answer.
 */
export async function readStartupSettings(call: Call, bufferingMode: BufferingQualityMode, scheduled = false): Promise<{ readonly settings: StartupSettings; readonly complete: boolean } | undefined> {
    let offered;
    try {
        offered = await offeredSettings(call);
    } catch {
        return undefined;
    }
    const { batched, keys } = offered;
    let complete = offered.answered;
    const optional = async (key: SettingsKey): Promise<SettingValue | undefined> => {
        if (!keys.includes(key)) return undefined;
        try {
            return (await call(operations.effectiveSettings([key]))).get(key)?.value;
        } catch {
            complete = false;
            return undefined;
        }
    };
    const readSeek = async (): Promise<StartupSettings["seekIntervals"]> => {
        if (!SEEK_KEYS.every(key => keys.includes(key))) return { backward: 10, forward: 10 };
        const values = new Map((await Promise.all((batched ? [SEEK_KEYS] : SEEK_KEYS.map(key => [key])).map(group => call(operations.effectiveSettings(group))))).flatMap(map => [...map]));
        const backward = values.get(SEEK_BACK_KEY)?.value;
        const forward = values.get(SEEK_FORWARD_KEY)?.value;
        if (typeof backward !== "number" || typeof forward !== "number") throw new Error("Missing seek intervals");
        return { backward, forward };
    };
    const readDefaults = async (): Promise<PlaybackDefaults> => {
        if (batched) return call(operations.playbackDefaults());
        const [quality, cap] = await Promise.all([call(operations.playbackDefaults([QUALITY_KEY])), call(operations.playbackDefaults([BITRATE_KEY]))]);
        return { qualityPreference: quality.qualityPreference, bandwidthCapKbps: cap.bandwidthCapKbps };
    };
    const [[seek, defaults], promptSeconds, nextUpEnabled, introMode, skipRecap, skipCredits, mode, autoNext, hdr] = await Promise.all([
        Promise.allSettled([readSeek(), readDefaults()]),
        optional(NEXT_UP_KEY), optional(NEXT_UP_ENABLED_KEY), optional(INTRO_SKIP_KEY), optional(RECAP_SKIP_KEY), optional(CREDITS_SKIP_KEY), optional(BUFFERING_MODE_KEY), optional(AUTO_NEXT_KEY), optional(HDR_KEY),
    ]);
    if (seek.status === "rejected") {
        if (offered.required) return undefined;
        complete = false;
    }
    if (defaults.status === "rejected" && !scheduled) throw defaults.reason;
    const playback = defaults.status === "fulfilled" ? defaults.value : undefined;
    return {
        complete: complete && playback !== undefined,
        settings: {
            promptSeconds: typeof promptSeconds === "number" ? promptSeconds : 30,
            nextUpEnabled: !keys.includes(NEXT_UP_ENABLED_KEY) ? true : typeof nextUpEnabled === "boolean" ? nextUpEnabled : undefined,
            introMode: introMode === "never" || introMode === "always" ? introMode : "ask",
            skipRecap: skipRecap === true,
            skipCredits: skipCredits === true,
            bufferingMode: mode === "never" || mode === "ask" || mode === "always" ? mode : bufferingMode,
            autoNextSupported: keys.includes(AUTO_NEXT_KEY),
            autoNext: typeof autoNext === "boolean" ? autoNext : undefined,
            // Apple's default is on. A failed read of an offered HDR key forces it off.
            hdrEnabled: !keys.includes(HDR_KEY) || hdr === true,
            seekIntervals: seek.status === "fulfilled" ? seek.value : { backward: 10, forward: 10 },
            qualityPreference: playback?.qualityPreference,
            bandwidthCapKbps: playback?.bandwidthCapKbps,
        },
    };
}

/** `hdrEnabled` alone, for a start that needs no other setting. An unreadable setting is off. */
export async function readHdrEnabled(call: Call): Promise<boolean> {
    try {
        const { keys } = await offeredSettings(call);
        return !keys.includes(HDR_KEY) || (await call(operations.effectiveSettings([HDR_KEY]))).get(HDR_KEY)?.value === true;
    } catch {
        return false;
    }
}

/** `PlayerSettings.startupRefreshFreshnessWindow` (silo-apple e7a40904): a repeat Play within 5 minutes reuses the last full read. */
export const STARTUP_SETTINGS_FRESH_MS = 300_000;

/**
 * `PlayerSettings.refreshFromServerIfStale` (silo-apple e7a40904): the last startup read whose every request answered, for one scope.
 * A read that starts retires it until it completes, only the newest read may store, and any player setting this TV queues, writes or
 * commits retires it, so a Play never reuses values a local change has outdated.
 */
export class StartupSettingsCache {
    private readonly clock: Clock;
    private readonly scope: () => string;
    private readonly flusher: PlayerSettingsFlusher;
    private readonly stops: readonly (() => void)[];
    private entry: { readonly scope: string; readonly at: number; readonly settings: StartupSettings } | undefined;
    private generation = 0;

    constructor(clock: Clock, scope: () => string, flusher: PlayerSettingsFlusher) {
        this.clock = clock;
        this.scope = scope;
        this.flusher = flusher;
        this.stops = [flusher.subscribe(() => this.clear()), flusher.onCommit(() => this.clear())];
    }

    /** The cached read when it belongs to the active scope, is younger than the window, and no local write is owed. */
    fresh(): StartupSettings | undefined {
        const entry = this.entry;
        if (entry === undefined || entry.scope !== this.scope() || this.flusher.hasPendingWrites) return undefined;
        // A clock that moved back cannot vouch for the read's age.
        const age = this.clock.now() - entry.at;
        return age >= 0 && age < STARTUP_SETTINGS_FRESH_MS ? entry.settings : undefined;
    }

    /** A full read starts: the stamp is retired until it completes. Returns the token `store` needs. */
    begin(): { readonly generation: number; readonly scope: string } {
        this.entry = undefined;
        return { generation: ++this.generation, scope: this.scope() };
    }

    /** Keeps a read every request of which answered, unless a newer read began or the scope changed meanwhile. */
    store(token: { readonly generation: number; readonly scope: string }, settings: StartupSettings): void {
        if (token.generation !== this.generation || token.scope === "" || token.scope !== this.scope() || this.flusher.hasPendingWrites) return;
        this.entry = { scope: token.scope, at: this.clock.now(), settings };
    }

    clear(): void {
        this.generation++;
        this.entry = undefined;
    }

    destroy(): void {
        for (const stop of this.stops) stop();
        this.entry = undefined;
    }
}
