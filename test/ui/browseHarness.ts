// Browser entry for the browse screen tests: signs in through the real session core and
// device-code flow, selects a profile through the real Profiles, then mounts the real browse
// screens. Requests go to the fake Silo (with FakeCatalog) the Node test serves through routes.
// Like the profile screens, an authority change puts a successor screen in the shared root.

import type { ConnectedServer } from "../../src/session/core.ts";
import { connect } from "../../src/session/core.ts";
import type { AudiobookPlayRequest } from "../../src/player/audiobookController.ts";
import { type Browse, mountBrowse, type PlayRequest } from "../../src/ui/browse.ts";
import { browseCache, clearBrowseCache } from "../../src/session/browseCache.ts";
import { operations } from "../../src/api/operations.ts";
import type { ThemeAudioOutput } from "../../src/ui/themeMusic.ts";
import type { SettingValue, SettingsKey } from "../../src/contracts/v2/settings.ts";
import { ExperimentalFeatures, type ExperimentalFeature } from "../../src/session/experimentalFeatures.ts";
import { appLanguageCacheKey } from "../../src/ui/appLanguagePreferences.ts";
import { storeBranding } from "../../src/ui/brandingCache.ts";
import { useArtworkFetch } from "../../src/ui/artworkFetch.ts";
import { DiagnosticsCollector } from "../../src/diagnostics.ts";
import { FakeKeyManager, MemoryPublicStorage } from "../native/support/keyManager.ts";

export interface BrowseHarness {
    loginPhase: string;
    readonly plays: PlayRequest[];
    readonly audiobookPlays: AudiobookPlayRequest[];
    /** Theme audio as heard, in order: `grant <url>`, `play`, `pause`, `teardown`, and `player` when a video request opens. */
    readonly themeEvents: string[];
    /** Whether browse's container was still in the root when onChooseProfile ran. */
    readonly chooseProfileCalls: boolean[];
    signOutCalls: number;
    /** Returns from the screen Switch Server opened over browse, once `onSwitchServer` has run. */
    coverBack: (() => void) | undefined;
    /** Offers Switch Server in the profile menu on the next mount. */
    offerSwitchServer: boolean;
    /** Offers Add Profile in the profile menu on the next mount. */
    offerAddProfile: boolean;
    /** Offers audiobook playback on the next mount (defaults to true). */
    offerAudiobookPlayback: boolean;
    /** Mounts with `allowAudiobooks`, as only tests of the hidden audiobook code do (defaults to false, as the app). */
    allowAudiobooks: boolean;
    lastKeyPrevented: boolean | undefined;
    connect(): Promise<void>;
    selectProfile(id: string, pin?: string): Promise<string>;
    mount(offerSignOut?: boolean): void;
    readonly sessionCall: ConnectedServer["session"]["call"];
    openItem(id: string, title?: string): void;
    resume(): void;
    destroy(): void;
    clearResponseCache(): void;
    /** Keeps a language choice for the selected profile, as an earlier launch's answer left it ("" is Match Device). */
    seedAppLanguage(choice: string): void;
    /** Keeps a branding answer naming this server, as an earlier launch's branding read left it. */
    seedServerName(name: string): void;
    /** Adds a second saved account on the active server in the directory, as multi-account sign-in does. */
    seedAdditionalAccount(username: string): void;
    /** Overrides the cached profile count/limit on the active saved account before opening the profile menu. */
    setCachedProfileCount(count: number, maxProfiles?: number): void;
    /** Seeds a playback snapshot and event into the shared Diagnostics collector. */
    seedDiagnostics(): void;
    /** Enqueues a player device setting write through browse's shared PlayerSettingsFlusher (#810). */
    enqueuePlayerSetting(key: SettingsKey, value: SettingValue): void;
    /** Returns keys currently held on this TV by browse's shared PlayerSettingsFlusher (#810). */
    heldPlayerSettings(): readonly SettingsKey[];
    /** Monotonic count of PlayerSettingsFlusher state notifications (incremented after drain schedules retries). */
    playerSettingsNotificationCount(): number;
    cacheOffline(route?: "home" | "for_you" | "movie:m0004"): boolean;
    cachedSeries(id: string): { item: boolean; seasons: boolean };
    failPublicStorage(read: boolean, write: boolean): void;
    /** Turns a device experimental feature on before mount, as Settings does. */
    setExperimental(feature: ExperimentalFeature, enabled: boolean): void;
    hasImageCapabilityCache(): boolean;
    /** As the profile screens do on Switch profile: clear the profile, which ends browse's authority. */
    clearProfile(): void;
    logout(): Promise<void>;
    /** Installs the page's fetch for artwork reads, as the app's start does, so Performance Mode can downscale card art. */
    useArtworkFetch(): void;
}

declare global {
    interface Window {
        browseHarness: BrowseHarness;
        retainedNavigation: Element | null;
    }
}

// The fake KeyManager defers its save callback with Node's setImmediate.
if (typeof setImmediate === "undefined") {
    Object.defineProperty(globalThis, "setImmediate", {
        value: (fn: () => void) => {
            void Promise.resolve().then(fn);
        },
    });
}

const root = document.getElementById("root");
if (root === null) {
    throw new Error("missing #root");
}
let server: ConnectedServer | undefined;
let profileName: string | undefined;
let browse: Browse | undefined;
let playerSettingsNotifications = 0;
let stopPlayerSettingsWatch: (() => void) | undefined;
let diagnostics: DiagnosticsCollector | undefined;
const publicStorage = new MemoryPublicStorage();

function connected(): ConnectedServer {
    if (server === undefined) {
        throw new Error("not connected");
    }
    return server;
}

const themeEvents: string[] = [];
function recordingTheme(url: string): ThemeAudioOutput {
    themeEvents.push(`grant ${url}`);
    let playing = false;
    return {
        volume: 0, loops: false,
        get playing() { return playing; },
        onEnded: undefined, onFailed: undefined, onProgress: undefined,
        play() { playing = true; themeEvents.push("play"); },
        pause() { playing = false; themeEvents.push("pause"); },
        tearDown() { playing = false; themeEvents.push("teardown"); },
    };
}

const harness: BrowseHarness = {
    loginPhase: "none",
    plays: [],
    audiobookPlays: [],
    themeEvents,
    chooseProfileCalls: [],
    signOutCalls: 0,
    coverBack: undefined,
    offerSwitchServer: false,
    offerAddProfile: false,
    offerAudiobookPlayback: true,
    allowAudiobooks: false,
    lastKeyPrevented: undefined,
    async connect() {
        const result = await connect("https://silo.example.test", {
            fetch: (url, init) => window.fetch(url, init),
            publicStorage,
            keyManager: new FakeKeyManager(),
            randomBytes: (bytes) => {
                bytes.set(crypto.getRandomValues(new Uint8Array(bytes.length)));
            },
            deviceName: "Living room TV",
            devicePlatform: "tizen",
        });
        if (result.status !== "connected") {
            throw new Error(`connect: ${result.status}`);
        }
        server = result;
        result.session.onAuthorityChange((change) => {
            // The profile screens take the root back when the profile changes.
            if (change.reason !== "profile_selected" && document.getElementById("successor") === null) {
                const successor = document.createElement("div");
                successor.id = "successor";
                successor.textContent = "Who's watching?";
                root.appendChild(successor);
            }
        });
        const login = result.createDeviceLogin();
        login.subscribe((state) => {
            harness.loginPhase = state.phase;
        });
        login.start();
    },
    async selectProfile(id, pin) {
        const profiles = connected().profiles;
        const profile = (await profiles.list()).find((candidate) => candidate.id === id);
        if (profile === undefined) {
            throw new Error(`no profile ${id}`);
        }
        profileName = profile.name;
        const selection = profiles.select(profile);
        if (selection.status === "selected") {
            return "selected";
        }
        return (await profiles.verifyPin(id, pin ?? "")).status;
    },
    get sessionCall() { return connected().session.call; },
    mount(offerSignOut = false) {
        document.getElementById("successor")?.remove();
        diagnostics ??= new DiagnosticsCollector({ appVersion: APP_VERSION, tvModel: "Samsung TV", serverVersion: connected().server.serverVersion });
        browse = mountBrowse(root, {
            server: connected(),
            diagnostics,
            ...(profileName === undefined ? {} : { profileName }),
            publicStorage,
            themeOutput: grant => recordingTheme(grant.url),
            ...(harness.allowAudiobooks ? { allowAudiobooks: true } : {}),
            onPlay: (request) => {
                themeEvents.push("player");
                harness.plays.push(request);
            },
            ...(harness.offerAudiobookPlayback ? {
                onPlayAudiobook: (request: AudiobookPlayRequest) => {
                    themeEvents.push("audiobook-player");
                    harness.audiobookPlays.push(request);
                },
            } : {}),
            onChooseProfile: () => {
                harness.chooseProfileCalls.push(root.querySelector(".browse") !== null);
            },
            ...(offerSignOut ? { onSignOut: () => { harness.signOutCalls++; } } : {}),
            ...(harness.offerSwitchServer ? { onSwitchServer: (back: () => void) => { harness.coverBack = back; } } : {}),
            ...(harness.offerAddProfile ? { onAddProfile: (back: () => void) => { harness.coverBack = back; } } : {}),
        });
        stopPlayerSettingsWatch?.();
        playerSettingsNotifications = 0;
        stopPlayerSettingsWatch = browse.playerSettings().subscribe(() => { playerSettingsNotifications += 1; });
    },
    openItem(id, title = id) {
        browse?.open({ kind: "item", id, title });
    },
    resume() {
        browse?.resumeAfterPlayback();
    },
    destroy() {
        stopPlayerSettingsWatch?.();
        stopPlayerSettingsWatch = undefined;
        browse?.destroy();
    },
    clearResponseCache() { clearBrowseCache(publicStorage); },
    seedAppLanguage(choice) {
        const profileId = connected().session.activeProfile?.id;
        if (profileId === undefined) throw new Error("missing active profile");
        publicStorage.setItem(appLanguageCacheKey(connected().server.serverId, profileId), choice);
    },
    seedServerName(name) {
        storeBranding(publicStorage, connected().session.http.base.baseUrl, { serverName: name, markUrl: undefined, accentColor: undefined });
    },
    seedAdditionalAccount(username) {
        const current = connected();
        current.accounts.directory.add(current.server.http.base.baseUrl, current.server.serverId, `extra-${username}`, username);
    },
    setCachedProfileCount(count, maxProfiles) {
        const current = connected();
        const id = current.accounts.localAccountId;
        if (id !== undefined) current.accounts.directory.update(id, { profileCount: count, maxProfiles });
    },
    seedDiagnostics() {
        diagnostics ??= new DiagnosticsCollector({ appVersion: APP_VERSION, tvModel: "Samsung TV" });
        diagnostics.recordPlaybackStats(
            {
                nowPlaying: [],
                playback: [
                    { label: "Playback", value: "Remuxed · MKV" },
                    { label: "Video", value: "HEVC · 3840×2160 · 23.976 fps" },
                ],
                stream: [{ label: "Playback status", value: "Playing" }],
                engine: [{ label: "Delivery", value: "Server Remux HLS" }, { label: "Source", value: "silo.example.test" }],
            },
            {
                hdrEnabled: true,
                routeFallbacks: 2,
                avplayError: "PLAYER_ERROR_NOT_SUPPORTED_FORMAT",
            },
        );
        diagnostics.recordEvent("app", "seeded test event");
    },
    enqueuePlayerSetting(key, value) {
        browse?.playerSettings().enqueue(key, value, "profile_device");
    },
    heldPlayerSettings() {
        return browse?.playerSettings().heldKeys ?? [];
    },
    playerSettingsNotificationCount() {
        return playerSettingsNotifications;
    },
    cachedSeries(id) {
        const cache = connected().session.browseCache!;
        return { item: cache.peek(operations.getCatalogItem(id)) !== undefined, seasons: cache.peek(operations.listSeriesSeasons(id)) !== undefined };
    },
    cacheOffline(route = "home") {
        const server = connected();
        const session = server.session;
        if (session.activeProfile === undefined) throw new Error("missing active profile");
        const cache = browseCache(publicStorage, [server.server.serverId, session.account?.id ?? "", session.activeProfile.id], session.authoritySignal);
        const specs = route === "home" ? [operations.listHomeSections(), operations.listUserLibraries(), operations.hiddenLibraries()]
            : route === "for_you" ? [operations.recommendations()]
            : [operations.getCatalogItem(route), operations.listSeriesSeasons(route)];
        return specs.some(spec => cache.isOffline(spec));
    },
    failPublicStorage(read, write) {
        publicStorage.failGet = read;
        publicStorage.failSet = write;
    },
    setExperimental(feature, enabled) {
        new ExperimentalFeatures(publicStorage).setEnabled(feature, enabled);
    },
    hasImageCapabilityCache() {
        return publicStorage.getItem(`silo.imageCapability:${connected().server.serverId}`) !== null;
    },
    clearProfile() {
        connected().profiles.clear();
    },
    async logout() {
        await connected().session.logout();
    },
    useArtworkFetch() {
        useArtworkFetch((url, init) => window.fetch(url, init));
    },
};

window.addEventListener("keydown", (event) => {
    harness.lastKeyPrevented = event.defaultPrevented;
});
window.browseHarness = harness;
