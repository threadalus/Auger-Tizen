import { supportsLive, type LiveTVCapabilities } from "../contracts/v2/liveTV.ts";
import { mountLiveTest } from "../player/liveTVScreen.ts";
import type { PlayerPlatform } from "../player/startPlayback.ts";
import type { NativeSession } from "../session/session.ts";
import { operations } from "../api/operations.ts";
import { AUDIO_KEY, AUDIOBOOK_SEEK_BACK_KEY, AUDIOBOOK_SEEK_FORWARD_KEY, AUTO_NEXT_KEY, CARD_PRESENTATION_KEY, HDR_KEY, isOriginalAudioLanguage, isSkipKey, ORIGINAL_AUDIO_LANGUAGE, QUALITY_KEY, BITRATE_KEY, SEEK_BACK_KEY, SEEK_FORWARD_KEY, SHOW_FORCED_KEY, SUBTITLE_PROFILE_KEYS, SUBTITLE_FALLBACK_KEY, SUBTITLE_LANGUAGE_KEY, SUBTITLE_MODE_KEY, TITLE_ART_KEY, type SettingValue, type SettingsKey } from "../contracts/v2/settings.ts";
import { HELD_CHANGE_MESSAGE, HELD_DISCARD_NEEDS_SERVER_MESSAGE, type PlayerSettingsFlusher } from "../player/playerSettingsFlusher.ts";
import { STILL_WATCHING_CHOICES, stillWatchingLabel, type StillWatchingPreference } from "../player/stillWatchingGuard.ts";
import { FocusHost, type FocusItem, type FocusTarget, type Zone } from "./browseFocus.ts";
import { actionButton, zoneNode } from "./browseViews.ts";
import { el } from "./screen.ts";
import { remoteKey } from "./keys.ts";
import { performanceMode, setPerformanceMode } from "./performanceMode.ts";
import { SettingsState, type NextEpisodeMode } from "./settingsState.ts";
import { atEdge, sameSettingValue, SettingsAdjustment, type AdjustmentControl } from "./settingsAdjustment.ts";
import type { ProfileLaunch, LaunchBehavior } from "../session/profileLaunch.ts";
import { acknowledgementsDocument } from "./acknowledgements.ts";
import type { EpisodeSpoilerPreferences } from "./episodeSpoilers.ts";
import type { ThemeMusicMode, ThemeMusicPreferences } from "./themeMusicPreferences.ts";
import type { AppLanguagePreferences } from "./appLanguagePreferences.ts";
import { liveBufferRow, settingsRows, rowValue, rowEdit, BUFFERING_ROW_ID, CHANNEL_LOGOS_ROW_ID, type Choice, type SettingsRow } from "./settingsRows.ts";
import { APPEARANCE_KEY, BRIGHTNESS_KEY, BUFFERING_MODE_KEY } from "../contracts/v2/settingsRows.ts";
import { qrCode } from "./qr.ts";
import { profileMenuAvatar } from "./navigationAvatar.ts";
import { askToPlayChannel } from "./watchPartyChannel.ts";
import type { WatchPartyHub } from "./watchPartyHub.ts";
import { centredDialog } from "./confirmationDialog.ts";
import { menuIcon, navigationIcon } from "./navigationIcon.ts";
import { decodeAppearance, type SubtitleAppearance, type SubtitleBrightness, type SubtitleRange } from "../contracts/v2/subtitles.ts";
import { heading } from "../player/headings.ts";
import { isLowLegibilitySubtitleAppearance } from "../player/subtitleAppearance.ts";
import { applySubtitleAppearance, subtitleFontFamily } from "../player/subtitleView.ts";
import { pairedProfileDescription, pairedProfileLabel, profileSelectionCaption } from "./pairedProfile.ts";
import { bitrateLabel } from "./qualitySettings.ts";
import { ConnectionSpeed, learnedLimitText } from "./connectionSpeed.ts";
import { signOutConfirmationCopy } from "./signOutConfirmation.ts";
import type { ShowAudiobooks } from "./audiobookPreference.ts";
import { EXPERIMENTAL_FEATURES, type ExperimentalFeature, type ExperimentalFeatures } from "../session/experimentalFeatures.ts";
import { applyLayoutDirection } from "../i18n/direction.ts";
import { percentText } from "../i18n/format.ts";
import { textLanguage, translate, translateTv, type MessageKey } from "../i18n/translate.ts";
import { heldSelect } from "./selectRelease.ts";
import { mountRowsEditor, type HomePreferences, type RowsEditorPage } from "./rowsEditor.ts";
import type { HomeSection, UserLibrary } from "../contracts/v2/catalog.ts";
import type { ReleaseCheck } from "../updateCheck.ts";
import type { ProfileSectionsScope } from "../contracts/v2/profileSections.ts";
import { buildDiagnosticsReportUrl, DIAGNOSTICS_CATEGORIES, type DiagnosticsCategory, DiagnosticsCollector, type DiagnosticsSendResult, formatDeviceDetails, sendDiagnosticsReportFor } from "../diagnostics.ts";

const CATEGORIES = {
    general: { title: "settings.category.general", subtitle: "settings.category.generalSubtitle", icon: "settings" },
    appearance: { title: "settings.category.appearance", subtitle: "settings.category.appearanceSubtitle", icon: "settings-appearance" },
    playback: { title: "settings.category.playback", subtitle: "settings.category.playbackSubtitle", icon: "settings-play" },
    subtitles: { title: "settings.category.subtitles", subtitle: "settings.category.subtitlesSubtitle", icon: "settings-subtitles" },
    accountServer: { title: "settings.category.accountServer", subtitle: "settings.category.accountServerSubtitle", icon: "switch-profile" },
    supportAbout: { title: "settings.category.supportAbout", subtitle: "settings.category.supportAboutSubtitle", icon: "settings-info" },
} as const;
type Category = keyof typeof CATEGORIES;
const FEATURE_TITLES = { watchParty: "settings.general.watchPartyTitle" } as const satisfies Record<ExperimentalFeature, MessageKey>;
/** First sentence of SettingsViewModel.hdrFooterText (136-143), without "without Dolby Vision". The tvOS original-file sentence is omitted. */
const HDR_FOOTER = "With HDR off, videos the server converts for this device are sent in SDR.";
const leavePartyMessage = (party: WatchPartyHub): string => translate(party.state.room?.selfRole === "host" ? "settings.general.watchPartyOffHostMessage" : "settings.general.watchPartyOffGuestMessage");
const LAUNCH_CHOICES = [["automatic", "settings.profileLaunch.automatic"], ["askEveryLaunch", "settings.profileLaunch.askEveryLaunch"], ["afterOneHour", "settings.profileLaunch.afterOneHour"], ["afterTwelveHours", "settings.profileLaunch.afterTwelveHours"]] as const satisfies readonly (readonly [LaunchBehavior, MessageKey])[];
/** Apple scrolls its Acknowledgements document by remote presses while the document holds focus. */
const DOCUMENT_STEP = 160;
type Picker = "audio" | "quality" | "bitrate" | "seek-back" | "seek-forward" | "audiobook-seek-back" | "audiobook-seek-forward" | "subtitle-language" | "subtitle-fallback-language";
const PICKER_KEYS = { audio: AUDIO_KEY, quality: QUALITY_KEY, bitrate: BITRATE_KEY, "seek-back": SEEK_BACK_KEY, "seek-forward": SEEK_FORWARD_KEY, "audiobook-seek-back": AUDIOBOOK_SEEK_BACK_KEY, "audiobook-seek-forward": AUDIOBOOK_SEEK_FORWARD_KEY, "subtitle-language": SUBTITLE_LANGUAGE_KEY, "subtitle-fallback-language": SUBTITLE_FALLBACK_KEY } as const;
const PICKER_LABELS = { audio: "settings.control.audioLanguage", quality: "settings.control.resolution", bitrate: "settings.control.bitrate", "seek-back": "settings.control.skipBack", "seek-forward": "settings.control.skipForward", "audiobook-seek-back": "settings.control.skipBack", "audiobook-seek-forward": "settings.control.skipForward", "subtitle-language": "settings.control.language", "subtitle-fallback-language": "settingsManifest.playback.subtitle_fallback_language.label" } as const satisfies Record<Picker, MessageKey>;
const pickerLabel = (picker: Picker): string => translate(PICKER_LABELS[picker]);
/** Apple titles the skip pickers by media kind (`skipIntervalPickerTitle`) while their rows keep the short "Skip Back" and "Skip Forward". */
const SKIP_PICKER_TITLES = { "seek-back": "settings.skipIntervals.picker.videoBack", "seek-forward": "settings.skipIntervals.picker.videoForward", "audiobook-seek-back": "settings.skipIntervals.picker.audiobookBackApple", "audiobook-seek-forward": "settings.skipIntervals.picker.audiobookForwardApple" } as const satisfies Partial<Record<Picker, MessageKey>>;
const pickerTitle = (picker: Picker): string => translate(picker in SKIP_PICKER_TITLES ? SKIP_PICKER_TITLES[picker as keyof typeof SKIP_PICKER_TITLES] : PICKER_LABELS[picker]);
const BITRATE_CHOICES = [200000, 100000, 60000, 40000, 20000, 15000, 10000, 6000, 4000, 2000, 1500];
type DialogChoice =
    | { readonly kind: "picker"; readonly picker: Picker }
    | { readonly kind: "always-on"; readonly picker: "subtitle-language" }
    | { readonly kind: "row-picker"; readonly row: SettingsRow }
    | { readonly kind: "theme-music"; readonly preferences: ThemeMusicPreferences }
    | { readonly kind: "next-episode" }
    | { readonly kind: "subtitle-mode" }
    | { readonly kind: "language"; readonly preferences: AppLanguagePreferences }
    | { readonly kind: "still-watching"; readonly preference: StillWatchingPreference }
    | { readonly kind: "leave-watch-party"; readonly party: WatchPartyHub; readonly features: ExperimentalFeatures }
    | { readonly kind: "launch"; readonly launch: ProfileLaunch }
    | { readonly kind: "playback-reset" | "appearance-reset" | "diagnostics-send" | "diagnostics-qr" | "privacy" | "sign-out" | "acknowledgements" };
type SettingsDialog = DialogChoice & { readonly returnFocus: FocusTarget; readonly paneTop: number };
export interface UpdateActions { readonly check: (signal: AbortSignal) => Promise<ReleaseCheck>; readonly offer: (version: string) => void }
export interface SettingsActions { readonly watchParty?: WatchPartyHub | undefined; readonly updates?: UpdateActions; readonly livePlatform?: PlayerPlatform | undefined; readonly openNotInterested: () => void; readonly showAudiobooks?: ShowAudiobooks; readonly liveTV?: () => LiveTVCapabilities | undefined; readonly refreshLiveTV?: () => Promise<void>; readonly stillWatching?: StillWatchingPreference; readonly playerSettings?: PlayerSettingsFlusher; readonly profileName: string; readonly profileAvatarUrl?: string | undefined; readonly profileAvatarText?: string | undefined; readonly accountName?: string | undefined; readonly switchProfile: () => void; readonly signOut?: () => void; readonly serverName?: string | undefined; readonly switchServer?: (back: () => void) => void; /** True when this sign-out removes the saved server. Unreadable account lists return false. */ readonly removesServer?: () => boolean; /** Home and library pages whose rows Appearance customizes, and each page's rows as last loaded for artwork. */ readonly homeRows?: { readonly libraries: () => readonly UserLibrary[]; readonly sections: (scope: ProfileSectionsScope) => readonly HomeSection[] } }
export interface SettingsScreen { destroy(): void; resume(): void }

function settingsChevron(): SVGSVGElement {
    const icon = navigationIcon("chevron-right");
    icon.classList.add("settings-chevron");
    icon.setAttribute("viewBox", "7 3 12 18");
    icon.setAttribute("stroke-width", "2.5");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    return icon;
}

/** TVSettingsArrows (silo-apple b4e4855e, TVSettingsComponents.swift:664-685). */
function stepArrow(direction: "prev" | "next", edge: boolean): SVGSVGElement {
    const icon = navigationIcon(direction === "prev" ? "chevron-left" : "chevron-right");
    icon.classList.add("settings-step-arrow", `settings-step-${direction}`);
    icon.setAttribute("viewBox", "7 3 12 18");
    icon.setAttribute("stroke-width", "2.5");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    if (edge) icon.setAttribute("data-edge", "true");
    return icon;
}

function stepper(content: HTMLElement, atStart: boolean, atEnd: boolean, extraClass?: string): HTMLElement {
    const wrap = el("span", extraClass === undefined ? "settings-stepper" : `settings-stepper ${extraClass}`);
    wrap.append(stepArrow("prev", atStart), content, stepArrow("next", atEnd));
    return wrap;
}

function segments(item: FocusItem, title: string, options: readonly Choice[], selected: SettingValue): HTMLElement {
    const group = el("span", "settings-segments");
    for (const [value, label] of options) {
        const segment = el("span", "", label);
        if (value === selected) {
            segment.setAttribute("aria-current", "true");
            item.element.setAttribute("aria-label", `${title}, ${label}`);
        }
        group.appendChild(segment);
    }
    return group;
}

function swatch(hex: string): HTMLElement {
    const dot = el("span", "settings-swatch");
    dot.style.backgroundColor = hex;
    dot.setAttribute("aria-hidden", "true");
    return dot;
}

/** TVSettingsPercentLabel (silo-apple b4e4855e, TVSettingsComponents.swift:771-812). */
function slider(value: number, minimum: number, maximum = 100): HTMLElement {
    const fraction = Math.max(0, Math.min(1, (value - minimum) / (maximum - minimum)));
    const root = el("span", "settings-slider");
    root.style.setProperty("--settings-slider", `${fraction * 100}%`);
    root.setAttribute("aria-hidden", "true");
    const track = el("span", "settings-slider-track");
    track.append(el("span", "settings-slider-fill"), el("span", "settings-slider-thumb"));
    root.appendChild(track);
    return root;
}

export function mountSettings(root: HTMLElement, session: NativeSession, close: (hiddenChanged: boolean, titleArt?: boolean, rowsChanged?: boolean) => void, launch?: ProfileLaunch, actions?: SettingsActions, accounts?: (back: () => void) => void, spoilers?: EpisodeSpoilerPreferences, experimental?: ExperimentalFeatures, themeMusic?: ThemeMusicPreferences, appLanguage?: AppLanguagePreferences, diagnostics?: DiagnosticsCollector, sendDiagnostics?: (collector: DiagnosticsCollector, signal: AbortSignal, category?: DiagnosticsCategory) => Promise<DiagnosticsSendResult>): SettingsScreen {
    const container = el("section", "browse settings");
    container.setAttribute("aria-label", translate("settings.title"));
    root.appendChild(container);
    const host = new FocusHost(container);
    const diagnosticsCollector = diagnostics ?? new DiagnosticsCollector({ appVersion: APP_VERSION, tvModel: "Samsung TV" });
    const submitDiagnostics = sendDiagnostics ?? ((collector, signal, category) => sendDiagnosticsReportFor(collector.reportFor(category), (url, init) => window.fetch(url, init), { signal }));
    let category: Category = "general";
    let offersNotInterested = false;
    const capability = new AbortController();
    let activeDialog: SettingsDialog | undefined;
    let alwaysOnGeneration = 0;
    let alwaysOnChecking = false;
    let focusedRowKey: string | undefined;
    const customSwatches = new Map<string, string>();
    const customPaletteRows = new Map<string, string>();
    let previewRange: SubtitleRange = "sdr";
    let pendingPlaybackReset: SettingsKey[] = [];
    let dismissChannelQuestion: (() => void) | undefined;
    let closeLiveTest: (() => void) | undefined;
    let diagnosticsSending = false;
    let diagnosticsStatus: { readonly kind: "ok" | "error"; readonly text: string } | undefined;
    const diagnosticsSendController = new AbortController();
    let updateStatus: "checking" | "current" | "failed" | undefined;
    const updateController = new AbortController();
    const checkForUpdate = async (updates: UpdateActions): Promise<void> => {
        if (updateStatus === "checking") return;
        const show = (next: typeof updateStatus): void => {
            updateStatus = next;
            if (category === "supportAbout") render(host.focused());
        };
        show("checking");
        const found = await updates.check(updateController.signal);
        if (torn) return;
        show(typeof found === "string" ? found : undefined);
        // The viewer may have moved on by now.
        if (typeof found !== "string" && category === "supportAbout" && activeDialog === undefined && !container.hidden && !document.hidden) updates.offer(found.version);
    };
    let paneSnapshot: HTMLElement | undefined;
    let languageRead = false;
    let torn = false;
    let rowsEditor: { destroy(): void; refresh(): void } | undefined;
    let rowsChanged = false;
    let heldBusy = false;
    let heldDiscardFailed = false;
    let launchPending = false;
    let launchError = false;
    let launchTarget: LaunchBehavior = "askEveryLaunch";
    let launchInFlight: Promise<void> | undefined;
    const launchController = new AbortController();
    const saveLaunch = (launch: ProfileLaunch, behavior: LaunchBehavior, dialog?: SettingsDialog): Promise<void> => {
        if (launchPending) return launchInFlight ?? Promise.resolve();
        launchTarget = behavior;
        launchPending = true;
        launchError = false;
        render();
        const run = launch.setBehavior(behavior, launchController.signal).then(() => {
            if (torn) return;
            launchPending = false;
            launchInFlight = undefined;
            if (dialog === undefined || !dismissDialog(dialog)) render();
        }, () => {
            if (torn) return;
            launchPending = false;
            launchInFlight = undefined;
            launchError = true;
            render();
        });
        launchInFlight = run;
        return run;
    };
    const state = new SettingsState(session, () => { if (rowsEditor === undefined) render(); else rowsEditor.refresh(); });
    const adjustment = new SettingsAdjustment(() => { if (!torn && rowsEditor === undefined) render(); }, () => state.error !== undefined);
    const waitStateIdle = (): Promise<void> | undefined => state.busy ? state.whenIdle() : undefined;
    const onVisibility = (): void => {
        if (document.hidden) adjustment.cancel();
        void refreshAppearance();
    };
    const onBlur = (): void => { adjustment.cancel(); };
    const refreshAppearance = async (): Promise<void> => {
        if (document.hidden || container.hidden || category !== "appearance") return;
        const checked = await state.refreshAdvisoryAge();
        if (checked !== undefined) paneSnapshot?.querySelector('[data-focus="advisory-age"]')?.setAttribute("aria-checked", String(checked));
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    const liveBufferDefault = (): number | undefined => {
        const live = actions?.liveTV?.();
        return live && supportsLive(live) ? live.liveBufferDefaultSeconds : undefined;
    };
    const refreshLiveBuffer = async (): Promise<void> => {
        const before = liveBufferDefault();
        await actions?.refreshLiveTV?.();
        // An open picker stays as it is. Closing it draws the rows with the new default.
        if (!torn && category === "playback" && activeDialog === undefined && liveBufferDefault() !== before) render(host.focused());
    };
    const connection = new ConnectionSpeed(session, () => { if (!torn) render(host.focused()); });
    const stopSpoilers = spoilers?.subscribe(() => { if (!torn) render(host.focused()); }) ?? (() => undefined);
    const stopPlayerSettings = actions?.playerSettings?.subscribe(() => {
        if (torn) return;
        if ((actions.playerSettings?.heldKeys.length ?? 0) === 0) heldDiscardFailed = false;
        render(host.focused());
    }) ?? (() => undefined);
    const stopPlayerSettingsCommit = actions?.playerSettings?.onCommit(() => {
        if (!torn && !heldBusy && !state.busy && state.loaded && state.error === undefined) void state.load();
    }) ?? (() => undefined);
    const stopWatchParty = actions?.watchParty?.subscribe(({ room }) => {
        if (activeDialog?.kind !== "leave-watch-party") return;
        if (room === undefined) dismissDialog(activeDialog);
        // A redraw would drop a Select held on one of the buttons.
        else container.querySelector("#settings-leave-watch-party-message")!.textContent = leavePartyMessage(activeDialog.party);
    });
    const stopThemeMusic = themeMusic?.subscribe(() => { if (!torn) render(host.focused()); }) ?? (() => undefined);
    const stopDiagnostics = diagnosticsCollector.subscribe(() => { if (!torn && category === "supportAbout") render(host.focused()); });
    // A language change repaints Settings, but not under a held Select: it waits for the release, as Browse's reconcileLanguage does.
    let repaintAfterRelease = false;
    const stopAppLanguage = appLanguage?.subscribe(() => {
        if (torn) return;
        adjustment.cancel();
        if (heldSelect() !== undefined) { repaintAfterRelease = true; return; }
        // The layout mirrors, or returns, in the repaint that changes the words.
        applyLayoutDirection();
        render(host.focused());
    }) ?? (() => undefined);
    // The release clicks the row after this keyup's handlers, so the repaint runs once they have.
    const onKeyUp = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        if (key === "left" || key === "right") adjustment.up(key);
        if (!repaintAfterRelease) return;
        window.setTimeout(() => {
            if (torn || !repaintAfterRelease || heldSelect() !== undefined) return;
            applyLayoutDirection();
            render(host.focused());
        }, 0);
    };
    document.addEventListener("keyup", onKeyUp);
    const destroy = (): void => {
        if (torn) return;
        torn = true;
        alwaysOnGeneration++;
        adjustment.stop();
        dismissChannelQuestion?.();
        closeLiveTest?.();
        rowsEditor?.destroy();
        capability.abort();
        connection.stop();
        stopSpoilers();
        stopPlayerSettings();
        stopPlayerSettingsCommit();
        stopWatchParty?.();
        stopThemeMusic();
        stopAppLanguage();
        stopDiagnostics();
        diagnosticsSendController.abort();
        updateController.abort();
        document.removeEventListener("keyup", onKeyUp);
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("blur", onBlur);
        launchController.abort();
        stopAuthority();
        state.stop();
        container.removeEventListener("keydown", onKey, true);
        host.destroy();
        container.remove();
    };
    const stopAuthority = session.onAuthorityChange(destroy);
    const exit = (): void => {
        const changed = state.hiddenChanged;
        const titleArt = state.effective.get(TITLE_ART_KEY)?.value;
        destroy();
        close(changed, typeof titleArt === "boolean" ? titleArt : undefined, rowsChanged);
    };
    const rowFocus = (key: string): FocusTarget => ({ zone: "settings-rows", key });
    const setFocusedRow = (key: string | undefined): void => {
        const previous = focusedRowKey;
        focusedRowKey = key;
        adjustment.focus(key);
        if (previous === "subtitle-mode" && key !== "subtitle-mode") alwaysOnGeneration++;
        if (previous !== key) {
            let repaintCustom = false;
            if (previous !== undefined && customSwatches.has(previous)) {
                const kept = customSwatches.get(previous);
                customSwatches.delete(previous);
                if (kept !== undefined && customPaletteRows.get(previous)?.toLowerCase() !== kept.toLowerCase()) repaintCustom = true;
            }
            if (key !== undefined) {
                const customHex = customPaletteRows.get(key);
                if (customHex !== undefined) customSwatches.set(key, customHex);
            }
            if (repaintCustom && !torn && activeDialog === undefined) render(host.focused());
        }
    };
    const openDialog = (choice: DialogChoice, returnFocus: FocusTarget): void => {
        if (activeDialog !== undefined) return;
        adjustment.cancel();
        alwaysOnGeneration++;
        const paneTop = paneSnapshot?.querySelector<HTMLElement>(".settings-pane")?.scrollTop ?? 0;
        activeDialog = { ...choice, returnFocus, paneTop };
        render();
    };
    const dismissDialog = (dialog: SettingsDialog): boolean => {
        if (torn || activeDialog !== dialog) return false;
        if ((dialog.kind === "playback-reset" || dialog.kind === "appearance-reset" || dialog.kind === "always-on") && state.busy) return false;
        if (dialog.kind === "diagnostics-send" && diagnosticsSending) return false;
        if (dialog.kind === "playback-reset") pendingPlaybackReset = [];
        if (dialog.kind === "always-on") state.dismissAlwaysOn();
        activeDialog = undefined;
        render(dialog.returnFocus);
        return true;
    };
    const back = (): void => {
        adjustment.cancel();
        if (host.focused()?.zone !== "settings-categories") render({ zone: "settings-categories", key: category });
        else exit();
    };
    const enterPane = (): void => {
        const first = container.querySelector<HTMLElement>('.settings-pane [data-focus]:not([aria-disabled="true"])');
        if (first?.dataset.focus !== undefined) render({ zone: "settings-rows", key: first.dataset.focus });
    };
    const onKey = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        const credits = container.querySelector<HTMLElement>(".acknowledgements-document");
        if (activeDialog?.kind === "acknowledgements" && credits !== null && host.focused()?.key === "document" && (key === "up" || key === "down")) {
            // The document scrolls until an edge; Up from its top then reaches Done.
            const before = credits.scrollTop;
            credits.scrollTop += key === "down" ? DOCUMENT_STEP : -DOCUMENT_STEP;
            if (credits.scrollTop !== before || key === "down") event.preventDefault();
            return;
        }
        if (activeDialog !== undefined) return;
        if (key !== "left" && key !== "right") {
            adjustment.cancel();
            return;
        }
        const focused = host.focused();
        if (key === "right" && focused?.zone === "settings-categories") {
            adjustment.down(event, "right", undefined);
            event.preventDefault();
            enterPane();
            return;
        }
        if (focused?.zone === "settings-rows") {
            const id = adjustment.controls.has(focused.key) ? focused.key : undefined;
            if (adjustment.down(event, key, id)) {
                event.preventDefault();
                return;
            }
            if (key === "left") {
                event.preventDefault();
                render({ zone: "settings-categories", key: category });
            }
        }
    };
    container.addEventListener("keydown", onKey, true);
    const subtitleLanguageLabel = (key: typeof SUBTITLE_LANGUAGE_KEY | typeof SUBTITLE_FALLBACK_KEY, alwaysOn = false) => {
        const names = (alwaysOn || state.explicit.has(SUBTITLE_FALLBACK_KEY)) && typeof Intl.DisplayNames === "function"
            ? new Intl.DisplayNames([textLanguage()], { type: "language" }) : undefined;
        return (value: string | null): string => {
            if (value === null) return translate(key === SUBTITLE_FALLBACK_KEY ? "settingsManifest.playback.subtitle_fallback_language.unsetLabel" : "settingsManifest.playback.subtitle_language.unsetLabel");
            try { return names?.of(value) ?? value; }
            catch { return value; }
        };
    };
    const openPicker = (next: Picker): void => {
        openDialog({ kind: "picker", picker: next }, rowFocus(next));
    };
    // TVSubtitleSettingsView.chooseAlwaysOn (silo-apple b4e4855e, TVSubtitleSettingsView.swift:127-146):
    // once the language read starts, leaving Behavior cancels its prompt even if focus returns straight back.
    const chooseAlwaysOn = async (): Promise<void> => {
        if (alwaysOnChecking) return;
        if (state.effective.get(SUBTITLE_LANGUAGE_KEY)?.value) return state.save(SUBTITLE_MODE_KEY, "always");
        const generation = ++alwaysOnGeneration;
        alwaysOnChecking = true;
        try {
            await state.checkSubtitleLanguage();
        } finally {
            alwaysOnChecking = false;
        }
        if (torn || generation !== alwaysOnGeneration || activeDialog !== undefined || host.focused()?.key !== "subtitle-mode") return;
        if (state.effective.get(SUBTITLE_LANGUAGE_KEY)?.value) return state.save(SUBTITLE_MODE_KEY, "always");
        if (!state.error) openDialog({ kind: "always-on", picker: "subtitle-language" }, rowFocus("subtitle-mode"));
    };
    const blocked = (key: string): boolean => state.busy || (state.canRetry && key !== "retry" && key !== state.errorRow);
    const homePreferences: HomePreferences = {
        value: key => state.effective.get(key)?.value,
        canEdit: key => state.loaded && !blocked(key) && state.definitions.some(def => def.key === key),
        // HomePreferencesModel.refreshScope(.home): Home's rows depend on these, so leaving Settings reads them again.
        save: (key, value) => { rowsChanged = true; void state.save(key, value); },
        get error() { return state.error; },
        get busy() { return state.busy; },
        retry: () => { void state.retry(); },
    };
    // TVAppearanceSettingsPane's Customize Rows: a full-screen editor over Settings, which returns to its row when it leaves.
    const customizeRows = (page: RowsEditorPage, key: string): void => {
        const homeRows = actions?.homeRows;
        if (homeRows === undefined) return;
        adjustment.cancel();
        host.stop(); container.hidden = true;
        rowsEditor = mountRowsEditor(root, session, {
            page, sections: homeRows.sections(page.scope), baseUrl: session.http.base.baseUrl, spoilers: spoilers?.settings ?? { hidesImages: false, hidesOverviews: false },
            libraries: homeRows.libraries(), preferences: homePreferences,
            close: changed => {
                rowsEditor = undefined;
                rowsChanged ||= changed;
                if (torn) return;
                container.hidden = false; host.listen();
                render({ zone: "settings-rows", key });
            },
        });
    };
    const commit = async (dialog: SettingsDialog, key: SettingsKey, value: SettingValue | undefined): Promise<void> => {
        if (value === undefined) await state.reset(key);
        else await state.save(key, value);
        if (!state.busy && state.error === undefined) dismissDialog(dialog);
    };
    const button = (key: string, label: string, action: () => void): FocusItem => {
        const item = actionButton(key, label, () => {
            if (blocked(key)) return;
            if (state.canRetry && key === state.errorRow) void state.retry();
            else action();
        });
        if (blocked(key)) item.element.setAttribute("aria-disabled", "true");
        return item;
    };
    /** Focusable row adjusted directly with Left/Right and no Select picker (TVSettingsPercentRow / TVSettingsSwatchRow). */
    const adjustableRow = (key: string): FocusItem => {
        const element = el("div", "browse-button");
        element.tabIndex = 0;
        element.dataset.focus = key;
        if (blocked(key)) element.setAttribute("aria-disabled", "true");
        return { key, element };
    };
    const registerControl = (id: string, control: AdjustmentControl): void => {
        if (!state.canRetry && control.choices.length > 0) adjustment.controls.set(id, control);
    };
    const toggle = (item: FocusItem, checked: boolean): void => {
        item.element.setAttribute("role", "switch");
        item.element.setAttribute("aria-label", item.element.textContent ?? "");
        item.element.setAttribute("aria-checked", String(checked));
        item.element.appendChild(el("span", "settings-switch"));
    };
    const label = (value: SettingValue, key: SettingsKey): string => key === QUALITY_KEY ? value === "2160p" ? "4K" : value === "auto" ? "Auto" : state.definitions.find(def => def.key === key)?.options.find(option => option.value === value)?.label ?? String(value) : key === BITRATE_KEY ? bitrateLabel(typeof value === "number" ? value : null) : isSkipKey(key)
        // SeekIntervalLabel.choiceLabel: Apple's own plural message in the shown language and digits, not the manifest's English label.
        ? typeof value === "number" ? translate("player.seekInterval.choice", { seconds: value }) : String(value)
        : state.audioLabel(value);
    const warning = (message: string): HTMLElement => {
        const node = el("p", "browse-text browse-error settings-warning", message);
        node.setAttribute("role", "alert");
        return node;
    };
    const feedback = (): HTMLElement[] => {
        const nodes: HTMLElement[] = [];
        if (state.busy) { const pending = el("p", "browse-text", state.loaded ? translate("settings.saving") : "Loading settings…"); pending.setAttribute("role", "status"); nodes.push(pending); }
        if (state.error !== undefined) nodes.push(warning(state.error));
        return nodes;
    };
    const serializePlayerSetting = <T>(key: SettingsKey, work: () => Promise<T>): Promise<T> =>
        actions?.playerSettings === undefined ? work() : actions.playerSettings.runSerialized(key, work);
    const nextEpisodeChoices = (): readonly Choice[] => {
        const labels: Record<NextEpisodeMode, string> = {
            autoPlay: translate("settings.playback.nextEpisodeAutoPlay"),
            ask: translate("settings.playback.nextEpisodeAsk"),
            off: translate("settings.playback.nextEpisodeOff"),
        };
        return state.availableNextEpisodeModes.map(mode => [mode, labels[mode]] as const);
    };
    const saveNextEpisodeMode = (mode: NextEpisodeMode): Promise<void> => serializePlayerSetting(AUTO_NEXT_KEY, async () => {
        if (torn || state.canRetry) return;
        // This choice supersedes even a held player switch. It must not flush over a partial save.
        actions?.playerSettings?.clearKey(AUTO_NEXT_KEY);
        await state.setNextEpisodeMode(mode);
    });
    const nextEpisodeRow = (): FocusItem | undefined => {
        const choices = nextEpisodeChoices();
        if (choices.length === 0) return undefined;
        const title = translate("settings.playback.nextEpisode");
        const unsettled = actions?.playerSettings?.unsettledValue(AUTO_NEXT_KEY);
        const saved = state.nextEpisodeMode(unsettled);
        const displayed = adjustment.value("next-episode", saved);
        const item = button("next-episode", title, () => openDialog({ kind: "next-episode" }, rowFocus("next-episode")));
        item.element.replaceChildren(el("span", "settings-row-title", title));
        if (unsettled !== undefined || state.hasNextEpisodeDeviceOverride) {
            item.element.appendChild(el("span", "settings-custom", translate("settings.playback.customBadge")));
        }
        const pills = segments(item, title, choices, displayed);
        item.element.appendChild(stepper(pills, atEdge(choices, displayed, "left"), atEdge(choices, displayed, "right")));
        registerControl("next-episode", { choices, current: saved, live: false, waitReady: waitStateIdle, save: value => saveNextEpisodeMode(value as NextEpisodeMode) });
        return item;
    };
    const retryLabel = (): string => state.errorRow !== undefined && state.canRetry && textLanguage() !== "en" ? translate("common.retry") : state.canRetry ? "Check and retry" : "Reload settings";
    const retryButton = (onSuccess?: () => void, serializeKey?: SettingsKey): FocusItem[] => state.error === undefined ? [] : [button("retry", retryLabel(), () => {
        const run = (): Promise<void> => state.retry();
        void (serializeKey === undefined ? run() : serializePlayerSetting(serializeKey, run)).then(() => {
            if (!torn && state.error === undefined) onSuccess?.();
        });
    })];
    const resetPlayback = async (dialog: SettingsDialog, retry = false): Promise<void> => {
        if (state.busy || activeDialog !== dialog) return;
        if (retry) {
            const wasRetryable = state.canRetry;
            const firstKey = pendingPlaybackReset[0];
            await (firstKey === AUTO_NEXT_KEY ? serializePlayerSetting(AUTO_NEXT_KEY, () => state.retry()) : state.retry());
            if (torn || state.error !== undefined || activeDialog !== dialog) return;
            if (!wasRetryable) {
                pendingPlaybackReset = [];
                return;
            }
        }
        while (pendingPlaybackReset.length > 0) {
            const key = pendingPlaybackReset[0];
            if (torn || activeDialog !== dialog || key === undefined) return;
            await (key === AUTO_NEXT_KEY ? serializePlayerSetting(AUTO_NEXT_KEY, () => state.reset(key)) : state.reset(key));
            if (torn || state.error !== undefined || activeDialog !== dialog) return;
            if (key === AUTO_NEXT_KEY) actions?.playerSettings?.clearKey(key);
            pendingPlaybackReset.shift();
        }
        dismissDialog(dialog);
    };

    const presentOverlay = (
        dialog: SettingsDialog,
        name: string,
        buildContent: (background: HTMLElement | undefined) => readonly HTMLElement[],
        zones: readonly Zone[],
        initialFocus: FocusTarget,
    ): void => {
        const opening = container.dataset.view !== name;
        const behind = paneSnapshot?.cloneNode(true);
        const background = behind instanceof HTMLElement ? behind : undefined;
        host.show({ name, content: buildContent(background), zones, focus: initialFocus, back: () => { dismissDialog(dialog); } }, opening ? initialFocus : undefined);
        const snapshotPane = background?.querySelector<HTMLElement>(".settings-pane");
        if (snapshotPane !== null && snapshotPane !== undefined) snapshotPane.scrollTop = dialog.paneTop;
    };

    const currentSubtitleAppearance = (): SubtitleAppearance => {
        const stored = state.stored(APPEARANCE_KEY);
        const base: Record<string, SettingValue> = stored?.isSet && stored.value !== null && typeof stored.value === "object" && !Array.isArray(stored.value)
            ? { ...(stored.value as Readonly<Record<string, SettingValue>>) }
            : {};
        for (const [id, value] of adjustment.overrides("appearance-")) {
            const member = id.slice("appearance-".length);
            base[member] = value;
            if (member === "backgroundColor" || (member === "backgroundOpacity" && Number(value) > 0)) base.backgroundStyle = "box";
            if ((member === "backgroundColor" || (member === "backgroundStyle" && value === "box")) && base.backgroundOpacity === 0) base.backgroundOpacity = 75;
        }
        return decodeAppearance({ profile_id: "preview", effective_value: JSON.stringify(base) }, "preview");
    };
    const currentBrightness = (): SubtitleBrightness => {
        const stored = state.effective.get(BRIGHTNESS_KEY)?.value as SubtitleBrightness | undefined ?? {};
        const overrides = adjustment.overrides("brightness-");
        if (overrides.size === 0) return stored;
        const sdr = overrides.get("brightness-sdr");
        const hdr = overrides.get("brightness-hdr");
        return {
            ...stored,
            ...(typeof sdr === "number" ? { sdr } : {}),
            ...(typeof hdr === "number" ? { hdr } : {}),
        };
    };
    const subtitleResetMessage = (): string => state.subtitleDeviceOverride
        ? translateTv("settings.subtitles.resetMessageAppleTv")
        : translate("settings.subtitles.resetMessageProfile");
    const paintSubtitlePreview = (preview: HTMLElement, text: HTMLElement, appearance: SubtitleAppearance): void => {
        // The preview is laid out by flexbox, so it ignores the top and bottom this also sets for the player.
        applySubtitleAppearance(preview, text, appearance, false, 0.5, currentBrightness()[previewRange]);
        text.style.fontWeight = "600";
        text.style.padding = appearance.backgroundStyle === "box" ? "4px 10px" : "0";
        text.style.borderRadius = "4px";
        preview.style.alignItems = appearance.position === "top" ? "flex-start" : "flex-end";
        preview.style.paddingTop = appearance.position === "top" && preview.parentElement?.dataset.range ? "56px" : "12px";
        preview.style.paddingBottom = appearance.position === "lower-third" ? "33px" : "12px";
    };
    const createSubtitlePreview = (appearance: SubtitleAppearance): { readonly preview: HTMLElement; readonly text: HTMLElement } => {
        const preview = el("div", "settings-subtitle-preview");
        const text = el("span", "", translate("player.subtitles.previewSample"));
        preview.appendChild(text);
        paintSubtitlePreview(preview, text, appearance);
        return { preview, text };
    };

    const showModal = (dialog: SettingsDialog, name: string, title: string, content: HTMLElement[], controls: FocusItem[], zone = "settings-picker"): void => {
        const card = el("div", "settings-modal settings-controls");
        card.setAttribute("role", "dialog");
        card.setAttribute("aria-modal", "true");
        card.setAttribute("aria-label", title);
        const list = zoneNode("settings-modal-options", controls);
        list.dataset.scrollKey = name;
        for (const item of controls) {
            if (item.element.getAttribute("aria-checked") === "true") {
                const check = el("span", "settings-checkmark");
                check.setAttribute("aria-hidden", "true");
                item.element.prepend(check);
            }
        }
        card.append(...content);
        if (name !== "settings:privacy" && name !== "settings:diagnostics-qr") {
            const hint = el("span", "settings-picker-hint");
            const icon = el("span", "", "↩︎"); icon.setAttribute("aria-hidden", "true");
            hint.append(icon, el("span", "", translate("settings.picker.backToClose")));
            const subtitle = el("p", "settings-picker-subtitle", translate("settings.picker.chooseOption"));
            const title = card.querySelector(".browse-title");
            if (title === null) card.append(subtitle); else { title.classList.add("settings-picker-title"); title.after(subtitle); }
            card.append(hint, el("div", "settings-picker-divider"));
        }
        const privacyCopy = card.querySelector(".settings-privacy-copy");
        if (privacyCopy !== null) privacyCopy.append(...controls.map(item => item.element));
        else card.append(list);
        const scrim = el("div", "settings-modal-scrim");
        scrim.appendChild(card);
        const selected = controls.find(item => item.element.getAttribute("aria-checked") === "true") ?? controls[0];
        presentOverlay(dialog, name, (background) => {
            if (background !== undefined) {
                background.inert = true;
                background.setAttribute("aria-hidden", "true");
                background.querySelectorAll("[data-focus]").forEach(node => node.removeAttribute("data-focus"));
            }
            return [...(background === undefined ? [] : [background]), scrim];
        }, [{ id: zone, layout: "column", items: controls }], { zone, key: selected?.key ?? "" });
    };

    const showConfirmation = (dialog: SettingsDialog, options: {
        readonly name: string;
        readonly id: string;
        readonly title: string;
        readonly message: string;
        readonly confirm: FocusItem;
        readonly cancel: FocusItem;
        readonly retry?: readonly FocusItem[];
    }): void => {
        const controls = [options.cancel, options.confirm, ...options.retry ?? []];
        presentOverlay(dialog, options.name, (background) => centredDialog({
            style: "confirmation",
            onDismiss: () => { dismissDialog(dialog); },
            id: options.id,
            title: options.title,
            message: options.message,
            ...(dialog.kind !== "leave-watch-party" && state.busy ? { status: state.loaded ? translate("settings.saving") : "Loading settings…" } : {}),
            ...(dialog.kind === "leave-watch-party" || state.error === undefined ? {} : { problem: state.error }),
            buttons: controls.map(control => control.element),
            destructive: options.confirm.element,
            behind: background === undefined ? [] : [background],
        }), [{ id: "settings-confirm", layout: "row", skipDisabled: true, items: controls }], { zone: "settings-confirm", key: options.cancel.key });
    };

    const renderPicker = (dialog: Extract<SettingsDialog, { kind: "picker" | "always-on" }>): void => {
        const picker = dialog.picker;
        const alwaysOn = dialog.kind === "always-on";
        const title = alwaysOn ? translate("settings.subtitles.chooseLanguageTitle") : pickerTitle(picker);
        const key = PICKER_KEYS[picker];
        const stored = state.stored(key);
        const controls: FocusItem[] = [];
        const content: HTMLElement[] = [el("h1", "browse-title", title), ...feedback()];
        const finishAlwaysOn = (): void => {
            if (torn || activeDialog !== dialog) return;
            if (state.canRetry) container.querySelector<HTMLElement>('.settings-modal [data-focus="retry"]')?.focus();
            else if (state.error === undefined) dismissDialog(dialog);
        };
        if (picker === "audio") {
            const current = state.audioSelection;
            content.push(el("p", "browse-text", state.scope(key) === "profile_device" ? "This TV. Library and series choices can take priority." : "Profile default. Device, library and series choices can take priority."));
            for (const value of state.audioOptions) {
                const item = button(`audio:${value ?? "null"}`, state.audioLabel(value), () => { void commit(dialog, key, value); });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === value));
                controls.push(item);
            }
        } else if (key === SUBTITLE_LANGUAGE_KEY || key === SUBTITLE_FALLBACK_KEY) {
            const current = alwaysOn ? undefined : state.subtitleProfileValue(key);
            const options = state.subtitleOptions(key);
            const choices = alwaysOn ? options : [null, ...options];
            const label = subtitleLanguageLabel(key, alwaysOn);
            for (const value of choices) {
                const text = label(value);
                const item = button(`${picker}:${value ?? "none"}`, text, () => {
                    if (alwaysOn && value !== null) {
                        void state.setAlwaysOn(value).then(finishAlwaysOn);
                        return;
                    }
                    if (current === value) { dismissDialog(dialog); return; }
                    void commit(dialog, key, value);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === value));
                controls.push(item);
            }
        } else if (picker === "quality" || picker === "seek-back" || picker === "seek-forward" || picker === "audiobook-seek-back" || picker === "audiobook-seek-forward") {
            const current = stored?.isSet ? stored.value : state.scope(key) === "profile" ? state.effective.get(key)?.value : undefined;
            const options = picker === "quality" ? ["auto", "2160p", "1080p", "720p", "480p"].flatMap(value => state.qualityOptions.filter(option => option.value === value)) : state.definitions.find(def => def.key === key)?.options ?? [];
            if (current !== undefined && !options.some(option => option.value === current)) content.push(el("p", "browse-text", `Current ${state.scope(key) === "profile_device" ? "device" : "profile"} value: ${label(current, key)} · Not offered`));
            for (const option of options) {
                const item = button(`${picker}:${option.value}`, label(option.value, key), () => { void commit(dialog, key, option.value); });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === option.value));
                controls.push(item);
            }
        } else {
            const current = stored?.isSet ? stored.value : state.scope(key) === "profile" ? state.effective.get(key)?.value : undefined;
            // SiloQualityPresets.bitrateChoices(including:): a stored cap no preset covers stays in descending order and selected.
            const extra = typeof current === "number" && current > 0 && !BITRATE_CHOICES.includes(current) ? [current] : [];
            const caps = [...BITRATE_CHOICES, ...extra].sort((a, b) => b - a);
            for (const value of caps) {
                const item = button(`bitrate:${value}`, bitrateLabel(value), () => { void commit(dialog, key, value); });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === value));
                controls.push(item);
            }
            const noLimit = button("no-limit", translate("settings.noLimit"), () => { void commit(dialog, key, null); });
            noLimit.element.setAttribute("aria-checked", String(current === null));
            controls.unshift(noLimit);
        }
        // Apple's skip-interval pickers list only the seven choices, with no row to clear a stored one (TVPlaybackSettingsView, silo-apple 648091a7, line 556).
        if (key !== SUBTITLE_LANGUAGE_KEY && key !== SUBTITLE_FALLBACK_KEY && !isSkipKey(key) && (state.scope(key) === "profile_device" || stored?.isSet)) {
            const reset = button("reset", state.scope(key) === "profile_device" ? translate("settings.profileSettings.useRow") : "Use inherited default", () => { void commit(dialog, key, undefined); });
            if (state.scope(key) === "profile_device") { reset.element.setAttribute("role", "radio"); reset.element.setAttribute("aria-checked", String(stored?.isSet !== true)); }
            controls.unshift(reset);
        }
        if (!alwaysOn) controls.push(...retryButton());
        else if (state.canRetry || (state.busy && host.focused()?.key === "retry")) {
            controls.push(button("retry", translate("common.retry"), () => { void state.retry().then(finishAlwaysOn); }));
        }
        showModal(dialog, `settings:${picker}`, title, content, controls);
    };

    const renderAcknowledgements = (dismiss: () => void): void => {
        const scrollTop = container.querySelector(".acknowledgements-document")?.scrollTop ?? 0;
        const done = actionButton("done", translate("common.done"), dismiss);
        const credits = acknowledgementsDocument();
        credits.tabIndex = 0;
        credits.setAttribute("data-focus", "document");
        credits.setAttribute("aria-label", translate("settings.about.acknowledgementsLabel"));
        const panel = el("div", "acknowledgements-panel");
        const heading = el("div", "acknowledgements-heading");
        heading.append(el("p", "acknowledgements-eyebrow", translate("settings.about.creditsHeaderTv")), el("h1", "acknowledgements-title", translate("settings.about.acknowledgements")));
        const header = el("div", "acknowledgements-header");
        header.append(heading, zoneNode("acknowledgements-actions", [done]));
        panel.append(header, credits);
        host.show({ name: "settings:acknowledgements", content: [panel], zones: [
            { id: "acknowledgements-actions", layout: "row", down: "acknowledgements-document", items: [done] },
            { id: "acknowledgements-document", layout: "column", up: "acknowledgements-actions", items: [{ key: "document", element: credits }] },
        ], focus: { zone: "acknowledgements-document", key: "document" }, back: dismiss });
        credits.scrollTop = scrollTop;
    };

    const renderDialog = (dialog: SettingsDialog): void => {
        const dismiss = (): void => { dismissDialog(dialog); };
        switch (dialog.kind) {
        case "leave-watch-party": {
            const title = translate("watchParty.options.leave");
            showConfirmation(dialog, {
                name: "settings:leave-watch-party",
                id: "settings-leave-watch-party",
                title,
                message: leavePartyMessage(dialog.party),
                cancel: actionButton("cancel-leave", translate("common.cancel"), dismiss),
                confirm: actionButton("confirm-leave", title, () => {
                    if (activeDialog !== dialog || torn) return;
                    dialog.features.setEnabled("watchParty", false);
                    dialog.party.leave();
                }),
            });
            return;
        }
        case "playback-reset": {
            const confirm = button("confirm-playback-reset", translate("settings.subtitles.resetConfirm"), () => {
                if (state.busy) return;
                if (pendingPlaybackReset.length === 0) pendingPlaybackReset = state.playbackOverrides;
                void resetPlayback(dialog);
            });
            const cancel = actionButton("cancel-playback-reset", translate("common.cancel"), dismiss);
            if (state.busy) cancel.element.setAttribute("aria-disabled", "true");
            showConfirmation(dialog, {
                name: "settings:reset-playback",
                id: "settings-reset-playback",
                title: translate("settings.playback.resetForDeviceConfirmTitle"),
                message: translate("settings.playback.resetForDeviceConfirmMessage"),
                confirm,
                cancel,
                retry: state.error === undefined ? [] : [button("retry", state.canRetry ? "Check and retry" : "Reload settings", () => { void resetPlayback(dialog, true); })],
            });
            return;
        }
        case "appearance-reset": {
            const confirm = button("reset", translate("settings.subtitles.resetConfirm"), () => {
                if (state.busy) return;
                void state.resetSubtitleStyle().then(() => {
                    if (state.error === undefined) dismissDialog(dialog);
                });
            });
            const cancel = actionButton("cancel", translate("common.cancel"), dismiss);
            if (state.busy) cancel.element.setAttribute("aria-disabled", "true");
            showConfirmation(dialog, {
                name: "settings:reset-appearance",
                id: "settings-reset-appearance",
                title: translate("settings.subtitles.resetStyleTitle"),
                message: subtitleResetMessage(),
                confirm,
                cancel,
                retry: state.error === undefined ? [] : [button("retry", state.canRetry ? "Check and retry" : "Reload settings", () => {
                    const wasRetryable = state.canRetry;
                    void state.retry().then(() => {
                        if (wasRetryable && state.error === undefined) dismissDialog(dialog);
                    });
                })],
            });
            return;
        }
        case "diagnostics-send": {
            const runSend = (chosen: DiagnosticsCategory): void => {
                if (diagnosticsSending) return;
                const existingId = diagnosticsCollector.duplicateSendReportId(chosen);
                if (existingId !== undefined) {
                    diagnosticsStatus = { kind: "ok", text: `Already sent as ${existingId}. Play or reproduce a new issue to send another.` };
                    dismissDialog(dialog);
                    return;
                }
                // Snapshot the hash before submitting so events arriving mid-request are not swallowed as already sent.
                const submittedHash = diagnosticsCollector.stableSnapshotHash(chosen);
                diagnosticsSending = true;
                diagnosticsStatus = undefined;
                render();
                void submitDiagnostics(diagnosticsCollector, diagnosticsSendController.signal, chosen).then(result => {
                    if (torn) return;
                    diagnosticsSending = false;
                    if (result.ok) {
                        diagnosticsCollector.markManualSent(chosen, result.reportId, submittedHash);
                        const okText = result.status === "duplicate"
                            ? `Already tracked (${result.reportId}). Thanks for confirming.`
                            : result.status === "updated"
                                ? `Added to existing report (${result.reportId}).`
                                : result.issueNumber !== undefined
                                    ? `Report sent — GitHub issue #${result.issueNumber} (${result.reportId}).`
                                    : `Report sent — Reference ${result.reportId}.`;
                        diagnosticsStatus = { kind: "ok", text: okText };
                    } else {
                        diagnosticsStatus = { kind: "error", text: result.message };
                    }
                    if (!dismissDialog(dialog)) render();
                }, () => {
                    if (torn) return;
                    diagnosticsSending = false;
                    diagnosticsStatus = { kind: "error", text: "Could not send report. Try again or use Share via QR Code." };
                    if (!dismissDialog(dialog)) render();
                });
            };
            const categoryButtons = DIAGNOSTICS_CATEGORIES.map(entry => {
                const item = actionButton(`send-diagnostics-${entry.id}`, diagnosticsSending ? "Sending…" : entry.label, () => runSend(entry.id));
                item.element.setAttribute("aria-disabled", String(diagnosticsSending));
                return item;
            });
            const cancelButton = actionButton("cancel-send-diagnostics", translate("common.cancel"), dismiss);
            cancelButton.element.setAttribute("aria-disabled", String(diagnosticsSending));
            showModal(
                dialog,
                "settings:send-diagnostics",
                "Send Diagnostics Report",
                [
                    el("h1", "browse-title", "Send Diagnostics Report"),
                    el("p", "settings-value", "Choose the problem you noticed. The redacted report will be posted to a public GitHub issue."),
                    el("p", "settings-value", "Server addresses, account names, tokens, and media titles are never included."),
                    ...(diagnosticsSending ? [el("p", "browse-text", "Sending diagnostics report…")] : []),
                ],
                [...categoryButtons, cancelButton],
            );
            return;
        }
        case "diagnostics-qr": {
            const done = actionButton("back", translate("common.done"), dismiss);
            const reportUrl = buildDiagnosticsReportUrl(diagnosticsCollector.snapshot());
            const code = qrCode(reportUrl, "Diagnostics Report QR code", "L");
            const image = el("div", "settings-privacy-qr");
            if (code !== undefined) { code.style.width = "360px"; code.style.height = "360px"; image.appendChild(code); }
            const copy = el("div", "settings-privacy-copy");
            copy.append(
                el("h1", "browse-title", "Share Diagnostics"),
                el("p", "settings-value", "Scan this QR code with your phone camera to copy a report for Discord or open a pre-filled GitHub bug report."),
                el("p", "settings-value", "All details stay inside the link fragment and are never sent to a server."),
            );
            const handoff = el("div", "settings-privacy-card");
            handoff.dataset.reportUrl = reportUrl;
            handoff.append(image, copy);
            copy.prepend(navigationIcon("diagnostics"));
            showModal(dialog, "settings:diagnostics-qr", "Share Diagnostics", [handoff], [done]);
            return;
        }
        case "privacy": {
            const done = actionButton("back", translate("common.done"), dismiss);
            const code = qrCode("https://siloserver.org/privacy", "Privacy Policy QR code");
            const image = el("div", "settings-privacy-qr");
            if (code !== undefined) { code.style.width = "320px"; code.style.height = "320px"; image.appendChild(code); }
            const copy = el("div", "settings-privacy-copy");
            copy.append(el("h1", "browse-title", translate("settings.about.privacyPolicy")), el("p", "settings-value", translate("settings.privacyPolicy.scanPrompt")), el("p", "settings-value", "https://siloserver.org/privacy"));
            const handoff = el("div", "settings-privacy-card");
            handoff.append(image, copy);
            copy.prepend(navigationIcon("privacy"));
            showModal(dialog, "settings:privacy", translate("settings.about.privacyPolicy"), [handoff], [done]);
            return;
        }
        case "row-picker": {
            const row = dialog.row;
            const finishEdit = (): void => {
                if (torn || state.error !== undefined) return;
                actions?.playerSettings?.clearKey(row.key);
                dismissDialog(dialog);
            };
            const unsettled = row.member === undefined ? actions?.playerSettings?.unsettledValue(row.key) : undefined;
            const current = unsettled !== undefined ? unsettled : rowValue(row, state);
            const fontPicker = row.id === "appearance-fontFamily";
            const previewAppearance = fontPicker ? currentSubtitleAppearance() : undefined;
            const focusedFont = fontPicker && container.dataset.view === `settings:${row.id}` && host.focused()?.key.startsWith("choice:")
                ? host.focused()?.key.slice("choice:".length)
                : undefined;
            const pickerPreview = previewAppearance === undefined
                ? undefined
                : createSubtitlePreview({ ...previewAppearance, fontFamily: focusedFont ?? (typeof current === "string" ? current : previewAppearance.fontFamily) });
            const controls = row.choices.map(([value, text]) => {
                const item = button(`choice:${String(value)}`, text, () => {
                    void serializePlayerSetting(row.key, () => state.save(row.key, rowEdit(row, value, state))).then(finishEdit);
                });
                if (pickerPreview !== undefined && previewAppearance !== undefined) {
                    item.element.setAttribute("aria-label", text);
                    const sample = el("span", "settings-font-sample", translate("settings.picker.subtitleSample"));
                    sample.setAttribute("aria-hidden", "true");
                    sample.style.fontFamily = subtitleFontFamily(String(value));
                    item.element.replaceChildren(el("span", "settings-option-label", text), sample);
                    item.element.addEventListener("focus", () => {
                        paintSubtitlePreview(pickerPreview.preview, pickerPreview.text, { ...previewAppearance, fontFamily: String(value) });
                    });
                }
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === value));
                return item;
            });
            if (row.member === undefined && state.scope(row.key) === "profile_device") {
                const reset = button("reset-row", row.resetLabel ?? translate("settings.profileSettings.useRow"), () => {
                    void serializePlayerSetting(row.key, () => state.reset(row.key)).then(finishEdit);
                });
                const inherited = unsettled === undefined && state.stored(row.key)?.isSet !== true;
                reset.element.setAttribute("role", "radio");
                reset.element.setAttribute("aria-checked", String(inherited));
                if (inherited) for (const item of controls) item.element.setAttribute("aria-checked", "false");
                controls.unshift(reset);
            }
            controls.push(...retryButton(finishEdit, row.key));
            showModal(dialog, `settings:${row.id}`, row.title, [el("h1", "browse-title", row.title), ...feedback(), ...(pickerPreview === undefined ? [] : [pickerPreview.preview])], controls);
            return;
        }
        case "theme-music": {
            const pref = dialog.preferences;
            const title = translate("settings.themeMusic.title");
            const modes: readonly (readonly [ThemeMusicMode, string])[] = [
                ["off", translate("settings.themeMusic.off")],
                ["once", translate("settings.themeMusic.once")],
                ["loop", translate("settings.themeMusic.loop")],
            ];
            const controls = modes.map(([mode, text]) => {
                const item = actionButton(`theme-music:${mode}`, text, () => {
                    if (dismissDialog(dialog)) pref.setMode(mode);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(pref.mode === mode));
                return item;
            });
            showModal(dialog, "settings:theme-music", title, [el("h1", "browse-title", title)], controls, "settings-theme-music");
            return;
        }
        case "next-episode": {
            const title = translate("settings.playback.nextEpisode");
            const unsettled = actions?.playerSettings?.unsettledValue(AUTO_NEXT_KEY);
            const current = state.nextEpisodeMode(unsettled);
            const finish = (): void => { if (!torn && !state.busy && state.error === undefined) dismissDialog(dialog); };
            const controls = nextEpisodeChoices().map(([mode, text]) => {
                const item = button(`next-episode:${String(mode)}`, text, () => {
                    if (mode === current && unsettled === undefined) { dismissDialog(dialog); return; }
                    void saveNextEpisodeMode(mode as NextEpisodeMode).then(finish);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === mode));
                return item;
            });
            controls.push(...retryButton(finish, AUTO_NEXT_KEY));
            showModal(dialog, "settings:next-episode", title, [el("h1", "browse-title", title), ...feedback()], controls, "settings-next-episode");
            return;
        }
        case "subtitle-mode": {
            const title = translate("settings.control.behavior");
            const current = state.subtitleProfileValue(SUBTITLE_MODE_KEY);
            const modes: readonly Choice[] = [["off", translate("options.off")], ["auto", translate("options.auto")], ["always", translate("diagnostics.crashReports.always")]];
            const controls = modes.map(([mode, text]) => {
                const item = button(`subtitle-mode:${String(mode)}`, text, () => {
                    if (mode === current) { dismissDialog(dialog); return; }
                    if (mode === "always") {
                        if (state.effective.get(SUBTITLE_LANGUAGE_KEY)?.value) void commit(dialog, SUBTITLE_MODE_KEY, "always");
                        else if (dismissDialog(dialog)) void chooseAlwaysOn();
                        return;
                    }
                    void commit(dialog, SUBTITLE_MODE_KEY, mode);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(current === mode));
                return item;
            });
            controls.push(...retryButton(() => dismissDialog(dialog)));
            showModal(dialog, "settings:subtitle-mode", title, [el("h1", "browse-title", title), ...feedback()], controls, "settings-subtitle-mode");
            return;
        }
        case "language": {
            const appLanguage = dialog.preferences;
            // TVSettingsPickerSheet: picking closes the sheet at once; the save settles behind it.
            const busy = appLanguage.isBusy;
            const selected = appLanguage.currentChoice?.tag ?? null;
            const controls = appLanguage.options.map(option => {
                const item = actionButton(`language:${option.tag ?? "device"}`, option.label, () => {
                    if (appLanguage.isBusy) return;
                    if (dismissDialog(dialog)) void appLanguage.select(option.tag);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(option.tag === selected));
                item.element.setAttribute("aria-disabled", String(busy));
                return item;
            });
            showModal(dialog, "settings:language", translate("settings.control.appLanguage"), [el("h1", "browse-title", translate("settings.control.appLanguage")), ...(busy ? [el("p", "browse-text", translate("settings.appLanguage.saving"))] : [])], controls, "settings-language");
            return;
        }
        case "still-watching": {
            const pref = dialog.preference;
            const selected = pref.value;
            const title = translate("settingsManifest.player.passout_threshold.label");
            const controls = STILL_WATCHING_CHOICES.map(count => {
                const item = actionButton(`still-watching:${count}`, stillWatchingLabel(count), () => {
                    pref.set(count);
                    dismissDialog(dialog);
                });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(selected === count));
                return item;
            });
            showModal(dialog, "settings:still-watching", title, [el("h1", "browse-title", title)], controls, "settings-still-watching");
            return;
        }
        case "launch": {
            const launch = dialog.launch;
            const controls = LAUNCH_CHOICES.map(([behavior, key]) => {
                const text = translate(key);
                const item = actionButton(`launch:${behavior === "automatic" ? "true" : behavior === "askEveryLaunch" ? "false" : behavior}`, text, () => { void saveLaunch(launch, behavior, dialog); });
                item.element.setAttribute("role", "radio");
                item.element.setAttribute("aria-checked", String(launch.behavior === behavior));
                const detail = el("span", "settings-option-detail", profileSelectionCaption(behavior));
                detail.id = `settings-launch-${behavior}-detail`;
                item.element.setAttribute("aria-label", text);
                item.element.setAttribute("aria-describedby", detail.id);
                item.element.appendChild(detail);
                item.element.setAttribute("aria-disabled", String(launchPending));
                return item;
            });
            showModal(dialog, "settings:launch", translate("settings.control.profileSelection"), [el("h1", "browse-title", translate("settings.control.profileSelection")), ...(launchError ? [el("p", "browse-error settings-warning", "Could not save the launch choice. Try again.")] : []), ...(launchPending ? [el("p", "browse-text", "Saving launch choice…")] : [])], controls, "settings-launch");
            return;
        }
        case "sign-out": {
            const copy = signOutConfirmationCopy(actions?.accountName, actions?.serverName, actions?.removesServer?.() ?? false);
            const signOutAccount = actions?.accountName?.trim();
            const signOutServer = actions?.serverName?.trim();
            const signOutTitle = signOutAccount && signOutServer ? translate("shell.signOut.titleNamed", { account: signOutAccount, server: signOutServer }) : copy.title;
            const cancel = actionButton("cancel-signout", translate("common.cancel"), dismiss);
            const confirm = actionButton("confirm-signout", translate("shell.signOut.confirm"), () => { destroy(); actions?.signOut?.(); });
            const controls = [cancel, confirm];
            // AccountRemovalConfirmation on tvOS: TVSettingsConfirmationOverlay over Settings, Cancel then Sign Out, Cancel focused.
            presentOverlay(dialog, "settings:signout", background => centredDialog({
                style: "confirmation",
                id: "settings-signout",
                title: signOutTitle,
                message: copy.message,
                buttons: controls.map(control => control.element),
                destructive: confirm.element,
                behind: background === undefined ? [] : [background],
            }), [{ id: "settings-confirm", layout: "row", items: controls }], { zone: "settings-confirm", key: "cancel-signout" });
            return;
        }
        case "acknowledgements":
            return renderAcknowledgements(dismiss);
        case "always-on":
        case "picker":
            return renderPicker(dialog);
        }
        dialog satisfies never;
    };

    function render(focus?: FocusTarget): void {
        if (torn || closeLiveTest || dismissChannelQuestion) return;
        repaintAfterRelease = false;
        if (activeDialog !== undefined) {
            renderDialog(activeDialog);
            return;
        }
        adjustment.controls.clear();
        customPaletteRows.clear();
        const categories = (Object.keys(CATEGORIES) as Category[]).map(id => {
            const { title, subtitle, icon: symbol } = CATEGORIES[id];
            const item = actionButton(id, translate(title), enterPane);
            const icon = el("span", "settings-category-icon");
            icon.append(menuIcon(symbol));
            const detail = translate(subtitle);
            const copy = el("span", "settings-category-copy");
            copy.append(el("span", "settings-category-title", translate(title)), el("span", "settings-category-detail", detail));
            item.element.replaceChildren(icon, copy);
            item.element.setAttribute("aria-label", `${translate(title)}, ${detail}`);
            item.element.setAttribute("aria-current", id === category ? "page" : "false");
            item.element.addEventListener("focus", () => {
                setFocusedRow(undefined);
                if (category !== id) {
                    category = id;
                    alwaysOnGeneration++;
                    render({ zone: "settings-categories", key: id });
                }
            });
            return item;
        });
        if (actions !== undefined) {
            const account = session.account?.role === "admin" ? translate("settings.account.administrator") : actions.accountName?.trim() || translate("settings.account.signedIn");
            const profile = actionButton("settings-profile", actions.profileName, () => { destroy(); actions.switchProfile(); });
            profile.element.classList.add("settings-profile");
            const copy = el("span", "settings-profile-copy");
            copy.append(el("span", "settings-profile-name", actions.profileName), el("span", "settings-profile-account", account));
            profile.element.replaceChildren(profileMenuAvatar(actions.profileName, actions.profileAvatarUrl, actions.profileAvatarText, session.http.base.baseUrl, 62), copy, settingsChevron());
            profile.element.setAttribute("aria-label", `${actions.profileName}, ${account}`);
            categories.unshift(profile);
            if (actions.signOut !== undefined) {
                const signOut = actionButton("settings-signout", translate("settings.signOut"), () => openDialog({ kind: "sign-out" }, { zone: "settings-categories", key: "settings-signout" }));
                signOut.element.classList.add("settings-signout");
                const icon = el("span", "settings-signout-icon");
                icon.append(menuIcon("signout")); signOut.element.prepend(icon);
                categories.push(signOut);
            }
        }
        const rows: FocusItem[] = [];
        const body = el("div", "settings-pane");
        const captions = new Map<string, string>();
        const detail = el("div", "settings-detail");
        const dock = el("aside", "settings-dock");
        const custom = (item: FocusItem, key: SettingsKey): void => {
            if (state.device.get(key)?.isSet || actions?.playerSettings?.unsettledValue(key) !== undefined) {
                const badge = el("span", "settings-custom", translate("settings.playback.customBadge"));
                badge.setAttribute("aria-hidden", "true");
                item.element.firstChild?.after(badge);
            }
        };
        body.dataset.scrollKey = `settings-pane:${category}`;
        const header = el("div", "settings-pane-header");
        const tile = el("span", "settings-header-icon"); tile.append(menuIcon(CATEGORIES[category].icon));
        const headerCopy = el("div", ""); headerCopy.append(el("h2", "browse-section-title", translate(CATEGORIES[category].title)), el("p", "settings-blurb", translate(CATEGORIES[category].subtitle)));
        header.append(tile, headerCopy);
        const episodeRetry = category === "playback" && state.retryingNextEpisode;
        const appearanceError = category === "appearance" ? state.errorRow : undefined;
        if (category === "subtitles") detail.appendChild(header);
        else body.appendChild(header);
        if (!episodeRetry && !appearanceError) body.append(...feedback());
        if (category === "playback") connection.watch();
        else connection.unwatch();
        const info = (title: string, value: string): HTMLElement => {
            const row = el("div", "settings-info-row"); row.append(el("span", "", title), el("span", "settings-row-value", value)); return row;
        };
        const serverAction = (item: FocusItem, icon: string, trailing = "chevron-right"): void => {
            item.element.classList.add("settings-server-action");
            item.element.prepend(navigationIcon(icon));
            item.element.appendChild(navigationIcon(trailing));
            rows.push(item);
            body.appendChild(item.element);
        };
        if (category === "supportAbout") {
            const snapshot = diagnosticsCollector.snapshot();
            body.appendChild(el("h3", "settings-section-header", heading("settings.diagnostics")));
            const send = actionButton("send-diagnostics", "Send Diagnostics Report", () => {
                openDialog({ kind: "diagnostics-send" }, rowFocus("send-diagnostics"));
            });
            send.element.classList.add("settings-server-action");
            send.element.prepend(navigationIcon("requests"));
            send.element.appendChild(navigationIcon("chevron-right"));
            const share = actionButton("share-diagnostics", "Share via QR Code", () => openDialog({ kind: "diagnostics-qr" }, rowFocus("share-diagnostics")));
            share.element.classList.add("settings-server-action");
            share.element.prepend(navigationIcon("diagnostics"));
            share.element.appendChild(navigationIcon("qr"));
            const autoOn = diagnosticsCollector.autoReportEnabled;
            const autoToggle = button("auto-diagnostics", "Automatic Error Reports", () => {
                diagnosticsCollector.setAutoReportEnabled(!diagnosticsCollector.autoReportEnabled);
                render({ zone: "settings-rows", key: "auto-diagnostics" });
            });
            toggle(autoToggle, autoOn);
            const disclosure = el("p", "settings-value", "Turning this on sends redacted error reports from all profiles on this TV to public GitHub issues.");
            captions.set("send-diagnostics", "Send a redacted report to a public GitHub issue.");
            captions.set("share-diagnostics", "Scan the QR code to share diagnostics from another device.");
            captions.set("auto-diagnostics", disclosure.textContent ?? "");
            captions.set("clear-diagnostics", "Clear the events recorded during this session.");
            captions.set("privacy", "https://siloserver.org/privacy");
            captions.set("acknowledgements", translate("settings.overview.acknowledgementsSubtitle"));
            disclosure.id = "automatic-reports-disclosure";
            autoToggle.element.setAttribute("aria-describedby", disclosure.id);
            const clear = actionButton("clear-diagnostics", "Clear Session Log", () => { diagnosticsCollector.clear(); diagnosticsStatus = { kind: "ok", text: "Session log cleared." }; render({ zone: "settings-rows", key: "send-diagnostics" }); });
            clear.element.classList.add("settings-server-action");
            clear.element.prepend(navigationIcon("reset"));
            const platform = actions?.livePlatform;
            const play = (): void => {
                if (!platform || dismissChannelQuestion) return;
                if (actions.watchParty?.state.room !== undefined) {
                    dismissChannelQuestion = askToPlayChannel(container, host, actions.watchParty, play, () => { dismissChannelQuestion = undefined; });
                    return;
                }
                host.stop();
                container.hidden = true;
                closeLiveTest = mountLiveTest(root, session, platform, () => {
                    closeLiveTest?.();
                    closeLiveTest = undefined;
                    container.hidden = false;
                    host.listen();
                    render({ zone: "settings-rows", key: "send-diagnostics" });
                });
            };
            rows.push({ ...send, play }, share, autoToggle, clear);
            body.append(
                send.element,
                share.element,
                autoToggle.element,
                disclosure,
                clear.element,
            );
            if (diagnosticsStatus !== undefined) {
                const note = el("p", diagnosticsStatus.kind === "error" ? "browse-text browse-error settings-warning" : "settings-value", diagnosticsStatus.text);
                note.setAttribute("role", diagnosticsStatus.kind === "error" ? "alert" : "status");
                body.appendChild(note);
            }
            const deviceText = formatDeviceDetails({
                v: 1,
                app: snapshot.device.appVersion,
                tv: snapshot.device.tvModel,
                ...(snapshot.device.firmware === undefined ? {} : { fw: snapshot.device.firmware }),
                ...(snapshot.device.tizenVersion === undefined ? {} : { os: snapshot.device.tizenVersion }),
                ...(snapshot.device.browser === undefined ? {} : { ua: snapshot.device.browser }),
                ...(snapshot.device.screen === undefined ? {} : { scr: snapshot.device.screen }),
            });
            body.append(
                el("h3", "settings-section-header", "DEVICE"),
                info("TV", deviceText),
                info("Auger Version", snapshot.device.appVersion),
                ...(snapshot.device.serverVersion === undefined ? [] : [info("Silo Server", snapshot.device.serverVersion)]),
                ...(snapshot.device.hdrSupported === undefined ? [] : [info("HDR Support", snapshot.device.hdrSupported ? "Yes" : "No")]),
                ...(snapshot.device.memory === undefined ? [] : [info("JS Heap", snapshot.device.memory)]),
                ...(snapshot.device.deviceRam === undefined ? [] : [info("Device RAM", snapshot.device.deviceRam)]),
                ...(snapshot.device.uptimeMinutes === undefined ? [] : [info("Uptime", `${snapshot.device.uptimeMinutes}m`)]),
            );
            body.append(el("h3", "settings-section-header", "LAST PLAYBACK"));
            const last = snapshot.lastPlayback;
            if (last === undefined) {
                body.appendChild(el("p", "settings-value", "No playback recorded yet in this session."));
            } else {
                if (last.playback !== undefined) body.appendChild(info("Playback", last.playback));
                if (last.delivery !== undefined) body.appendChild(info("Delivery", last.delivery));
                if (last.stream !== undefined) body.appendChild(info("Stream", last.stream));
                if (last.source !== undefined) body.appendChild(info("Source file", last.source));
                if (last.video !== undefined) body.appendChild(info("Video", last.video));
                if (last.dynamicRange !== undefined) body.appendChild(info("Dynamic range", last.dynamicRange));
                if (last.audio !== undefined) body.appendChild(info("Audio", last.audio));
                if (last.subtitles !== undefined) body.appendChild(info("Subtitles", last.subtitles));
                if (last.subtitleDetail !== undefined) body.appendChild(info("Subtitle mode", last.subtitleDetail));
                if (last.position !== undefined) body.appendChild(info("Position", last.position));
                if (last.rebuffers !== undefined && last.rebuffers > 0) body.appendChild(info("Rebuffers", String(last.rebuffers)));
                if (last.hdrEnabled !== undefined) body.appendChild(info("HDR setting", last.hdrEnabled ? "On" : "Off"));
                if (last.routeFallbacks !== undefined && last.routeFallbacks > 0) body.appendChild(info("Route fallbacks", String(last.routeFallbacks)));
                if (last.avplayError !== undefined) body.appendChild(info("AVPlay error", last.avplayError));
                if (last.status !== undefined) body.appendChild(info("Status", last.status));
                if (last.diagnostics !== undefined && last.diagnostics.length > 0) body.appendChild(info("Diagnostics", last.diagnostics.join(" · ")));
                if (last.error !== undefined) body.appendChild(info("Last error", last.error));
            }
            body.append(el("h3", "settings-section-header", "SESSION LOG"));
            if (snapshot.events.length === 0) {
                body.appendChild(el("p", "settings-value", "No events recorded yet."));
            } else {
                body.appendChild(info("Recorded events", String(snapshot.events.length)));
                for (const event of snapshot.events.slice(-4)) {
                    body.appendChild(el("p", "settings-value", `${event.at} [${event.kind}] ${event.text}`));
                }
            }
            const policy = actionButton("privacy", translate("settings.about.privacyPolicy"), () => openDialog({ kind: "privacy" }, rowFocus("privacy")));
            const item = actionButton("acknowledgements", translate("settings.about.acknowledgements"), () => openDialog({ kind: "acknowledgements" }, rowFocus("acknowledgements")));
            body.append(el("h3", "settings-section-header", translate("settings.about.headerTv")), info(translate("settings.about.appVersion"), APP_VERSION));
            const updates = actions?.updates;
            if (updates !== undefined) {
                const check = actionButton("check-updates", "Check for Updates", () => { void checkForUpdate(updates); });
                check.element.classList.add("settings-server-action");
                check.element.prepend(navigationIcon("retry"));
                if (updateStatus !== undefined) check.element.append(el("span", "settings-row-value", { checking: "Checking…", current: "Up to Date", failed: "Couldn’t Check" }[updateStatus]));
                rows.push(check);
                body.appendChild(check.element);
            }
            serverAction(policy, "privacy", "qr");
            serverAction(item, "credits", "document");
        }
        if (category === "accountServer") {
            body.append(el("h3", "settings-section-header", translate("settings.activeServer.headerTv")), info(translate("settings.activeServer.server"), actions?.serverName ?? session.http.base.baseUrl));
            // Show Address only when the Server row has a separate name.
            const address = session.http.base.baseUrl;
            if (address !== "" && (actions?.serverName ?? address) !== address) body.append(info(translate("settings.activeServer.address"), address));

            if (accounts) {
                const item = actionButton("accounts", translate("accounts.title"), () => {
                    adjustment.cancel();
                    host.stop(); container.hidden = true;
                    accounts(() => {
                        if (torn) return;
                        container.hidden = false; host.listen();
                        render({ zone: "settings-rows", key: "accounts" });
                    });
                });
                serverAction(item, "switch-profile");
            }
            if (accounts === undefined && actions?.switchServer !== undefined) {
                const manage = actionButton("manage-servers", translate("servers.manage.title"), () => {
                    adjustment.cancel();
                    host.stop(); container.hidden = true;
                    actions.switchServer?.(() => {
                        if (torn) return;
                        container.hidden = false; host.listen();
                        render({ zone: "settings-rows", key: "manage-servers" });
                    });
                });
                serverAction(manage, "switch-server");
            }
        }
        if (category === "general" && launch !== undefined) {
            const launchOptions: readonly Choice[] = LAUNCH_CHOICES.map(([value, key]) => [value, translate(key)] as const);
            const savedLaunch = launch.behavior;
            const displayedLaunch = adjustment.value("remember-profile", savedLaunch) as LaunchBehavior;
            const item = actionButton("remember-profile", translate("settings.control.profileSelection"), () => openDialog({ kind: "launch", launch }, rowFocus("remember-profile")));
            const displayLabel = launchOptions.find(([value]) => value === displayedLaunch)?.[1] ?? translate("settings.profileLaunch.askEveryLaunch");
            item.element.append(stepper(el("span", "settings-row-value", displayLabel), atEdge(launchOptions, displayedLaunch, "left"), atEdge(launchOptions, displayedLaunch, "right")));
            item.element.setAttribute("aria-disabled", String(launchPending));
            adjustment.controls.set("remember-profile", {
                choices: launchOptions,
                current: savedLaunch,
                live: false,
                failed: () => launchError,
                waitReady: () => launchInFlight,
                save: value => saveLaunch(launch, value as LaunchBehavior),
            });
            rows.push(item);
            body.append(el("h3", "settings-section-header", heading("settings.section.startup")), item.element);
            captions.set(item.key, profileSelectionCaption(displayedLaunch));
            if (launchError) {
                const error = el("p", "browse-text browse-error settings-warning", "Could not save the launch choice.");
                error.setAttribute("role", "alert");
                body.appendChild(error);
                const retry = actionButton("retry-launch", "Retry launch choice", () => { void saveLaunch(launch, launchTarget); });
                rows.push(retry); body.appendChild(retry.element);
            }
        }
        if (category === "general" && launch !== undefined && actions?.switchProfile !== undefined) {
            const item = actionButton("paired-profile", translate("settings.general.pairedProfile"), () => { destroy(); actions.switchProfile(); });
            item.element.append(el("span", "settings-row-value", pairedProfileLabel(launch.rememberedProfileId, session.activeProfile?.id, actions.profileName)), settingsChevron());
            rows.push(item);
            body.appendChild(item.element);
            captions.set(item.key, pairedProfileDescription(launch.behavior === "askEveryLaunch"));
        }
        // As Apple reads when Settings opens, but only once this screen's own load has settled, pass or fail, so the two capability reads never race.
        if (!state.busy && (state.loaded || state.error !== undefined) && !languageRead) { languageRead = true; void appLanguage?.refresh(); }
        const choices = state.loaded ? settingsRows(category, state, customSwatches) : [];
        if (category === "general" && (appLanguage?.isOffered || choices.length)) body.appendChild(el("h3", "settings-section-header", heading("settings.section.languages")));
        if (category === "general" && appLanguage?.isOffered === true) {
            const item = actionButton("app-language", translate("settings.control.appLanguage"), () => openDialog({ kind: "language", preferences: appLanguage }, rowFocus("app-language")));
            item.element.append(el("span", "settings-row-value", appLanguage.selectedLabel), settingsChevron());
            rows.push(item);
            body.appendChild(item.element);
            captions.set(item.key, appLanguage.footer);
            if (appLanguage.error !== undefined) body.appendChild(el("p", "settings-value", appLanguage.error));
        }
        if (category === "appearance" && actions?.homeRows !== undefined) {
            const pages: readonly (readonly [string, string, RowsEditorPage])[] = [
                ["customize-rows:home", translate("settings.appearance.homeScreen"), { scope: { kind: "home" } }],
                ...actions.homeRows.libraries().map(library => [`customize-rows:${library.id}`, library.name, { scope: { kind: "library", libraryId: library.id }, name: library.name }] as const),
            ];
            body.appendChild(el("h3", "settings-section-header", heading("settings.section.home")));
            for (const [key, title, page] of pages) {
                const item = actionButton(key, title, () => customizeRows(page, key));
                item.element.replaceChildren(el("span", "settings-row-title", title), el("span", "settings-row-value", translate("settings.appearance.customizeRows")), settingsChevron());
                rows.push(item);
                body.appendChild(item.element);
                captions.set(key, translate("home.customize.settingsDescription"));
            }
        }
        const addChoice = (row: SettingsRow): void => {
            const unsettled = row.member === undefined ? actions?.playerSettings?.unsettledValue(row.key) : undefined;
            const currentValue = () => unsettled !== undefined ? unsettled : rowValue(row, state);
            const saved = currentValue();
            const stepCurrent = row.stepValue ?? saved;
            const value = adjustment.value(row.id, stepCurrent);
            const isToggle = row.id === "advisory-age" || row.id === "skip-recaps" || row.id === CHANNEL_LOGOS_ROW_ID || row.member === "textOutline" || row.id === "skip-credits";
            const isColor = row.member?.endsWith("Color") === true;
            const isPercent = row.key === BRIGHTNESS_KEY || row.member?.endsWith("Opacity") === true;
            const isSegmented = row.id === "poster-size" || row.member === "position" || row.id === BUFFERING_ROW_ID || row.id === "skip-intros";
            const posterLocked = row.id === "poster-size" && state.effective.get(row.key)?.source === "profile_device";
            const item = isColor || isPercent
                ? adjustableRow(row.id)
                : button(row.id, row.title, () => {
                    if (posterLocked) return;
                    if (isToggle) { void state.save(row.key, rowEdit(row, currentValue() !== true, state)); return; }
                    openDialog({ kind: "row-picker", row }, rowFocus(row.id));
                });
            item.element.replaceChildren(el("span", "settings-row-title", row.title));
            const bgStyle = adjustment.value("appearance-backgroundStyle", rowValue({ ...row, member: "backgroundStyle" }, state));
            const backgroundOff = (row.member === "backgroundOpacity" || row.member === "backgroundColor") && bgStyle !== "box"
                && !adjustment.hasOverride("appearance-backgroundColor")
                && !(adjustment.hasOverride("appearance-backgroundOpacity") && Number(adjustment.value("appearance-backgroundOpacity", 0)) > 0);
            const matchedChoice = row.choices.find(([choice]) => sameSettingValue(choice, value));
            const text = !adjustment.hasOverride(row.id) && row.valueLabel !== undefined
                ? row.valueLabel
                : matchedChoice?.[1] ?? (isPercent && typeof value === "number" ? percentText(value) : String(value));
            const order = isPercent || row.id === "live-buffer" ? "ascending" as const : undefined;
            const saveChoice = async (next: SettingValue): Promise<void> => {
                await serializePlayerSetting(row.key, async () => {
                    if (torn || state.canRetry) return;
                    await state.save(row.key, rowEdit(row, next, state));
                    if (!torn && state.error === undefined) actions?.playerSettings?.clearKey(row.key);
                });
            };
            if (isColor && typeof saved === "string" && row.choices.length > 0 && row.choices[0]?.[1] === saved.toUpperCase() && sameSettingValue(row.choices[0][0], saved)) {
                customPaletteRows.set(row.id, saved);
            }
            if (isToggle) {
                toggle(item, saved === true);
            } else if (isSegmented) {
                const segmentChoices: readonly Choice[] = row.id === BUFFERING_ROW_ID
                    ? [["always", translate("options.auto")], ["ask", translate("settings.playback.nextEpisodeAsk")], ["never", translate("settings.bufferingQuality.never")]]
                    : row.id === "skip-intros"
                        ? [["never", translate("settings.introSkip.never")], ["ask", translate("settings.playback.nextEpisodeAsk")], ["always", translate("options.auto")]]
                        : row.choices;
                const pills = segments(item, row.title, segmentChoices, value);
                if (posterLocked) {
                    item.element.appendChild(pills);
                } else {
                    item.element.appendChild(stepper(pills, atEdge(segmentChoices, value, "left"), atEdge(segmentChoices, value, "right")));
                    registerControl(row.id, { choices: segmentChoices, current: stepCurrent, live: false, waitReady: waitStateIdle, save: saveChoice });
                }
            } else if (isColor) {
                const start = atEdge(row.choices, value, "left");
                const end = atEdge(row.choices, value, "right");
                if (!backgroundOff) {
                    const palette = el("span", "settings-swatches");
                    for (const [hex] of row.choices) {
                        const dot = swatch(String(hex));
                        if (sameSettingValue(hex, value)) dot.setAttribute("aria-current", "true");
                        palette.appendChild(dot);
                    }
                    item.element.appendChild(stepper(palette, start, end));
                    item.element.setAttribute("aria-label", `${row.title}, ${text}`);
                } else {
                    item.element.appendChild(stepper(el("span", "settings-row-value", "—"), start, end));
                    item.element.setAttribute("aria-label", `${row.title}, —`);
                }
                registerControl(row.id, { choices: row.choices, current: stepCurrent, live: true, waitReady: waitStateIdle, save: saveChoice });
            } else if (isPercent) {
                const min = row.key === BRIGHTNESS_KEY ? 10 : row.member === "textOpacity" ? 5 : 0;
                const numeric = typeof value === "number" ? value : Number(row.choices[0]?.[0] ?? min);
                const start = atEdge(row.choices, numeric, "left", "ascending");
                const end = atEdge(row.choices, numeric, "right", "ascending");
                if (!backgroundOff) {
                    item.element.append(stepper(slider(numeric, min), start, end, "settings-meter"), el("span", "settings-row-value", text));
                    item.element.setAttribute("role", "slider");
                    item.element.setAttribute("aria-label", row.title);
                    item.element.setAttribute("aria-valuemin", String(min));
                    item.element.setAttribute("aria-valuemax", "100");
                    item.element.setAttribute("aria-valuenow", String(numeric));
                    item.element.setAttribute("aria-valuetext", text);
                } else {
                    item.element.appendChild(stepper(el("span", "settings-row-value", "—"), start, end));
                    item.element.setAttribute("aria-label", `${row.title}, —`);
                }
                registerControl(row.id, { choices: row.choices, current: stepCurrent, live: true, order: "ascending", waitReady: waitStateIdle, save: saveChoice });
            } else {
                const start = atEdge(row.choices, value, "left", order);
                const end = atEdge(row.choices, value, "right", order);
                item.element.appendChild(stepper(el("span", "settings-row-value", text), start, end));
                registerControl(row.id, { choices: row.choices, current: stepCurrent, live: false, ...(order === undefined ? {} : { order }), waitReady: waitStateIdle, save: saveChoice });
            }
            if (category === "playback") custom(item, row.key);
            rows.push(item); body.appendChild(item.element);
            if (row.id === "advisory-age") captions.set(row.id, translate("settings.general.showAdvisoryAgeFooter"));
            if (row.id === "metadata-language") captions.set(row.id, translate("settings.general.metadataLanguageFooter"));
            if (row.key === APPEARANCE_KEY) captions.set(row.id, translate("settings.subtitles.authoredStyle"));
            if (row.key === BRIGHTNESS_KEY) captions.set(row.id, translate("settings.subtitles.brightnessFooter"));
            if (row.id === "poster-size" && state.effective.get(row.key)?.source === "profile_client") {
                const inherited = button("poster-profile-default", translate("settings.cards.useProfileDefault"), () => { void state.reset(row.key); });
                rows.push(inherited); body.appendChild(inherited.element);
                captions.set(inherited.key, translate("settings.general.posterSizeSyncsTv"));
            }
            if (posterLocked) {
                item.element.setAttribute("aria-disabled", "true");
            }
            if (row.id === "poster-size") captions.set(row.id, translate("settings.general.posterSizeSyncsTv"));
        };
        if (category === "appearance" && state.loaded) {
            if (state.uiCustomizationMessage !== undefined) {
                body.append(
                    el("h3", "settings-section-header", translate("settings.general.serverSupportHeaderTv")),
                    el("p", "settings-value", state.uiCustomizationMessage),
                );
            }
            if (state.effective.get(CARD_PRESENTATION_KEY)?.source === "profile_device") {
                const synced = button("use-synced-tv", translate("settings.general.useSyncedTvSettings"), () => { void state.resetPosterDevice(); });
                rows.push(synced);
                body.append(
                    el("h3", "settings-section-header", translate("settings.general.syncSourceHeaderTv")),
                    synced.element,
                );
                captions.set(synced.key, translateTv("settings.general.deviceOverrideFooterTv"));
            }
            const poster = choices.find(row => row.id === "poster-size");
            if (poster !== undefined) {
                body.appendChild(el("h3", "settings-section-header", heading("settings.section.cards")));
                addChoice(poster);
            }
        }
        const titleArt = state.effective.get(TITLE_ART_KEY);
        const titleReadError = category === "appearance" ? state.titleArtReadError : undefined;
        if (titleReadError || (category === "appearance" && state.loaded && (titleArt !== undefined || themeMusic?.isOffered === true || choices.some(row => row.id === "advisory-age") || spoilers?.showsSettings === true))) {
            body.appendChild(el("h3", "settings-section-header", heading("settings.section.titlePages")));
        }
        if (category === "appearance" && state.loaded && titleArt !== undefined) {
            const all = titleArt.source === "profile";
            for (const [key, text, checked, action] of [
                ["title-art", translate("settings.control.titleArt"), titleArt.value === true, () => { void state.save(TITLE_ART_KEY, titleArt.value !== true); }],
                ["title-art-all", translate("settings.interface.applyToAllDevices"), all, () => { void state.setTitleArtScope(!all); }],
            ] as const) {
                const item = button(key, text, action);
                toggle(item, checked);
                rows.push(item);
                body.appendChild(item.element);
            }
            captions.set("title-art", translate("settings.titleArt.footer"));
            captions.set("title-art-all", translate("settings.interface.applyToAllDevicesSubtitle"));
        } else if (titleReadError) {
            const reload = (): void => { void state.load(); };
            const item = button("title-art", translate("settings.control.titleArt"), reload);
            if (state.lastTitleArt !== undefined) toggle(item, state.lastTitleArt);
            rows.push(item);
            body.appendChild(item.element);
            if (appearanceError !== "title-art") {
                const retry = button("title-art-retry", translate("common.retry"), reload);
                rows.push(retry);
                body.append(warning(titleReadError), retry.element);
            }
        }
        if (category === "appearance" && state.loaded && themeMusic?.isOffered === true) {
            const title = translate("settings.themeMusic.title");
            const modes: readonly Choice[] = [
                ["off", translate("settings.themeMusic.off")],
                ["once", translate("settings.themeMusic.once")],
                ["loop", translate("settings.themeMusic.loop")],
            ];
            const saved = themeMusic.mode;
            const displayed = adjustment.value("theme-music", saved);
            const item = button("theme-music", title, () => openDialog({ kind: "theme-music", preferences: themeMusic }, rowFocus("theme-music")));
            const pills = segments(item, title, modes, displayed);
            item.element.appendChild(stepper(pills, atEdge(modes, displayed, "left"), atEdge(modes, displayed, "right")));
            registerControl("theme-music", {
                choices: modes,
                current: saved,
                live: false,
                failed: () => themeMusic.error !== undefined,
                save: async value => {
                    themeMusic.setMode(value as ThemeMusicMode);
                    await themeMusic.waitForPendingWrites();
                },
            });
            rows.push(item);
            body.appendChild(item.element);
            captions.set(item.key, translate("settings.themeMusic.caption"));
            if (themeMusic.error !== undefined) {
                const retry = button("theme-music-retry", translate("common.retry"), () => {
                    item.element.focus({ preventScroll: true });
                    themeMusic.retry();
                });
                rows.push(retry);
                body.append(warning(themeMusic.error), retry.element);
            }
        }
        if (category === "playback" && state.loaded) {
            const playerSettings = actions?.playerSettings;
            if (playerSettings !== undefined && playerSettings.heldKeys.length > 0) {
                const retryHeld = actionButton("held-retry", translate("settings.heldChange.tryAgain"), () => {
                    if (heldBusy || state.busy) return;
                    heldBusy = true;
                    heldDiscardFailed = false;
                    render({ zone: "settings-rows", key: "held-retry" });
                    void playerSettings.retryHeldChanges().then(() => {
                        if (torn) return;
                        heldBusy = false;
                        if (playerSettings.heldKeys.length === 0) void state.load();
                        else render({ zone: "settings-rows", key: "held-retry" });
                    });
                });
                retryHeld.element.classList.add("settings-held-action");
                retryHeld.element.prepend(navigationIcon("reset"));
                const discardHeld = actionButton("held-discard", translate("settings.heldChange.discard"), () => {
                    if (heldBusy || state.busy) return;
                    heldBusy = true;
                    heldDiscardFailed = false;
                    render({ zone: "settings-rows", key: "held-discard" });
                    void playerSettings.discardHeldChanges().then(discarded => {
                        if (torn) return;
                        heldBusy = false;
                        heldDiscardFailed = !discarded;
                        if (discarded) void state.load();
                        else render({ zone: "settings-rows", key: "held-discard" });
                    });
                });
                discardHeld.element.classList.add("settings-destructive");
                discardHeld.element.prepend(navigationIcon("xmark-circle"));
                if (heldBusy || state.busy) {
                    retryHeld.element.setAttribute("aria-disabled", "true");
                    discardHeld.element.setAttribute("aria-disabled", "true");
                }
                const warning = el("p", "browse-text browse-error settings-warning", heldDiscardFailed ? HELD_DISCARD_NEEDS_SERVER_MESSAGE : HELD_CHANGE_MESSAGE);
                warning.setAttribute("role", "alert");
                rows.push(retryHeld, discardHeld);
                body.append(el("h3", "settings-section-header", translate("settings.heldChange.headerTv")), retryHeld.element, discardHeld.element, warning);
            }
        }
        const addPicker = (id: "quality" | "bitrate" | "audio"): void => {
            const key = PICKER_KEYS[id];
            if (!state.loaded || !state.definitions.some(def => def.key === key)) return;
            if (id === "quality") body.appendChild(el("h3", "settings-section-header", heading("settings.playback.videoQualitySection")));
            const item = button(id, pickerLabel(id), () => openPicker(id));
            const raw = state.effective.get(key)?.value ?? null;
            const stepCurrent: SettingValue = id === "audio" && typeof raw === "string" && isOriginalAudioLanguage(raw)
                ? (state.audioOptions.includes(null) && !state.audioOptions.includes(ORIGINAL_AUDIO_LANGUAGE) ? null : ORIGINAL_AUDIO_LANGUAGE)
                : id === "quality" && raw === null ? "auto" : raw;
            const displayed = adjustment.value(id, stepCurrent);
            const displayValue = key === BITRATE_KEY ? bitrateLabel(typeof displayed === "number" ? displayed : null) : label(displayed, key);
            const stepChoices: readonly Choice[] = id === "quality"
                ? ["auto", "2160p", "1080p", "720p", "480p"].flatMap(v => state.qualityOptions.filter(option => option.value === v)).map(option => [option.value, label(option.value, key)] as const)
                : id === "bitrate"
                    ? [[null, translate("settings.noLimit")] as const, ...BITRATE_CHOICES.map(cap => [cap, bitrateLabel(cap)] as const)]
                    : state.audioOptions.map(option => [option, state.audioLabel(option)] as const);
            const order = id === "bitrate" ? "descending" as const : undefined;
            const valueNode = el("span", "settings-row-value", displayValue);
            item.element.replaceChildren(
                el("span", "settings-row-title", pickerLabel(id)),
                stepChoices.length > 0 ? stepper(valueNode, atEdge(stepChoices, displayed, "left", order), atEdge(stepChoices, displayed, "right", order)) : valueNode,
            );
            custom(item, key);
            registerControl(id, {
                choices: stepChoices,
                current: stepCurrent,
                live: false,
                ...(order === undefined ? {} : { order }),
                waitReady: waitStateIdle,
                save: value => state.save(key, value),
            });
            rows.push(item);
            body.append(item.element);
        };
        if (category === "playback") {
            addPicker("quality");
            addPicker("bitrate");
        }
        const bufferingRow = choices.find(row => row.id === BUFFERING_ROW_ID);
        if (bufferingRow !== undefined) addChoice(bufferingRow);
        const live = category === "playback" && state.loaded ? actions?.liveTV?.() : undefined;
        const liveBuffer = live && liveBufferRow(state, liveBufferDefault());
        if (liveBuffer) {
            addChoice(liveBuffer);
            captions.set(liveBuffer.id, translate("settings.liveBuffer.help"));
        }
        // The server's default mode is Automatically; Never ignores the limit (SettingsViewModel.learnedConnectionLimitText).
        const learned = category === "playback" && state.effective.get(BUFFERING_MODE_KEY)?.value !== "never" ? connection.learnedLimit : undefined;
        if (learned !== undefined) {
            const text = learnedLimitText(learned);
            const item = button("learned-limit", text, () => {
                void connection.resetLearnedLimit().then(cleared => {
                    if (!cleared || torn) return;
                    // The row is gone, so focus moves to the row above it only if it is still on Reset (TVPlaybackSettingsView.swift:193-202).
                    const focused = host.focused();
                    render(focused?.key === "learned-limit" ? { zone: "settings-rows", key: liveBuffer?.id ?? bufferingRow?.id ?? "bitrate" } : focused);
                });
            });
            item.element.replaceChildren(el("span", "settings-row-title", text), el("span", "settings-row-value", translate("settings.learnedLimit.reset")));
            item.element.classList.add("settings-learned-limit");
            rows.push(item);
            body.appendChild(item.element);
        }
        if (category === "playback") {
            const quality = translate("settings.playback.videoQualityCaption");
            for (const key of ["quality", "bitrate", "learned-limit", "connection-speed"]) captions.set(key, quality);
            captions.set(BUFFERING_ROW_ID, translate("settings.playback.bufferingAutoCaption"));
            captions.set("audio", translate("settingsManifest.playback.audio_language.description"));
            captions.set("next-episode", translate("settings.playback.nextEpisodeCaption"));
            captions.set("skip-intros", translate("settingsManifest.playback.intro_skip_mode.description"));
            captions.set("skip-recaps", translate("settingsManifest.playback.auto_skip_recap.description"));
            captions.set("skip-credits", translate("settingsManifest.playback.auto_skip_credits.description"));
            captions.set("still-watching", translate("settingsManifest.player.passout_threshold.description"));
        }
        if (category === "playback" && connection.learnedResetError !== undefined) {
            const warning = el("p", "browse-text browse-error settings-warning", connection.learnedResetError);
            warning.setAttribute("role", "alert");
            body.appendChild(warning);
        }
        const speed = category === "playback" ? connection.view : undefined;
        if (speed !== undefined) {
            const item = button("connection-speed", translate("settings.connection.speed"), () => connection.test());
            const copy = el("span", "settings-connection-copy");
            copy.append(el("span", "settings-row-title", translate("settings.connection.speed")), el("span", "settings-connection-line", speed.line));
            item.element.replaceChildren(copy, ...(speed.action === undefined ? [] : [el("span", "settings-row-value", speed.action)]));
            item.element.classList.add("settings-connection-speed");
            if (speed.disabled) item.element.setAttribute("aria-disabled", "true");
            if (speed.testing) item.element.setAttribute("aria-busy", "true");
            const nodes: HTMLElement[] = [item.element];
            // Never ignores the limit the server's budget counts, so Apple drops the sentence (SettingsViewModel.swift:626-632).
            const ignoresLimit = state.effective.get(BUFFERING_MODE_KEY)?.value === "never" && connection.learnedLimit !== undefined;
            if (speed.budget !== undefined && !ignoresLimit) captions.set(item.key, speed.budget);
            if (speed.message !== undefined) {
                const warning = el("p", "browse-text browse-error settings-warning", speed.message);
                warning.setAttribute("role", "alert");
                nodes.push(warning);
            }
            body.append(...nodes);
            rows.push(item);
        }
        if (category === "subtitles") {
            const language = state.loaded && state.definitions.some(def => def.key === SUBTITLE_LANGUAGE_KEY);
            const mode = state.loaded && state.definitions.some(def => def.key === SUBTITLE_MODE_KEY);
            const forced = state.loaded && state.definitions.some(def => def.key === SHOW_FORCED_KEY);
            const fallback = state.explicit.has(SUBTITLE_FALLBACK_KEY);
            if (language || mode || forced || fallback) {
                body.appendChild(el("h3", "settings-section-header", translate("settings.subtitles.tvHeader.profile")));
                const addBehavior = (): void => {
                    const title = translate("settings.control.behavior");
                    const modes: readonly Choice[] = [["off", translate("options.off")], ["auto", translate("options.auto")], ["always", translate("diagnostics.crashReports.always")]];
                    const saved = state.subtitleProfileValue(SUBTITLE_MODE_KEY);
                    const displayed = adjustment.value("subtitle-mode", saved);
                    const item = button("subtitle-mode", title, () => openDialog({ kind: "subtitle-mode" }, rowFocus("subtitle-mode")));
                    const pills = segments(item, title, modes, displayed);
                    item.element.appendChild(stepper(pills, atEdge(modes, displayed, "left"), atEdge(modes, displayed, "right")));
                    registerControl("subtitle-mode", {
                        choices: modes,
                        current: saved,
                        live: false,
                        showPending: value => value !== "always" || Boolean(state.effective.get(SUBTITLE_LANGUAGE_KEY)?.value),
                        waitReady: waitStateIdle,
                        save: value => {
                            if (value === "always") return chooseAlwaysOn();
                            alwaysOnGeneration++;
                            return state.save(SUBTITLE_MODE_KEY, value);
                        },
                    });
                    rows.push(item);
                    body.appendChild(item.element);
                };
                const addLanguage = (picker: "subtitle-language" | "subtitle-fallback-language", disabled: boolean): void => {
                    const key = PICKER_KEYS[picker];
                    const saved = state.subtitleProfileValue(key);
                    const displayed = disabled ? saved : adjustment.value(picker, saved);
                    const format = subtitleLanguageLabel(key);
                    const shown = format(typeof displayed === "string" ? displayed : null);
                    const item = button(picker, pickerLabel(picker), () => { if (!disabled) openPicker(picker); });
                    if (disabled) {
                        item.element.setAttribute("aria-disabled", "true");
                        item.element.style.opacity = "0.45";
                        if (!state.busy && (focus ?? host.focused())?.key === picker) {
                            focus = rowFocus(!state.loaded ? "retry" : language && state.subtitleProfileValue(SUBTITLE_MODE_KEY) !== "off" ? "subtitle-language" : "subtitle-mode");
                        }
                    }
                    const valueNode = el("span", "settings-row-value", shown);
                    const stepChoices: readonly Choice[] = disabled ? [] : [null, ...state.subtitleOptions(key)].map(value => [value, format(value)] as const);
                    if (!disabled && stepChoices.length > 0) {
                        item.element.appendChild(stepper(valueNode, atEdge(stepChoices, displayed, "left"), atEdge(stepChoices, displayed, "right")));
                        registerControl(picker, {
                            choices: stepChoices,
                            current: saved,
                            live: false,
                            waitReady: waitStateIdle,
                            save: value => state.save(key, value),
                        });
                    } else {
                        item.element.appendChild(valueNode);
                    }
                    rows.push(item);
                    body.appendChild(item.element);
                    if (key === SUBTITLE_LANGUAGE_KEY && state.subtitleProfileValue(SUBTITLE_MODE_KEY) !== "off" && state.effective.get(key)?.value === null) {
                        const note = el("p", "settings-value settings-subtitle-note", translate("settings.subtitles.chooseLanguageNote"));
                        note.setAttribute("aria-hidden", "true");
                        item.element.setAttribute("aria-label", `${pickerLabel(picker)}, ${shown}. ${note.textContent}`);
                        body.appendChild(note);
                    }
                };
                if (mode && fallback) addBehavior();
                if (language) addLanguage("subtitle-language", fallback && state.subtitleProfileValue(SUBTITLE_MODE_KEY) === "off");
                if (mode && !fallback) addBehavior();
                if (fallback) addLanguage("subtitle-fallback-language", !state.canChooseSubtitleFallback);
                if (forced) {
                    const on = state.subtitleProfileValue(SHOW_FORCED_KEY) === true;
                    const item = button("subtitle-forced", translate("settings.control.forced"), () => { void state.save(SHOW_FORCED_KEY, !on); });
                    toggle(item, on);
                    rows.push(item);
                    body.appendChild(item.element);
                }
                for (const item of rows) captions.set(item.key, translate("settings.subtitles.languageFooter"));
                if (fallback) captions.set("subtitle-fallback-language", translate("settingsManifest.playback.subtitle_fallback_language.description"));
                const override = subtitleOverride(state);
                if (override !== undefined) body.appendChild(el("p", "settings-value", translate("settings.subtitles.overrideActive", { message: override })));
            }
        }
        if (state.loaded) {
            const logos = choices.find(row => row.id === CHANNEL_LOGOS_ROW_ID);
            if (logos !== undefined && live !== undefined) {
                body.appendChild(el("h3", "settings-section-header", heading("settings.playback.virtualChannels.section")));
                addChoice(logos);
                captions.set(logos.id, translate("settingsManifest.tv.on_screen_logos.description"));
            }
            if (category === "playback") {
                body.appendChild(el("h3", "settings-section-header", heading("settings.playback.audioEpisodesSection")));
                addPicker("audio");
                const episode = nextEpisodeRow();
                if (episode !== undefined) {
                    rows.push(episode);
                    body.appendChild(episode.element);
                    if (episodeRetry) {
                        const retry = button("retry", "Check and retry", () => {
                            // Retry disappears while saving. Keep focus on the row until the result arrives.
                            episode.element.focus({ preventScroll: true });
                            void serializePlayerSetting(AUTO_NEXT_KEY, () => state.retry());
                        });
                        rows.push(retry);
                        body.append(...feedback(), retry.element);
                    }
                }
            }
            for (const row of choices) {
                if (row.id === "appearance-fontSize") body.appendChild(el("h3", "settings-section-header", translate("settings.subtitles.tvHeader.appearance")));
                if (row.member === "sdr") body.appendChild(el("h3", "settings-section-header", translate("settings.subtitles.tvHeader.brightness")));
                if (row.id !== BUFFERING_ROW_ID && row.id !== CHANNEL_LOGOS_ROW_ID && row.id !== "poster-size") addChoice(row);
            }
            if (category === "appearance" && spoilers?.showsSettings === true) {
                for (const [key, text, checked, setting] of [
                    ["spoiler-images", translate("settingsManifest.catalog.hide_unwatched_episode_images.label"), spoilers.settings.hidesImages, "images"],
                    ["spoiler-overviews", translate("settingsManifest.catalog.hide_unwatched_episode_overviews.label"), spoilers.settings.hidesOverviews, "overviews"],
                ] as const) {
                    const item = button(key, text, () => spoilers.toggle(setting));
                    toggle(item, checked);
                    captions.set(key, translate("settings.spoilers.footer"));
                    const unavailable = item.element.getAttribute("aria-disabled") === "true" || !spoilers.allowsEditing;
                    item.element.setAttribute("aria-disabled", String(unavailable));
                    rows.push(item);
                    body.appendChild(item.element);
                }
                const message = spoilers.footer;
                if (message) body.appendChild(el("p", "settings-value", message));
            }
            if (category === "playback") {
                const stillWatching = actions?.stillWatching;
                if (stillWatching !== undefined) {
                    const stillTitle = translate("settingsManifest.player.passout_threshold.label");
                    const stillChoices: readonly Choice[] = STILL_WATCHING_CHOICES.map(count => [count, stillWatchingLabel(count)] as const);
                    const savedStill = stillWatching.value;
                    const displayedStill = Number(adjustment.value("still-watching", savedStill));
                    const stillItem = button("still-watching", stillTitle, () => openDialog({ kind: "still-watching", preference: stillWatching }, rowFocus("still-watching")));
                    stillItem.element.replaceChildren(
                        el("span", "settings-row-title", stillTitle),
                        stepper(el("span", "settings-row-value", stillWatchingLabel(displayedStill)), atEdge(stillChoices, displayedStill, "left", "ascending"), atEdge(stillChoices, displayedStill, "right", "ascending")),
                    );
                    registerControl("still-watching", {
                        choices: stillChoices,
                        current: savedStill,
                        live: false,
                        order: "ascending",
                        failed: () => false,
                        save: value => { stillWatching.set(Number(value)); render(rowFocus("still-watching")); },
                    });
                    rows.push(stillItem);
                    body.appendChild(stillItem.element);
                }
                // Apple TVPlaybackSettingsView: a Video group, then an Audiobooks group, each offered only with its pair. The Video help line is Android TV's
                // `footerVideo`, not Apple TV's `footerVideoAppleTv`, which names the Siri Remote that a Samsung TV does not have.
                const skipGroups = [
                    { header: translate("settings.playback.tvHeader.video"), ids: ["seek-back", "seek-forward"], footer: translate("settings.skipIntervals.footerVideo") },
                    { header: translate("settings.playback.tvHeader.audiobooks"), ids: ["audiobook-seek-back", "audiobook-seek-forward"], footer: translate("settings.skipIntervals.footerAudiobook") },
                ] as const;
                // The Audiobooks group shows only where Browse offers audiobooks, which it marks by passing the Show Audiobooks choice.
                for (const group of actions?.showAudiobooks === undefined ? skipGroups.slice(0, 1) : skipGroups) {
                    const skipRows = group.ids.filter(id => state.definitions.some(def => def.key === PICKER_KEYS[id]));
                    if (skipRows.length === 0) continue;
                    body.appendChild(el("h3", "settings-section-header", group.header));
                    for (const id of skipRows) {
                        const key = PICKER_KEYS[id];
                        const saved = state.effective.get(key)?.value ?? (id.endsWith("back") ? 10 : 30);
                        const displayed = adjustment.value(id, saved);
                        const skipChoices: readonly Choice[] = (state.definitions.find(def => def.key === key)?.options ?? []).map(option => [option.value, label(option.value, key)] as const);
                        const item = button(id, pickerLabel(id), () => openPicker(id));
                        const valueNode = el("span", "settings-row-value", label(displayed, key));
                        item.element.replaceChildren(
                            el("span", "settings-row-title", pickerLabel(id)),
                            skipChoices.length > 0 ? stepper(valueNode, atEdge(skipChoices, displayed, "left"), atEdge(skipChoices, displayed, "right")) : valueNode,
                        );
                        registerControl(id, {
                            choices: skipChoices,
                            current: saved,
                            live: false,
                            waitReady: waitStateIdle,
                            save: value => state.save(key, value),
                        });
                        rows.push(item); body.appendChild(item.element);
                    }
                    for (const id of skipRows) captions.set(id, group.footer);
                }
                const hasHdr = state.definitions.some(def => def.key === HDR_KEY);
                if (hasHdr || state.playbackOverrides.length) body.appendChild(el("h3", "settings-section-header", heading("settings.playback.advanced")));
                if (hasHdr) {
                    const hdrOn = state.effective.get(HDR_KEY)?.value === true;
                    const item = button("hdr", translate("settingsManifest.player.hdr_enabled.label"), () => { void state.save(HDR_KEY, !hdrOn); });
                    toggle(item, hdrOn);
                    rows.push(item);
                    body.appendChild(item.element);
                    captions.set(item.key, HDR_FOOTER);
                }
                if (state.playbackOverrides.length > 0) {
                    const reset = button("reset-playback", translate("settings.playback.resetForDevice"), () => {
                        if (!state.canRetry) state.error = undefined;
                        openDialog({ kind: "playback-reset" }, rowFocus("reset-playback"));
                    });
                    reset.element.classList.add("settings-destructive");
                    reset.element.prepend(navigationIcon("reset"));
                    rows.push(reset);
                    body.appendChild(reset.element);
                    captions.set(reset.key, translate("settings.playback.resetForDeviceCaption"));
                }
            }
            if (category === "subtitles") {
                const style = state.definitions.some(def => def.key === APPEARANCE_KEY);
                const brightness = state.definitions.some(def => def.key === BRIGHTNESS_KEY);
                if (style || brightness) {
                    const appearance = currentSubtitleAppearance();
                    const { preview, text } = createSubtitlePreview(appearance);
                    dock.appendChild(preview);
                    const levels = currentBrightness();
                    if (brightness) {
                        const range = el("div", "settings-ranges");
                        const sdr = el("span", "", translate("settings.subtitles.previewSdr"));
                        const hdr = el("span", "", translate("settings.subtitles.previewHdr"));
                        const percent = el("span", "settings-percent");
                        range.append(sdr, hdr);
                        dock.append(range, percent);
                        const showRange = (next: SubtitleRange): void => {
                            previewRange = next;
                            dock.dataset.range = next;
                            sdr.setAttribute("aria-current", String(next === "sdr"));
                            hdr.setAttribute("aria-current", String(next === "hdr"));
                            percent.textContent = percentText(levels[next] ?? 100);
                            paintSubtitlePreview(preview, text, appearance);
                        };
                        showRange(previewRange);
                        for (const item of rows) {
                            if (item.key === "brightness-sdr" || item.key === "brightness-hdr") {
                                item.element.addEventListener("focus", () => showRange(item.key === "brightness-hdr" ? "hdr" : "sdr"));
                            }
                        }
                    }
                    if (isLowLegibilitySubtitleAppearance(appearance) || (levels.sdr ?? 100) < 30 || (levels.hdr ?? 100) < 30) {
                        const warning = el("p", "settings-low-legibility", translate("settings.subtitles.lowLegibility"));
                        warning.prepend(menuIcon("settings-warning"));
                        dock.appendChild(warning);
                    }
                }
                const device = state.subtitleDeviceOverride;
                const scope = device ? translateTv("settings.subtitles.scopeDeviceOnlyAppleTv") : translate("settings.subtitles.scopeProfile");
                if (state.subtitleDeviceKeys().length) {
                    const item = button("subtitle-device", translate("settings.subtitles.thisDeviceOnly"), () => { void state.setSubtitleDevice(!device); });
                    toggle(item, device);
                    rows.push(item);
                    body.appendChild(item.element);
                    captions.set(item.key, translate(device ? "settings.subtitles.thisDeviceOnlyOnCaption" : "settings.subtitles.thisDeviceOnlyOffCaption"));
                }
                if (style) {
                    const reset = button("reset-appearance", translate("settings.subtitles.resetStyle"), () => { if (!state.canRetry) state.error = undefined; openDialog({ kind: "appearance-reset" }, rowFocus("reset-appearance")); });
                    reset.element.classList.add("settings-destructive");
                    reset.element.prepend(navigationIcon("reset"));
                    rows.push(reset);
                    body.appendChild(reset.element);
                    captions.set(reset.key, brightness ? `${scope} ${translate("settings.subtitles.resetStyleMessage")}` : subtitleResetMessage());
                }
            }
        }
        if (category === "general" && (actions?.showAudiobooks || experimental || offersNotInterested)) {
            body.appendChild(el("h3", "settings-section-header", heading("settings.section.features")));
        }
        if (category === "general" && actions?.showAudiobooks !== undefined) {
            // Audiobooks is a local opt-in on this TV per profile.
            const audiobooks = actions.showAudiobooks;
            const on = audiobooks.value;
            const item = button("show-audiobooks", translate("settings.general.audiobooksTitle"), () => { audiobooks.set(!audiobooks.value); render({ zone: "settings-rows", key: "show-audiobooks" }); });
            toggle(item, on);
            rows.push(item);
            body.appendChild(item.element);
            captions.set(item.key, translate("settings.general.audiobooksSubtitle"));
        }
        if (category === "general" && experimental !== undefined) {
            for (const feature of EXPERIMENTAL_FEATURES) {
                const on = experimental.isEnabled(feature.id);
                const key = `experimental-${feature.id}`;
                const item = actionButton(key, translate(FEATURE_TITLES[feature.id]), () => {
                    const party = actions?.watchParty;
                    if (feature.id === "watchParty" && on && party?.state.room !== undefined) {
                        openDialog({ kind: "leave-watch-party", party, features: experimental }, rowFocus(key));
                        return;
                    }
                    experimental.setEnabled(feature.id, !on);
                    render(rowFocus(key));
                });
                toggle(item, on);
                rows.push(item); body.appendChild(item.element);
                captions.set(key, translate("settings.general.watchPartySubtitle"));
            }
        }
        if (category === "general" && offersNotInterested && actions !== undefined) {
            const item = actionButton("not-interested", translate("settings.notInterested.title"), () => {
                adjustment.cancel();
                host.stop();
                container.hidden = true;
                actions.openNotInterested();
            });
            item.element.classList.add("settings-server-action");
            item.element.appendChild(settingsChevron());
            captions.set(item.key, translate("settings.notInterested.summary"));
            rows.push(item);
            body.appendChild(item.element);
        }
        if (category === "general") {
            // Tizen-only owner setting (docs/parity-decisions.md); hardcoded English like Automatic Error Reports.
            const on = performanceMode();
            const item = button("performance-mode", "Performance Mode", () => { setPerformanceMode(!performanceMode()); render({ zone: "settings-rows", key: "performance-mode" }); });
            toggle(item, on);
            rows.push(item);
            body.append(el("h3", "settings-section-header", "PERFORMANCE"), item.element);
            captions.set(item.key, "Turns off backgrounds and animations outside the player for smoother navigation on slower TVs.");
        }
        if (state.loaded && rows.length === 0) body.appendChild(el("p", "browse-text settings-empty", "No supported settings in this category."));
        const retries = episodeRetry ? [] : retryButton(state.retryingSubtitleDevice ? () => render({ zone: "settings-rows", key: "subtitle-device" }) : undefined);
        rows.push(...retries);

        body.classList.add("settings-controls");
        const failedRow = rows.find(item => item.key === appearanceError);
        if (failedRow) failedRow.element.after(...feedback(), ...retries.map(item => item.element));
        else body.appendChild(zoneNode("settings-controls", retries));
        // Remote order follows the visible order, including connected Retry controls.
        rows.sort((a, b) => a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
        const panes = el("div", "settings-panes");
        const rail = zoneNode("settings-categories", categories);
        rail.prepend(el("h1", "browse-title", translate("settings.title")));
        if (dock.childElementCount) {
            const split = el("div", "settings-split");
            split.append(body, dock);
            detail.appendChild(split);
        } else detail.appendChild(body);
        const help = el("div", "settings-help");
        const summary = translate(CATEGORIES[category].subtitle);
        const description = el("span", "settings-help-text", summary);
        const hint = el("span", "settings-help-hint");
        description.id = "settings-caption";
        help.append(description, hint);
        for (const item of rows) {
            if (!item.element.hasAttribute("aria-describedby")) item.element.setAttribute("aria-describedby", description.id);
            item.element.addEventListener("focus", () => {
                setFocusedRow(item.key);
                description.textContent = captions.get(item.key) ?? summary;
                hint.textContent = translate("settings.picker.backToClose");
            });
        }
        for (const item of categories) item.element.addEventListener("focus", () => {
            setFocusedRow(undefined);
            description.textContent = summary;
            hint.textContent = "";
        });
        detail.appendChild(help);
        panes.append(rail, detail);
        paneSnapshot = panes;
        const previousFocus = host.focused();
        if (episodeRetry && previousFocus?.key === "next-episode") focus = { zone: "settings-rows", key: "retry" };
        if (focus?.key === "reset-playback" && !rows.some(row => row.key === "reset-playback")) {
            const above = rows[rows.length - 1];
            focus = above ? { zone: "settings-rows", key: above.key } : { zone: "settings-categories", key: category };
        }
        // Once Use Synced TV Settings clears the device override and disappears, focus moves to Poster Size.
        const nextFocus = focus === undefined && previousFocus?.zone === "settings-rows" && previousFocus.key === "use-synced-tv"
            && !rows.some(item => item.key === "use-synced-tv") && rows.some(item => item.key === "poster-size")
            ? { zone: "settings-rows", key: "poster-size" }
            : focus;
        host.show({ name: "settings", content: [panes], zones: [
            // The rail is a focus section too: Up at the profile card and Down at Sign Out stay in it.
            { id: "settings-categories", layout: "column", up: "settings-categories", down: "settings-categories", right: "settings-rows", items: categories },
            // A save in flight blocks every row's press, so only then do the rows stay reachable (Apple's view models ignore presses while saving).
            // Apple's panes are focus sections: Up at the first row and Down at the last stay in the pane, and only Left leaves it.
            { id: "settings-rows", layout: "column", left: "settings-categories", up: "settings-rows", down: "settings-rows", skipDisabled: !state.busy, items: rows },
        ], focus: { zone: "settings-categories", key: category }, back }, nextFocus);
        const landed = host.focused();
        setFocusedRow(landed?.zone === "settings-rows" ? landed.key : undefined);
        if (category === "appearance" && body.querySelector(":focus + .settings-warning")) host.revealFocused();
    }
    connection.start();
    // Asked once as Settings opens: a focus move must not start a request. A failure is asked again on the next visit.
    if (actions !== undefined) {
        const { signal } = capability;
        session.call({ ...operations.notInterestedCapability(), profileScoped: true, signal }).then(offered => {
            if (signal.aborted || !offered) return;
            offersNotInterested = true;
            render(host.focused());
        }, () => { /* The row stays hidden. */ });
    }
    // Asked here, not as Playback takes focus: a focus move must not start a request.
    if (actions?.liveTV?.() !== undefined) void refreshLiveBuffer();
    host.listen();
    render();
    void state.load();
    return { destroy, resume() {
        container.hidden = false;
        host.listen();
        render({ zone: "settings-rows", key: "not-interested" });
    } };
}

const SUBTITLE_OVERRIDE = { profile_client: "settings.profilePrefs.overrideFamily", profile_device: "settings.profilePrefs.overrideDevice", profile_library: "settings.profilePrefs.overrideLibrary", profile_series: "settings.profilePrefs.overrideSeries" } as const satisfies Readonly<Record<string, MessageKey>>;

function subtitleOverride(state: SettingsState): string | undefined {
    const scopes = new Set<string>();
    for (const key of SUBTITLE_PROFILE_KEYS) {
        const source = state.effective.get(key)?.source;
        if (source === undefined || source === "profile" || source === "account" || source === "default") continue;
        scopes.add(source);
    }
    if (scopes.size === 0) return undefined;
    if (scopes.size > 1) return translate("settings.profilePrefs.overrideSeveral");
    const [scope] = [...scopes];
    if (scope === undefined) return undefined;
    return translate(scope in SUBTITLE_OVERRIDE ? SUBTITLE_OVERRIDE[scope as keyof typeof SUBTITLE_OVERRIDE] : "settings.profilePrefs.overrideOther");
}
