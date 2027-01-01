// silo-apple b4da090b TVHomeCustomizeOverlay.swift: TVHomeCustomizeOverlay, TVArrangeRowCard, TVAddRowModal, the Home Options
// popover and TVHomeSectionsSettingsSheet. AGPL-3.0-or-later.

import { profileSectionOperations } from "../api/profileSectionOperations.ts";
import type { RequestSpec } from "../api/http.ts";
import type { HomeSection, UserLibrary } from "../contracts/v2/catalog.ts";
import { displayTitle, type ProfileSectionSetting, type ProfileSectionsScope } from "../contracts/v2/profileSections.ts";
import { HIDE_WATCHED_KEY, HOME_PREFERENCE_KEYS, NEW_RELEASES_FIRST_KEY, NEXT_UP_MODE_KEY, type SettingValue } from "../contracts/v2/settings.ts";
import { groupedCount } from "../i18n/format.ts";
import { serverText, translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { loadAddRowCatalog, type AddRowCatalog } from "./addRowCatalog.ts";
import { addRowTarget, addRowView } from "./addRowModal.ts";
import { FocusHost, type FocusItem, type FocusTarget } from "./browseFocus.ts";
import { actionButton, artwork, sectionTitle, surfaceArtwork, zoneNode } from "./browseViews.ts";
import { artworkMark } from "./defaultArtwork.ts";
import { blurEpisodeStill, hidesCardImage, type EpisodeSpoilerSettings } from "./episodeSpoilers.ts";
import { errorMessage, errorState, writeMayHaveApplied } from "./errorState.ts";
import { remoteKey } from "./keys.ts";
import { el, loadingSpinner } from "./screen.ts";
import {
    canReset, footerActions, hiddenRows, initialEditorState, isEntryPresent, nextSave, reduceEditor, resetDue, rowOptions, visibleRows,
    type EditorAction, type EditorFocus, type FooterAction, type PendingSave, type RowOption, type RowsEditorState,
} from "./rowsEditorState.ts";
import { uuidV4 } from "./watchPartyApi.ts";

/** A page whose rows Settings › Appearance customizes; `name` titles a library page. */
export interface RowsEditorPage {
    readonly scope: ProfileSectionsScope;
    readonly name?: string | undefined;
}

export type HomePreferenceKey = (typeof HOME_PREFERENCE_KEYS)[number];

/** Home Options' settings, read and written through Settings' own state (`HomePreferencesModel`). */
export interface HomePreferences {
    /** The effective value, or undefined while unread. */
    value(key: HomePreferenceKey): SettingValue | undefined;
    /** Whether the profile may change it now, as Settings decides for its own rows. */
    canEdit(key: HomePreferenceKey): boolean;
    save(key: HomePreferenceKey, value: SettingValue): void;
    readonly error: string | undefined;
    /** A Settings write is out: rows stay focusable but ignore presses until it lands, as Settings' own rows do. */
    readonly busy: boolean;
    retry(): void;
}

export interface RowsEditorOptions {
    readonly page: RowsEditorPage;
    /** The libraries the profile sees, whose collections Add Row offers. */
    readonly libraries: readonly UserLibrary[];
    /** Home Options; only Home has them. */
    readonly preferences?: HomePreferences | undefined;
    /** The page's rows as last loaded, so row cards show artwork at once (`cachedSections`). Never read for this. */
    readonly sections: readonly HomeSection[];
    readonly baseUrl: string;
    readonly spoilers: EpisodeSpoilerSettings;
    /** After saves settle; `changed` asks the page to reload its rows. */
    readonly close: (changed: boolean) => void;
    readonly newId?: () => string;
}

const ROWS = "rows-editor-rows";
const FOOTER = "rows-editor-footer";
const OPTIONS = "rows-editor-options";
const POPOVER_TRIGGERS = { "next-up-mode": "next-up", reset: "reset-confirm" } as const;
const FILMSTRIP_POSTERS = 4;
const OPTION_LABELS = { "toggle-visibility": "", "move-top": "home.customize.moveToTop", "move-bottom": "home.customize.moveToBottom", delete: "home.customize.deleteRow" } as const;
const OPTION_ICONS = { "move-top": "M5 3H19M12 21V8M6 14 12 8 18 14", "move-bottom": "M5 21H19M12 3V16M6 10 12 16 18 10", delete: "M4 6H20M9 6V3H15V6M6 6 7 21H17L18 6M10 10V17M14 10V17" } as const;
const EYE = "M2 12C5 6 9 4 12 4S19 6 22 12C19 18 15 20 12 20S5 18 2 12ZM12 9A3 3 0 1 0 12 15 3 3 0 1 0 12 9Z";
const EYE_SLASH = `${EYE}M3 3 21 21`;
const HANDLE = "M4 7H20M4 12H20M4 17H20";
const PLUS = "M12 5V19M5 12H19";
const ELLIPSIS = "M12 2A10 10 0 1 0 12 22 10 10 0 1 0 12 2ZM7.5 12H7.6M12 12H12.1M16.5 12H16.6";
const RETRY = "M20 12A8 8 0 1 1 17.7 6.3M20 4V9H15";
const CHECK = "M5 12 10 17 19 7";
const FORWARD_END = "M5 5 15 12 5 19ZM18 5V19";
const SPARKLES = "M12 3 13.8 9.2 20 11 13.8 12.8 12 19 10.2 12.8 4 11 10.2 9.2Z";
const RESET = "M4 12A8 8 0 1 0 6.3 6.3M4 4V9H9";
const TRASH = "M4 6H20M9 6V3H15V6M6 6 7 21H17L18 6M10 10V17M14 10V17";

/** A Home Options row, as Apple's `TVActionPopoverItem`. */
interface PopoverItem {
    readonly key: string;
    readonly title: string;
    readonly detail?: string | undefined;
    readonly icon?: string;
    /** A switch's state, or whether a submenu's choice is the chosen one. */
    readonly selected?: boolean;
    readonly enabled: boolean;
    readonly submenu?: boolean;
    readonly startsSection?: boolean;
    readonly action: () => void;
}

export function mountRowsEditor(root: HTMLElement, session: NativeSession, options: RowsEditorOptions): { destroy(): void; refresh(): void } {
    const container = el("section", "browse rows-editor");
    container.setAttribute("aria-label", pageTitle(options.page));
    root.appendChild(container);
    const host = new FocusHost(container);
    const controller = new AbortController();
    const scope = options.page.scope;
    const resolved = new Map(options.sections.map(section => [section.id, section]));
    const newId = options.newId ?? uuidV4;
    const preferences = scope.kind === "home" ? options.preferences : undefined;
    let state = initialEditorState();
    let torn = false;
    let catalog: AddRowCatalog | undefined;
    let catalogSequence = 0;

    const destroy = (): void => {
        if (torn) return;
        torn = true;
        controller.abort();
        stopAuthority();
        container.removeEventListener("keydown", compositeKeys, true);
        host.destroy();
        container.remove();
    };
    const stopAuthority = session.onAuthorityChange(destroy);

    const call = <T>(spec: RequestSpec<T>): Promise<T> => session.call({ ...spec, profileScoped: true, signal: controller.signal });
    const load = (generation: number): void => {
        Promise.all([call(profileSectionOperations.getProfileSectionSettings(scope)), call(profileSectionOperations.listProfileSectionOverrides(scope))]).then(
            ([rows, saved]) => dispatch({ type: "loaded", load: generation, rows, saved }),
            (error: unknown) => dispatch({ type: "loadFailed", load: generation, message: errorMessage(errorState(error)) }),
        );
    };
    const send = (pending: PendingSave): void => {
        session.call({ ...profileSectionOperations.replaceProfileSectionOverrides(pending.overrides, scope), profileScoped: true, replayAfterRefresh: false, signal: controller.signal }).then(
            () => dispatch({ type: "saveSucceeded" }),
            (error: unknown) => dispatch({ type: "saveFailed", message: errorMessage(errorState(error)), uncertain: writeMayHaveApplied(error) }),
        );
    };

    const sendReset = (): void => {
        session.call({ ...profileSectionOperations.resetProfileSectionOverrides(scope), profileScoped: true, replayAfterRefresh: false, signal: controller.signal }).then(
            () => dispatch({ type: "resetSucceeded" }),
            (error: unknown) => dispatch({ type: "resetFailed", message: errorMessage(errorState(error)), uncertain: writeMayHaveApplied(error) }),
        );
    };
    // Add Row reads its sources each time it opens (`loadPickerCatalogIfNeeded(force: true)`), keeping the last answer meanwhile.
    const loadCatalog = (): void => {
        const sequence = ++catalogSequence;
        loadAddRowCatalog(call, scope, options.libraries).then(result => {
            if (torn || sequence !== catalogSequence) return;
            catalog = result;
            render();
        }, (error: unknown) => {
            if (torn || sequence !== catalogSequence) return;
            const message = errorMessage(errorState(error));
            catalog = { recipes: [], personal: [], personalError: message, server: [], serverError: message };
            render();
        });
    };

    function dispatch(action: EditorAction): void {
        if (torn) return;
        const before = state;
        state = reduceEditor(state, action);
        if (state.closed) {
            destroy();
            options.close(state.changed);
            return;
        }
        if (state.load !== before.load) load(state.load);
        if (state.overlay.kind === "add-row" && before.overlay.kind !== "add-row") loadCatalog();
        const pending = nextSave(state, newId);
        if (pending !== undefined) {
            state = reduceEditor(state, { type: "saveStarted", save: pending });
            send(pending);
        }
        if (resetDue(state)) {
            state = reduceEditor(state, { type: "resetStarted" });
            sendReset();
        }
        render(before);
    }

    const compositeKeys = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        // TVActionPopoverMenu: Right enters a submenu from its row, Left leaves it.
        if (state.overlay.kind === "options" && key === "right") {
            const focused = host.focused()?.key;
            const item = popoverItems().find(candidate => candidate.key === focused);
            if (item?.submenu === true && item.enabled) {
                event.preventDefault();
                item.action();
            }
            return;
        }
        if ((state.overlay.kind === "next-up" || state.overlay.kind === "reset-confirm") && key === "left") {
            event.preventDefault();
            dispatch({ type: "back" });
            return;
        }
        if (state.overlay.kind !== "none") return;
        if (key === "up" || key === "down" || key === "left" || key === "right") {
            event.preventDefault();
            dispatch({ type: "move", direction: key });
        } else if (key === "play_pause" || key === "play" || key === "pause") {
            event.preventDefault();
            dispatch({ type: "playPause" });
        }
    };
    container.addEventListener("keydown", compositeKeys, true);

    const titleOf = (row: ProfileSectionSetting): string => {
        const section = resolved.get(row.id);
        const shown = section === undefined ? "" : sectionTitle(section).trim();
        return shown !== "" ? shown : serverText(displayTitle(row), row.titleKey, row.titleArgs);
    };

    function render(before?: RowsEditorState): void {
        const back = (): void => dispatch({ type: "back" });
        const overlay = state.overlay;
        const opened = before !== undefined && before.overlay !== overlay;
        if (overlay.kind === "add-row") {
            // A full-screen cover, as Apple's `fullScreenCover`: the list is not drawn behind it.
            const { content, zones } = addRowView({
                source: overlay.source, catalog, saveError: state.saveError, baseUrl: options.baseUrl, symbol,
                isAdded: entry => isEntryPresent(state, entry),
                add: entry => dispatch({ type: "addRow", entry, id: newId() }),
                chooseSource: source => dispatch({ type: "chooseSource", source }),
                retry: loadCatalog,
                done: back,
            });
            const focus = opened ? addRowTarget(overlay.focus, zones) : undefined;
            host.show({ name: "rows-editor", content: [content], zones, focus: addRowTarget({ zone: "sources", key: overlay.source }, zones), back }, focus);
            return;
        }
        const rows = rowItems();
        const actions = footerActions(state).map(footerButton);
        const page = el("div", "rows-editor-page");
        if (state.grab !== undefined) page.classList.add("is-grabbing");
        page.append(banner(), ...errors(), body(rows), zoneNode("rows-editor-footer", actions));
        if (overlay.kind === "none") {
            const focus = target(state.focus);
            host.show({ name: "rows-editor", content: [page], zones: [
                { id: ROWS, layout: "column", items: rows },
                { id: FOOTER, layout: "row", items: actions },
            ], focus, back }, focus);
            return;
        }
        // An open popover takes focus and the page behind takes no keys (`compositeContent.disabled(isOverlayOpen)`).
        page.inert = true;
        page.setAttribute("aria-hidden", "true");
        page.querySelectorAll("[data-focus]").forEach(node => node.removeAttribute("data-focus"));
        const { panel, items } = overlay.kind === "row-options" ? optionsPanel(overlay.id) : popoverPanel();
        const saving = overlay.kind !== "row-options" && preferences?.busy === true;
        const enabled = saving ? items : items.filter(item => item.element.getAttribute("aria-disabled") !== "true");
        const returning = before?.overlay.kind === "next-up" ? "next-up-mode" : before?.overlay.kind === "reset-confirm" ? "reset" : undefined;
        const first = items.find(item => item.key === returning) ?? enabled.find(item => item.element.getAttribute("aria-checked") === "true") ?? enabled[0] ?? items[0];
        const opening = opened && first !== undefined ? { zone: OPTIONS, key: first.key } : undefined;
        const scrim = el("div", "rows-editor-scrim");
        scrim.appendChild(panel);
        host.show({ name: "rows-editor", content: [page, scrim], zones: [
            { id: OPTIONS, layout: "column", up: OPTIONS, down: OPTIONS, skipDisabled: !saving, items },
        ], focus: opening, back }, opening);
    }

    function banner(): HTMLElement {
        const grabbed = state.grab === undefined ? undefined : state.rows.find(row => row.id === state.grab?.id);
        const node = el("div", "rows-editor-banner");
        if (grabbed !== undefined) node.classList.add("is-moving");
        const copy = el("div", "rows-editor-banner-copy");
        copy.append(
            el("h1", "rows-editor-title", grabbed === undefined ? pageTitle(options.page) : translate("home.customize.a11yReorderRow", { row: titleOf(grabbed) })),
            el("p", "rows-editor-subtitle", translate(grabbed === undefined ? "home.customize.tvSubtitle" : "home.customize.tvMovingSubtitle")),
        );
        node.append(symbol(grabbed === undefined ? HANDLE : "M12 3V21M8 7 12 3 16 7M8 17 12 21 16 17", "rows-editor-banner-icon"), copy);
        if (state.inFlight !== undefined) {
            const saving = el("div", "rows-editor-saving");
            saving.setAttribute("role", "status");
            saving.append(loadingSpinner(), el("span", "", translate("settings.saving")));
            node.appendChild(saving);
        }
        return node;
    }

    /** `bannerErrors` without Home Options' error: Settings' error covers the whole page, so it shows on Options' Retry row only. */
    function errors(): HTMLElement[] {
        if (state.saveError === undefined || (state.phase.kind === "failed" && state.phase.message === state.saveError)) return [];
        const node = el("div", "rows-editor-error");
        node.setAttribute("role", "alert");
        node.append(symbol("M12 3 22 20H2ZM12 10V14M12 17V17.5", "rows-editor-error-icon"), el("span", "", state.saveError));
        return [node];
    }

    function body(items: readonly FocusItem[]): HTMLElement {
        const phase = state.phase;
        if (phase.kind === "loading") {
            const node = el("div", "rows-editor-status");
            node.setAttribute("role", "status");
            node.append(loadingSpinner(), el("p", "", translate("common.loading")));
            return node;
        }
        if (phase.kind === "failed") {
            const node = el("div", "rows-editor-status rows-editor-failed");
            node.setAttribute("role", "alert");
            node.append(symbol("M12 3 22 20H2ZM12 10V14M12 17V17.5", "rows-editor-failed-icon"), el("p", "", phase.message));
            return node;
        }
        const list = el("div", "rows-editor-list");
        list.dataset.scrollKey = "rows-editor-list";
        const hidden = hiddenRows(state);
        const visibleCount = visibleRows(state).length;
        for (const item of items.slice(0, visibleCount)) list.appendChild(item.element);
        if (state.hiddenExpanded && hidden.length > 0) {
            const header = el("div", "rows-editor-hidden-header");
            header.append(symbol(EYE_SLASH, "rows-editor-hidden-icon"), el("span", "", hiddenRowsLabel(hidden.length)));
            list.appendChild(header);
            for (const item of items.slice(visibleCount)) list.appendChild(item.element);
        }
        return list;
    }

    function rowItems(): FocusItem[] {
        const visible = visibleRows(state);
        const rows = state.phase.kind !== "ready" ? [] : [...visible, ...(state.hiddenExpanded ? hiddenRows(state) : [])];
        return rows.map(row => rowCard(row, row.hidden ? undefined : visible.indexOf(row), visible.length));
    }

    function rowCard(row: ProfileSectionSetting, index: number | undefined, total: number): FocusItem {
        const grabbed = state.grab?.id === row.id;
        const title = titleOf(row);
        const item = actionButton(row.id, title, () => dispatch({ type: "select", target: { zone: "rows", key: row.id } }));
        const card = item.element;
        card.classList.add("rows-editor-row");
        if (grabbed) card.classList.add("is-grabbed");
        if (row.hidden) card.classList.add("is-hidden");
        const handle = el("span", "rows-editor-handle");
        if (grabbed) {
            handle.append(
                symbol("M6 15 12 9 18 15", (index ?? 0) > 0 ? "rows-editor-chevron" : "rows-editor-chevron is-end"),
                symbol("M6 9 12 15 18 9", (index ?? 0) + 1 < total ? "rows-editor-chevron" : "rows-editor-chevron is-end"),
            );
        } else {
            handle.append(symbol(row.hidden ? EYE_SLASH : HANDLE, "rows-editor-handle-icon"));
        }
        const copy = el("span", "rows-editor-row-copy");
        const badge = el("span", row.isCustom ? "rows-editor-badge is-custom" : "rows-editor-badge", translate(row.isCustom ? "home.customize.badgeYours" : "account.server"));
        copy.append(el("span", "rows-editor-row-title", title), badge);
        const count = itemCount(row);
        if (count !== undefined) copy.appendChild(el("span", "rows-editor-row-count", count));
        const cue = el("span", "rows-editor-cue");
        if (grabbed) cue.appendChild(symbol("M12 3V21M8 7 12 3 16 7M8 17 12 21 16 17", "rows-editor-move-icon"));
        else if (row.hidden) cue.appendChild(el("span", "rows-editor-show", translate("home.customize.showRow")));
        cue.appendChild(symbol(row.hidden ? EYE_SLASH : EYE, "rows-editor-eye"));
        card.replaceChildren(handle, filmstrip(row), copy, cue);
        const label = [title, ...(index === undefined ? [translate("home.customize.showRow")] : [`${index + 1}/${total}`]), badge.textContent ?? "", ...(count === undefined ? [] : [count])];
        card.setAttribute("aria-label", label.join(", "));
        return item;
    }

    function filmstrip(row: ProfileSectionSetting): HTMLElement {
        const strip = el("span", "rows-editor-filmstrip");
        const section = resolved.get(row.id);
        const posters = section === undefined ? [] : section.collections !== undefined && section.collections.length > 0
            ? section.collections.slice(0, FILMSTRIP_POSTERS).flatMap(collection => collection.posterUrl ? [{ url: collection.posterUrl, thumbhash: collection.posterThumbhash, hides: false }] : [])
            : section.items.slice(0, FILMSTRIP_POSTERS).flatMap(card => {
                const url = card.posterUrl || card.backdropUrl;
                if (!url) return [];
                const hides = hidesCardImage(card, options.spoilers, !card.posterUrl);
                return [{ url, thumbhash: hides ? undefined : card.posterUrl ? card.posterThumbhash : card.backdropThumbhash, hides }];
            });
        if (posters.length === 0) {
            strip.classList.add("is-empty");
            strip.appendChild(artworkMark("film", "rows-editor-filmstrip-symbol"));
            return strip;
        }
        for (const poster of posters) {
            const art = artwork("rows-editor-poster", poster.url, options.baseUrl, surfaceArtwork("film"), poster.thumbhash);
            if (poster.hides) blurEpisodeStill(art);
            strip.appendChild(art);
        }
        return strip;
    }

    function itemCount(row: ProfileSectionSetting): string | undefined {
        const section = resolved.get(row.id);
        if (section === undefined) return undefined;
        const count = section.collections !== undefined && section.collections.length > 0 ? section.collections.length : section.totalCount ?? section.items.length;
        return count > 0 ? translate("collections.itemCount", { count, count_text: groupedCount(count) }) : undefined;
    }

    function footerButton(action: FooterAction): FocusItem {
        const label = footerTitle(action);
        const item = actionButton(action, label, () => dispatch({ type: "select", target: { zone: "footer", key: action } }));
        item.element.classList.add("rows-editor-pill");
        if (action === "done") item.element.classList.add("is-done");
        const path = { retry: RETRY, "add-row": PLUS, "hidden-rows": EYE_SLASH, options: ELLIPSIS, done: CHECK }[action];
        item.element.replaceChildren(symbol(path, "rows-editor-pill-icon"), el("span", "", label));
        return item;
    }

    /** `footerTitle`: Home's Options carry its display preferences; a library page's are only its layout actions. */
    function footerTitle(action: FooterAction): string {
        switch (action) {
            case "retry": return translate("common.retry");
            case "add-row": return translate("home.customize.addRow");
            case "hidden-rows": return hiddenRowsLabel(hiddenRows(state).length);
            case "options": return translate(scope.kind === "home" ? "home.customize.options" : "home.customize.optionsTitle");
            case "done": return translate("common.done");
        }
    }

    /** `homeOptionsItems`, or a submenu's rows: Next Up Mode's two modes, or Reset's confirmation. */
    function popoverItems(): readonly PopoverItem[] {
        const onOff = (on: boolean): string => translate(on ? "settings.on" : "settings.off");
        const canEdit = (key: HomePreferenceKey): boolean => preferences?.canEdit(key) === true;
        const mode = preferences?.value(NEXT_UP_MODE_KEY) === "separate" ? "separate" : "combined";
        if (state.overlay.kind === "next-up") {
            return (["combined", "separate"] as const).map(choice => ({
                key: `nextup:${choice}`,
                title: translate(choice === "combined" ? "settingsManifest.ui.next_up_mode.option.combined" : "home.customize.nextUpSeparate"),
                detail: translate(choice === "combined" ? "home.customize.nextUpCombinedSubtitle" : "home.customize.nextUpSeparateSubtitle"),
                selected: mode === choice, enabled: canEdit(NEXT_UP_MODE_KEY),
                action: () => {
                    if (choice !== mode) preferences?.save(NEXT_UP_MODE_KEY, choice);
                    dispatch({ type: "closeOverlay" });
                },
            }));
        }
        if (state.overlay.kind === "reset-confirm") {
            return [{ key: "confirm-reset", title: translate("home.customize.resetConfirmAction"), detail: translate("home.customize.resetConfirmBody"), icon: TRASH, enabled: canReset(state), action: () => dispatch({ type: "confirmReset" }) }];
        }
        const items: PopoverItem[] = [];
        if (preferences !== undefined) {
            // `!isAuthorized || hasReconcilingKeys || errorMessage != nil`: an error while a preference cannot be changed.
            const blocked = HOME_PREFERENCE_KEYS.some(key => !canEdit(key));
            if (preferences.error !== undefined && blocked) items.push({ key: "retry-preferences", title: translate("common.retry"), detail: preferences.error, icon: RETRY, enabled: true, action: () => preferences.retry() });
            const newFirst = preferences.value(NEW_RELEASES_FIRST_KEY) === true;
            const hideWatched = preferences.value(HIDE_WATCHED_KEY) === true;
            items.push(
                {
                    key: "next-up-mode", title: translate("home.customize.nextUpMode"),
                    detail: translate(mode === "combined" ? "settingsManifest.ui.next_up_mode.option.combined" : "home.customize.nextUpSeparate"),
                    icon: FORWARD_END, enabled: canEdit(NEXT_UP_MODE_KEY), submenu: true, action: () => dispatch({ type: "openSubmenu", menu: "next-up" }),
                },
                { key: "new-releases-first", title: translate("home.customize.newReleasesFirst"), detail: onOff(newFirst), icon: SPARKLES, selected: newFirst, enabled: canEdit(NEW_RELEASES_FIRST_KEY), action: () => preferences.save(NEW_RELEASES_FIRST_KEY, !newFirst) },
                { key: "hide-watched", title: translate("home.customize.hideWatchedItems"), detail: onOff(hideWatched), icon: EYE_SLASH, selected: hideWatched, enabled: canEdit(HIDE_WATCHED_KEY), action: () => preferences.save(HIDE_WATCHED_KEY, !hideWatched) },
            );
        }
        items.push({
            key: "reset", title: translate("home.customize.resetToDefault"), detail: translate("home.customize.resetFooter"), icon: RESET,
            enabled: canReset(state), submenu: true, startsSection: items.length > 0, action: () => dispatch({ type: "openSubmenu", menu: "reset-confirm" }),
        });
        return items;
    }

    /** `TVActionPopoverMenu` titled Options, with a submenu's title and back chevron above its rows. */
    function popoverPanel(): { readonly panel: HTMLElement; readonly items: FocusItem[] } {
        const submenu = state.overlay.kind === "next-up" ? translate("home.customize.nextUpMode") : state.overlay.kind === "reset-confirm" ? translate("home.customize.resetToDefault") : undefined;
        const title = translate("home.customize.optionsTitle");
        const items = popoverItems().map(popoverButton);
        const panel = el("div", "skyline-selector details-track-popover details-more-popover rows-editor-options-panel");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", submenu ?? title);
        const heading = el("h2", "browse-section-title", (submenu ?? title).toLocaleUpperCase());
        if (submenu !== undefined) {
            heading.classList.add("rows-editor-submenu-title");
            heading.prepend(symbol("M15 5 8 12 15 19", "rows-editor-submenu-back"));
        }
        panel.append(heading, zoneNode("details-audio-options", items));
        return { panel, items };
    }

    function popoverButton(entry: PopoverItem): FocusItem {
        const item = actionButton(entry.key, entry.title, () => { if (entry.enabled) entry.action(); });
        const node = item.element;
        if (!entry.enabled) node.setAttribute("aria-disabled", "true");
        if (entry.startsSection === true) node.classList.add("rows-editor-option-section");
        if (entry.selected !== undefined) {
            node.setAttribute("role", state.overlay.kind === "next-up" ? "menuitemradio" : "switch");
            node.setAttribute("aria-checked", String(entry.selected));
        }
        const icon = entry.selected === true ? CHECK : entry.icon;
        node.replaceChildren(...(icon === undefined ? [] : [symbol(icon, "details-more-icon")]), el("span", "details-option-title", entry.title));
        if (entry.detail !== undefined) node.appendChild(el("small", "details-option-subtext", entry.detail));
        if (entry.submenu === true) node.appendChild(symbol("M9 5 16 12 9 19", "rows-editor-submenu-chevron"));
        node.setAttribute("aria-label", [entry.title, entry.detail].filter(text => text !== undefined).join(", "));
        return item;
    }

    function optionsPanel(id: string): { readonly panel: HTMLElement; readonly items: FocusItem[] } {
        const row = state.rows.find(candidate => candidate.id === id);
        const title = row === undefined ? "" : titleOf(row);
        const items = rowOptions(state, id).map(({ option, enabled }) => optionButton(option, enabled, row?.hidden === true));
        // TVActionPopoverMenu, as Details' popovers draw it; Delete starts its own section.
        const panel = el("div", "skyline-selector details-track-popover details-more-popover rows-editor-options-panel");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", title);
        panel.append(el("h2", "browse-section-title", title.toLocaleUpperCase()), zoneNode("details-audio-options", items));
        return { panel, items };
    }

    function optionButton(option: RowOption, enabled: boolean, hidden: boolean): FocusItem {
        const label = option === "toggle-visibility" ? translate(hidden ? "home.customize.showRow" : "home.customize.hideRow") : translate(OPTION_LABELS[option]);
        const item = actionButton(option, label, () => dispatch({ type: "chooseOption", option }));
        if (!enabled) item.element.setAttribute("aria-disabled", "true");
        if (option === "delete") item.element.classList.add("rows-editor-option-section");
        item.element.replaceChildren(symbol(option === "toggle-visibility" ? hidden ? EYE : EYE_SLASH : OPTION_ICONS[option], "details-more-icon"), el("span", "details-option-title", label));
        return item;
    }

    host.listen();
    render();
    load(state.load);
    return { destroy, refresh: () => { if (!torn) render(); } };
}

/** `pageTitle`: Customize Home, Customize <library>, or Customize Library without a name. */
export function pageTitle(page: RowsEditorPage): string {
    if (page.scope.kind === "home") return translate("home.customize.titleHome");
    return page.name === undefined || page.name === "" ? translate("home.customize.titleLibrary") : translate("home.customize.titleNamed", { page: page.name });
}

function hiddenRowsLabel(count: number): string {
    return translate("home.customize.hiddenRows", { count: groupedCount(count) });
}

function target(focus: EditorFocus): FocusTarget {
    return { zone: focus.zone === "rows" ? ROWS : FOOTER, key: focus.key };
}

function symbol(path: string, className: string): SVGSVGElement {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.classList.add(...className.split(" "));
    const shape = document.createElementNS(icon.namespaceURI, "path");
    shape.setAttribute("d", path);
    icon.appendChild(shape);
    return icon;
}

