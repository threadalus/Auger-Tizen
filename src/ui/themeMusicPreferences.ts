// Whether title pages play local theme music (`ui.theme_music_enabled`) and whether it repeats
// (`ui.theme_music_loop`), following silo-apple Networking/ThemeMusicPreferences.swift. Both default to off.
// The server resolves each key for this device (profile_device, then profile, then default); the mode writes
// this TV's profile_device value, which wins over a profile value, so a change always takes effect here.
// Nothing is cached: music plays only for an answer read from the server for this profile.
import { ApiError } from "../api/errors.ts";
import type { RequestSpec } from "../api/http.ts";
import { settingsOperations } from "../api/settingsOperations.ts";
import { THEME_MUSIC_ENABLED_KEY, THEME_MUSIC_LOOP_KEY, type SettingsCapabilities } from "../contracts/v2/settings.ts";
import type { NativeSession } from "../session/session.ts";
import { readSettingsCapability } from "./presentationSettings.ts";

/** Settings manifest revision that introduced both keys (SettingKeyRevisions.swift). */
export const THEME_MUSIC_INTRODUCED_IN = 11;
const KEYS = [THEME_MUSIC_ENABLED_KEY, THEME_MUSIC_LOOP_KEY] as const;
export type ThemeMusicMode = "off" | "once" | "loop";

export interface ThemeMusicSetting {
    readonly enabled: boolean;
    readonly loop: boolean;
}

const OFF: ThemeMusicSetting = { enabled: false, loop: false };

export function themeMusicSettingsSupported(capability: SettingsCapabilities | undefined): boolean {
    if (capability === undefined) return false;
    return capability.apiVersion === 1
        && capability.state === "available"
        && capability.allowed
        && capability.scopes.includes("profile_device")
        && capability.supportsBatchedEffective
        && capability.manifestRevision >= THEME_MUSIC_INTRODUCED_IN;
}

function writeFailure(error: unknown): string {
    if (error instanceof ApiError && (error.failure.kind === "network" || error.failure.kind === "timeout")) return "Couldn't save the theme music setting. Check the connection and try again.";
    if (error instanceof ApiError && (error.status === 404 || error.status === 501 || error.problemId === "unknown_setting" || error.problemId === "server_upgrade_required" || error.problemId === "scope_not_allowed")) return "This server can't save the theme music setting.";
    return "The server didn't save the theme music setting. Try again.";
}

export class ThemeMusicPreferences {
    private readonly session: NativeSession;
    private readonly listeners = new Set<() => void>();
    private readonly onVisible: () => void;
    private readonly controller = new AbortController();
    private shown: ThemeMusicSetting = OFF;
    /** The last answer the server confirmed; a failed write rolls back to it. */
    private confirmed: ThemeMusicSetting | undefined;
    private errorMessage: string | undefined;
    private published = "";
    private refreshSequence = 0;
    private pendingWrites = 0;
    private writeChain: Promise<void> = Promise.resolve();

    constructor(session: NativeSession) {
        this.session = session;
        this.onVisible = () => {
            if (typeof document === "undefined" || document.hidden || this.controller.signal.aborted) return;
            void this.refresh();
        };
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisible);
    }

    /** Whether title pages may play theme music right now. */
    get playsThemeMusic(): boolean { return this.confirmed !== undefined && this.shown.enabled; }
    get loops(): boolean { return this.confirmed !== undefined && this.shown.loop; }
    get mode(): ThemeMusicMode { return !this.playsThemeMusic ? "off" : this.loops ? "loop" : "once"; }
    get isOffered(): boolean { return this.confirmed !== undefined; }
    get error(): string | undefined { return this.errorMessage; }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    stop(): void {
        this.controller.abort();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisible);
        this.listeners.clear();
    }

    /** Reads the server's answer for this profile and TV. Called at launch, on return to the foreground and when settings open. */
    async refresh(): Promise<void> {
        if (this.controller.signal.aborted) return;
        const sequence = ++this.refreshSequence;
        const current = (): boolean => !this.controller.signal.aborted && sequence === this.refreshSequence && this.pendingWrites === 0;
        try {
            const capability = await readSettingsCapability(spec => this.call(spec));
            if (!current()) return;
            if (!themeMusicSettingsSupported(capability)) {
                this.adopt(undefined);
                return;
            }
            await this.read(sequence);
        } catch (error) {
            // An unreachable server keeps the last answer for this profile; nothing new to read.
            if (error instanceof ApiError && error.aborted) return;
        }
    }

    setMode(mode: ThemeMusicMode): void {
        const next = { enabled: mode !== "off", loop: mode === "loop" };
        if (!this.isOffered || this.controller.signal.aborted || (this.shown.enabled === next.enabled && this.shown.loop === next.loop)) return;
        this.shown = next;
        this.errorMessage = undefined;
        this.pendingWrites++;
        this.writeChain = this.writeChain.then(() => this.perform(next));
        this.publish();
    }

    /** Resolves once every queued write, and the read-back after them, has finished. For tests. */
    async waitForPendingWrites(): Promise<void> {
        let awaited: Promise<void>;
        do {
            awaited = this.writeChain;
            await awaited;
        } while (this.writeChain !== awaited);
    }

    private async perform(next: ThemeMusicSetting): Promise<void> {
        if (this.controller.signal.aborted) return;
        let failure: string | undefined;
        try {
            // Pin both flags, even when the profile currently supplies the desired loop value.
            await this.call(settingsOperations.putSetting(THEME_MUSIC_ENABLED_KEY, next.enabled, "profile_device"), false);
            if (this.controller.signal.aborted) return;
            this.confirmed = { ...this.confirmed ?? OFF, enabled: next.enabled };
            await this.call(settingsOperations.putSetting(THEME_MUSIC_LOOP_KEY, next.loop, "profile_device"), false);
            this.confirmed = next;
        } catch (error) {
            failure = writeFailure(error);
        }
        this.pendingWrites--;
        if (this.controller.signal.aborted || this.pendingWrites > 0) return;
        if (failure !== undefined) {
            this.shown = this.confirmed ?? OFF;
            this.errorMessage = failure;
            this.publish();
        }
        await this.read(++this.refreshSequence, failure === undefined ? undefined : next);
    }

    private async read(sequence: number, failed?: ThemeMusicSetting): Promise<void> {
        try {
            const effective = await this.call(settingsOperations.effectiveSettings(KEYS));
            if (this.controller.signal.aborted || sequence !== this.refreshSequence || this.pendingWrites > 0) return;
            const enabled = effective.get(THEME_MUSIC_ENABLED_KEY)?.value === true;
            const loop = effective.get(THEME_MUSIC_LOOP_KEY)?.value === true;
            this.adopt({ enabled, loop }, failed !== undefined && (failed.enabled !== enabled || failed.loop !== loop));
        } catch { /* Keep the last confirmed flags and any save error when read-back fails. */ }
    }

    private adopt(value: ThemeMusicSetting | undefined, keepError = false): void {
        this.confirmed = value;
        this.shown = value ?? OFF;
        if (!keepError) this.errorMessage = undefined;
        this.publish();
    }

    private call<T>(spec: RequestSpec<T>, replayAfterRefresh = true): Promise<T> {
        return this.session.call({ ...spec, profileScoped: true, replayAfterRefresh, signal: this.controller.signal });
    }

    private publish(): void {
        const snapshot = JSON.stringify({ shown: this.shown, offered: this.isOffered, plays: this.playsThemeMusic, loops: this.loops, error: this.errorMessage });
        if (snapshot === this.published) return;
        this.published = snapshot;
        for (const listener of this.listeners) listener();
    }
}
