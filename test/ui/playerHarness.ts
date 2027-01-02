// Browser entry for the player screen tests: mounts the real screen over stub controls, so the
// test sets each playback view and sees which commands the remote keys send. No AVPlay or server.

import type { SeekThumbnail } from "../../src/contracts/v2/trickplay.ts";
import { decodeWatchCompanion, decodeWatchCompanionCapability, decodeWatchCompanionEarlier, decodeWatchDialogueLines, decodeWatchRecapReceipt } from "../../src/contracts/v2/watchCompanion.ts";
import { setAppLanguage } from "../../src/i18n/language.ts";
import { registerCatalog } from "../../src/i18n/translate.ts";
import type { PlaybackView, PlayerControls } from "../../src/player/controller.ts";
import { loadSheetImage } from "../../src/player/seekThumbnails.ts";
import { systemClock } from "../../src/api/clock.ts";
import type { WatchCompanionPlayback } from "../../src/player/watchCompanion.ts";
import type { AuthorizedSpec, NativeSession } from "../../src/session/session.ts";
import { mountPlayerScreen, type PlayerScreen } from "../../src/player/playerScreen.ts";

/** What the scripted server answers Watch Companion with, as wire bodies. `hold` keeps the recap reads unanswered. */
export interface CompanionScript {
    readonly playback?: Partial<WatchCompanionPlayback>;
    readonly recaps?: boolean;
    readonly read?: Readonly<Record<string, unknown>>;
    readonly recap?: Readonly<Record<string, unknown>>;
    readonly earlier?: Readonly<Record<string, unknown>>;
    readonly lines?: Readonly<Record<string, unknown>>;
    readonly hold?: boolean;
    /** The recaps as written, for a read that asks for the original. */
    readonly original?: Readonly<Record<string, unknown>>;
}

export interface PlayerHarness {
    readonly commands: string[];
    /** What `dismissBufferingPill` answers: true while a buffering pill is up. */
    dismissesBufferingPill: boolean;
    readonly skipPillShown: boolean;
    /** Whether the profile shows title art. */
    titleArt: boolean;
    /** How many times the screen asked the controller to send its view again for a late language. */
    readonly refreshes: number;
    show(view: PlaybackView): void;
    /** Starts a playback Watch Companion reads for, or changes what its server answers from now on. */
    companion(script: CompanionScript): void;
    /** The Watch Companion requests so far. */
    readonly companionRequests: readonly string[];
    setThumbnail(provider: ((seconds: number, source?: string) => Promise<SeekThumbnail | undefined>) | undefined): void;
    /** The shown language; a catalog registers as the packaged file does, so a screen already up redraws. */
    setLanguage(tag: string, catalog?: Readonly<Record<string, string>>): void;
    destroy(): void;
}

declare global {
    interface Window {
        player: PlayerHarness;
    }
}

const root = document.getElementById("root");
if (root === null) {
    throw new Error("missing #root");
}
// Stands for a screen another owner put in the same root; the player must leave it alone.
const sibling = document.createElement("div");
sibling.id = "sibling";
root.appendChild(sibling);

const commands: string[] = [];
let dismissesBufferingPill = false;
let skipPillShown = false;
let refreshes = 0;
let listener: ((view: PlaybackView) => void) | undefined;
let thumbnailProvider: ((seconds: number, source?: string) => Promise<SeekThumbnail | undefined>) | undefined;
let companionScript: CompanionScript | undefined;
let companionPlayback: WatchCompanionPlayback | undefined;
const companionRequests: string[] = [];
const companionHeld: (() => void)[] = [];
const companionSession = {
    authorityGeneration: 0,
    async call(spec: AuthorizedSpec<unknown>) {
        const [path = "", query = ""] = spec.path.split("?");
        companionRequests.push(`${spec.method} ${spec.path}`);
        if (path.startsWith("/capabilities/")) return decodeWatchCompanionCapability({ state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: companionScript?.recaps !== false });
        if (path.endsWith("/recaps")) return decodeWatchRecapReceipt(companionScript?.recap ?? { state: "preparing" }, 202, 3);
        if (path.endsWith("/earlier")) return decodeWatchCompanionEarlier(companionScript?.earlier ?? { items: [] });
        if (path.endsWith("/lines")) return decodeWatchDialogueLines(companionScript?.lines ?? { state: "ready", lines: [], fallback: false });
        if (companionScript?.hold === true) await new Promise<void>(resolve => companionHeld.push(resolve));
        const { so_far, ...read } = { ...companionScript?.read, ...(query.includes("original=true") ? companionScript?.original : {}) } as Record<string, unknown>;
        return decodeWatchCompanion({ chip_hidden: false, earlier_available: false, previously: { state: "not_started" }, last_season: { state: "empty" }, ...read, ...(query.includes("at=") ? { so_far } : {}) });
    },
    onAuthorityChange: () => () => {},
} as unknown as NativeSession;
let lastView: PlaybackView | undefined;
const controls: PlayerControls = {
    setVideo: (kind, value) => commands.push(`setVideo ${kind} ${value}`),
    toggleAutoNext: () => commands.push("toggleAutoNext"),
    retryChapters: () => commands.push("retryChapters"),
    renewChapterPictures: () => {},
    subscribe(next) {
        listener = next;
        next({ phase: "loading", title: "The Movie" });
        return () => {
            listener = undefined;
        };
    },
    togglePause: () => commands.push("togglePause"),
    setPaused: (paused) => commands.push(`setPaused ${paused}`),
    companionPlayback: () => companionPlayback,
    reportCompanionProgress: async () => companionPlayback?.positionSeconds,
    pauseForCompanion: () => commands.push("pauseForCompanion"),
    resumeAfterCompanion: () => commands.push("resumeAfterCompanion"),
    setSleepTimer: (minutes) => commands.push(`setSleepTimer ${minutes}`),
    seekBy: (seconds) => commands.push(`seekBy ${seconds}`),
    seekToSeconds: (seconds) => commands.push(`seekToSeconds ${seconds}`),
    skipCredits: (seconds) => commands.push(`skipCredits ${seconds}`),
    back: () => commands.push("back"),
    background: () => {
        commands.push("background");
        listener?.({ phase: "error", title: "The Movie", error: { kind: "backgrounded" } });
    },
    suspend: () => commands.push("suspend"),
    restore: () => commands.push("restore"),
    dismissError: () => commands.push("dismissError"),
    selectAudio: (id) => commands.push(`selectAudio ${id}`),
    selectSubtitle: (id) => commands.push(`selectSubtitle ${id ?? "off"}`),
    selectQuality: (id) => commands.push(`selectQuality ${id}`),
    retryTrackInfo: () => commands.push("retryTrackInfo"),
    retrySettings: () => commands.push("retrySettings"),
    retryCompletion: () => commands.push("retryCompletion"),
    loadEpisodeRow() {},
    playNext: request => commands.push(request === undefined ? "playNext" : `playNext ${request.contentId} ${request.fileId}`),
    showUpNext: () => commands.push("showUpNext"),
    cancelAutoplay: () => commands.push("cancelAutoplay"),
    stopShuffling: () => commands.push("stopShuffling"),
    pickAnother: () => commands.push("pickAnother"),
    keepWatching: () => commands.push("keepWatching"),
    startSubtitleAI: language => commands.push(`startSubtitleAI ${language}`),
    subtitleAIAction: action => commands.push(`subtitleAIAction ${action}`),
    selectAIResult: id => commands.push(`selectAIResult ${id}`),
    syncSubtitle: key => commands.push(`syncSubtitle ${key}`),
    resetSubtitleTiming: key => commands.push(`resetSubtitleTiming ${key}`),
    selectSecondarySubtitle: id => commands.push(`selectSecondarySubtitle ${id ?? "off"}`),
    subtitleTool: action => commands.push(`subtitleTool ${JSON.stringify(action)}`),
    seekThumbnail: async (seconds, signal, source) => {
        const tile = await thumbnailProvider?.(seconds, source);
        return tile && { ...tile, image: await loadSheetImage(tile, systemClock, signal) };
    },
    selectBufferingPrimary: () => commands.push("selectBufferingPrimary"),
    selectBufferingKeep: () => commands.push("selectBufferingKeep"),
    dismissBufferingPill: () => {
        commands.push("dismissBufferingPill");
        return dismissesBufferingPill;
    },
    // Not a command: it follows every render, and the tests that list commands have no use for it.
    setSkipPillShown: (shown) => {
        skipPillShown = shown;
    },
    // Not a command either: a late language asks for it, and these stubs have no names built in to send again.
    refreshView: () => { refreshes++; },
};
let titleArt = true;
const screen: PlayerScreen = mountPlayerScreen(root, controls, undefined, "https://media.test", undefined, undefined, companionSession, () => titleArt);

window.player = {
    commands,
    get dismissesBufferingPill() { return dismissesBufferingPill; },
    set dismissesBufferingPill(value: boolean) { dismissesBufferingPill = value; },
    get skipPillShown() { return skipPillShown; },
    get titleArt() { return titleArt; },
    set titleArt(value: boolean) { titleArt = value; },
    get refreshes() { return refreshes; },
    show: (view) => { lastView = view; listener?.(view); },
    companion(script) {
        companionScript = script;
        if (script.hold !== true) for (const release of companionHeld.splice(0)) release();
        companionPlayback = { contentId: "episode:3", fileId: "42", playbackAttemptId: "a1", positionSeconds: 300, isPaused: false, isMovie: false, hasTextSubtitles: true, subtitleLanguage: "en", ...script.playback };
        if (lastView !== undefined) listener?.(lastView);
    },
    companionRequests,
    setThumbnail: (provider) => { thumbnailProvider = provider; },
    setLanguage(tag, catalog) {
        setAppLanguage(tag);
        if (catalog !== undefined) registerCatalog(tag, catalog);
    },
    destroy: () => screen.destroy(),
};
