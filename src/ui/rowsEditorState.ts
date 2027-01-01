// silo-apple b4da090b TVHomeCustomizeOverlay.swift (the composite arrange control, TVAddRowModal and Home Options) and
// Screens/Home/HomeSectionsEditorModel.swift (rows, saves, adding rows, reset, settle), AGPL-3.0-or-later.

import { displayTitle, type ProfileSectionSetting, type SectionConfig, type SectionOverride } from "../contracts/v2/profileSections.ts";
import { layoutOverrides, makeCollectionRow, matchingCollectionRow, nextAppendPosition, pinnedCollectionRow } from "./profileHomeLayout.ts";

export type FooterAction = "retry" | "add-row" | "hidden-rows" | "options" | "done";
export type RowOption = "toggle-visibility" | "move-top" | "move-bottom" | "delete";
export type Direction = "up" | "down" | "left" | "right";

/** The one focus owner of the list and the footer. A `rows` key is a row id, visible or (while the hidden list is open) hidden. */
export type EditorFocus = { readonly zone: "rows"; readonly key: string } | { readonly zone: "footer"; readonly key: FooterAction };

/** Add Row's three tabs, in Apple's order (`TVAddRowModal.SourceTab`). */
export const ADD_ROW_SOURCES = ["recipes", "personal", "server"] as const;
export type AddRowSource = (typeof ADD_ROW_SOURCES)[number];

/** A row Add Row offers. `key` is its card's focus key: a recipe preset's key, or `user:` or `lib:` and the collection id. */
export type AddRowEntry =
    | { readonly kind: "recipe"; readonly key: string; readonly sectionType: string; readonly title: string; readonly config: SectionConfig | undefined }
    | { readonly kind: "collection"; readonly key: string; readonly collectionId: string; readonly title: string; readonly isUserCollection: boolean };

/** Where Add Row's focus lands when it opens, after a tab change and after an add. Between those the page's focus host moves it. */
export type AddRowFocus = { readonly zone: "sources"; readonly key: AddRowSource } | { readonly zone: "entries"; readonly key: string };

/**
 * The one overlay over the list, which owns focus while open (`isOverlayOpen`). Home Options' Next Up Mode and Reset to
 * Server Default are Apple's popover submenus: Back returns from them to Options, and from Options to the footer.
 */
export type Overlay =
    | { readonly kind: "none" }
    | { readonly kind: "row-options"; readonly id: string }
    | { readonly kind: "add-row"; readonly source: AddRowSource; readonly focus: AddRowFocus }
    | { readonly kind: "options" }
    | { readonly kind: "next-up" }
    | { readonly kind: "reset-confirm" };

/** Reset to Server Default: queued behind a save that is out, then sent; edits wait until it settles (`isResetting`). */
export type ResetState = "queued" | "sending";

export type EditorPhase = { readonly kind: "loading" } | { readonly kind: "failed"; readonly message: string } | { readonly kind: "ready" };

/** A save on its way to the server: the rows it records and the override set `replaceProfileSectionOverrides` sends. */
export interface PendingSave {
    readonly rows: readonly ProfileSectionSetting[];
    readonly overrides: readonly SectionOverride[];
}

/** One change to the page's rows, kept so a failed save can replay it on the rows the server holds (Apple's `PendingEdit.applyTo`). */
export type RowsEdit = (rows: readonly ProfileSectionSetting[]) => readonly ProfileSectionSetting[];

/** A grabbed row: its visible index when grabbed and where Up and Down have slid it. Nothing saves until the drop. */
export interface Grab {
    readonly id: string;
    readonly origin: number;
    readonly index: number;
}

export interface RowsEditorState {
    readonly phase: EditorPhase;
    /** Every row in page order, hidden rows included, with each accepted edit. */
    readonly rows: readonly ProfileSectionSetting[];
    /** The rows as the server last confirmed them: `layoutOverrides`' baseline and what a refused save restores. */
    readonly baseline: readonly ProfileSectionSetting[];
    /** The override set the server last confirmed. */
    readonly saved: readonly SectionOverride[];
    readonly focus: EditorFocus;
    readonly grab: Grab | undefined;
    readonly overlay: Overlay;
    readonly reset: ResetState | undefined;
    readonly hiddenExpanded: boolean;
    readonly inFlight: PendingSave | undefined;
    /** Edits not yet in a sent save: a refused or lost save replays them, as Apple's `pendingEdits`. */
    readonly unsent: readonly RowsEdit[];
    readonly saveError: string | undefined;
    /** A save failed since the last Done that showed it: Done stays open once, as Apple's `waitForPendingSaves`. */
    readonly unacknowledgedFailure: boolean;
    /** Done or Back was pressed; the editor leaves once saves settle. */
    readonly leaving: boolean;
    readonly closed: boolean;
    /** A save reached, or may have reached, the server: the page reloads its rows. */
    readonly changed: boolean;
    /** The first loaded rows moved focus off the footer once (`hasSeededHighlight`). */
    readonly seeded: boolean;
    /** The read the page last asked for: each move into loading asks again, and an earlier read's answer is dropped (Apple's `loadGeneration`). */
    readonly load: number;
}

export type EditorAction =
    | { readonly type: "loaded"; readonly load: number; readonly rows: readonly ProfileSectionSetting[]; readonly saved: readonly SectionOverride[] }
    | { readonly type: "loadFailed"; readonly load: number; readonly message: string }
    | { readonly type: "move"; readonly direction: Direction }
    /** Select on `target`, or on the focused item. */
    | { readonly type: "select"; readonly target?: EditorFocus }
    | { readonly type: "playPause" }
    | { readonly type: "back" }
    | { readonly type: "chooseOption"; readonly option: RowOption }
    | { readonly type: "chooseSource"; readonly source: AddRowSource }
    /** `id` names the row if Add Row builds a new one; the page draws it so the reducer stays pure. */
    | { readonly type: "addRow"; readonly entry: AddRowEntry; readonly id: string }
    | { readonly type: "openSubmenu"; readonly menu: "next-up" | "reset-confirm" }
    | { readonly type: "closeOverlay" }
    | { readonly type: "confirmReset" }
    | { readonly type: "resetStarted" }
    | { readonly type: "resetSucceeded" }
    | { readonly type: "resetFailed"; readonly message: string; readonly uncertain: boolean }
    | { readonly type: "saveStarted"; readonly save: PendingSave }
    | { readonly type: "saveSucceeded" }
    | { readonly type: "saveFailed"; readonly message: string; readonly uncertain: boolean };

const DONE: EditorFocus = { zone: "footer", key: "done" };
const NO_OVERLAY: Overlay = { kind: "none" };
/** Apple adds every row with these; a hidden row matching them is shown again rather than added twice. */
const ADDED_ITEM_LIMIT = 20;

export function initialEditorState(): RowsEditorState {
    return {
        phase: { kind: "loading" }, rows: [], baseline: [], saved: [], focus: DONE, grab: undefined, overlay: NO_OVERLAY, reset: undefined, hiddenExpanded: false,
        inFlight: undefined, unsent: [], saveError: undefined, unacknowledgedFailure: false, leaving: false, closed: false, changed: false, seeded: false, load: 1,
    };
}

/** The rows as shown: a grabbed row sits where it was slid, among the visible rows only. */
export function displayedRows(state: RowsEditorState): readonly ProfileSectionSetting[] {
    const grab = state.grab;
    if (grab === undefined) return state.rows;
    return slide(grab.id, grab.index)(state.rows);
}

export const visibleRows = (state: RowsEditorState): readonly ProfileSectionSetting[] => displayedRows(state).filter(row => !row.hidden);
export const hiddenRows = (state: RowsEditorState): readonly ProfileSectionSetting[] => displayedRows(state).filter(row => row.hidden);

/** `activeFooterActions`. */
export function footerActions(state: RowsEditorState): readonly FooterAction[] {
    if (state.phase.kind === "failed") return ["retry", "done"];
    return state.phase.kind === "ready" && state.rows.some(row => row.hidden) ? ["add-row", "hidden-rows", "options", "done"] : ["add-row", "options", "done"];
}

/** `canEditLayout`: rows change only once loaded and while no reset is out. */
export function canEditLayout(state: RowsEditorState): boolean {
    return state.phase.kind === "ready" && state.reset === undefined;
}

/** `canResetToServerDefault`. */
export const canReset = canEditLayout;

/** Whether the page already shows the entry: a visible row of that recipe and config (`isRecipePresent`), or that pinned collection (`isCollectionPresent`). */
export function isEntryPresent(state: RowsEditorState, entry: AddRowEntry): boolean {
    if (entry.kind === "collection") return pinnedCollectionRow(entry.collectionId, entry.isUserCollection, state.rows) !== undefined;
    return state.rows.some(row => !row.hidden && matchesRecipe(row, entry.sectionType, entry.config));
}

/** `verticalTargets`: the visible rows, then the hidden rows while their list is open. */
export function verticalTargets(state: RowsEditorState): readonly string[] {
    if (state.phase.kind !== "ready") return [];
    return [...visibleRows(state), ...(state.hiddenExpanded ? hiddenRows(state) : [])].map(row => row.id);
}

/** `rowOptionsItems`: Hide or Show; Move to Top and Bottom for a visible row, off at its end; Delete for a profile-built row. */
export function rowOptions(state: RowsEditorState, id: string): readonly { readonly option: RowOption; readonly enabled: boolean }[] {
    const row = state.rows.find(candidate => candidate.id === id);
    if (row === undefined) return [];
    const visible = visibleRows(state);
    const items: { option: RowOption; enabled: boolean }[] = [{ option: "toggle-visibility", enabled: true }];
    if (!row.hidden) {
        items.push({ option: "move-top", enabled: visible[0]?.id !== id }, { option: "move-bottom", enabled: visible[visible.length - 1]?.id !== id });
    }
    if (row.isCustom) items.push({ option: "delete", enabled: true });
    return items;
}

/** The next save to send, once none is out and the rows differ from what the server confirmed. Saves therefore run one at a time, each with the latest rows. */
export function nextSave(state: RowsEditorState, newId?: () => string): PendingSave | undefined {
    if (state.phase.kind !== "ready" || state.inFlight !== undefined || state.reset !== undefined || sameLayout(state.rows, state.baseline)) return undefined;
    return { rows: state.rows, overrides: layoutOverrides(state.rows, state.baseline, state.saved, newId) };
}

/** Whether to send `resetProfileSectionOverrides` now: a reset is queued and no save is out, as Apple chains it after `saveChain`. */
export function resetDue(state: RowsEditorState): boolean {
    return state.reset === "queued" && state.inFlight === undefined;
}

export function reduceEditor(state: RowsEditorState, action: EditorAction): RowsEditorState {
    if (state.closed) return state;
    switch (action.type) {
        case "loaded": {
            // A read answering while the reset is out describes the layout the reset is replacing (Apple invalidates concurrent reads).
            if (action.load !== state.load || state.reset === "sending") return state;
            const rows = replay(state.unsent, action.rows);
            const loaded: RowsEditorState = {
                ...state, phase: { kind: "ready" }, rows, baseline: action.rows, saved: action.saved, grab: keepGrab(state, rows), overlay: withoutRowOptions(state.overlay),
                saveError: state.unacknowledgedFailure ? state.saveError : undefined,
            };
            const first = loaded.rows.find(row => !row.hidden);
            if (!state.seeded && first !== undefined) return settle(normalize({ ...loaded, seeded: true, focus: { zone: "rows", key: first.id } }));
            return settle(normalize(loaded));
        }
        case "loadFailed":
            if (action.load !== state.load || state.reset === "sending") return state;
            return settle({
                ...state, phase: { kind: "failed", message: action.message }, focus: { zone: "footer", key: "retry" }, grab: undefined,
                overlay: state.overlay.kind === "add-row" ? state.overlay : NO_OVERLAY,
            });
        case "move":
            return state.leaving || state.overlay.kind !== "none" ? state : move(state, action.direction);
        case "select":
            return state.leaving || state.overlay.kind !== "none" ? state : select(state, action.target);
        case "playPause":
            if (state.leaving || state.overlay.kind !== "none" || state.grab !== undefined || !canEditLayout(state) || state.focus.zone !== "rows") return state;
            return { ...state, overlay: { kind: "row-options", id: state.focus.key } };
        case "back":
            if (state.leaving) return state;
            if (state.overlay.kind === "next-up" || state.overlay.kind === "reset-confirm") return { ...state, overlay: { kind: "options" } };
            if (state.overlay.kind !== "none") return normalize({ ...state, overlay: NO_OVERLAY });
            if (state.grab !== undefined) return { ...state, grab: undefined };
            // `finishAndClose` waits out a reset rather than leaving during it.
            return state.reset === undefined ? settle({ ...state, leaving: true }) : state;
        case "chooseOption":
            return state.overlay.kind === "row-options" ? chooseOption(state, state.overlay.id, action.option) : state;
        case "chooseSource":
            return state.overlay.kind === "add-row" ? { ...state, overlay: { ...state.overlay, source: action.source, focus: { zone: "sources", key: action.source } } } : state;
        case "addRow": {
            const overlay = state.overlay;
            if (overlay.kind !== "add-row" || !canEditLayout(state) || isEntryPresent(state, action.entry)) return state;
            const preferred = state.rows.find(row => row.hidden && matchesEntry(row, action.entry))?.id;
            return edit({ ...state, overlay: { ...overlay, focus: { zone: "entries", key: action.entry.key } } }, addEntry(action.entry, action.id, preferred));
        }
        case "openSubmenu":
            if (state.overlay.kind !== "options" || (action.menu === "reset-confirm" && !canReset(state))) return state;
            return { ...state, overlay: { kind: action.menu } };
        case "closeOverlay":
            return normalize({ ...state, overlay: NO_OVERLAY });
        case "confirmReset":
            return state.overlay.kind === "reset-confirm" && canReset(state) ? { ...state, overlay: NO_OVERLAY, grab: undefined, reset: "queued" } : state;
        case "resetStarted":
            return state.reset === "queued" ? { ...state, reset: "sending" } : state;
        case "resetSucceeded":
            if (state.reset !== "sending") return state;
            // The server now holds its own default: nothing earlier is replayed, and an unseen failure is settled (`acknowledgedFailureCount`).
            return normalize({ ...afterReset(state), unsent: [], saveError: undefined, unacknowledgedFailure: false });
        case "resetFailed":
            if (state.reset !== "sending") return state;
            // Either way the layout is read again; a refusal replays the edits not yet sent on what comes back, a lost answer drops them.
            return normalize({ ...afterReset(state), unsent: action.uncertain ? [] : state.unsent, saveError: action.message, unacknowledgedFailure: true });
        case "saveStarted":
            return { ...state, inFlight: action.save, unsent: [] };
        case "saveSucceeded": {
            const sent = state.inFlight;
            if (sent === undefined) return state;
            return settle({
                ...state, inFlight: undefined, baseline: sent.rows, saved: sent.overrides, changed: true,
                saveError: state.unacknowledgedFailure ? state.saveError : undefined,
            });
        }
        case "saveFailed": {
            if (state.inFlight === undefined) return state;
            // As Apple's `activeDragPlacement` over `committedRows`, a grab survives the restore or reload while its row stays visible.
            const failed = { ...state, inFlight: undefined, saveError: action.message, unacknowledgedFailure: true };
            // A PUT whose answer was lost may have landed: read the layout again rather than guess (`APIv2MutationOutcome.mayHaveApplied`).
            if (action.uncertain) return settle({ ...failed, phase: { kind: "loading" }, load: state.load + 1, overlay: withoutRowOptions(state.overlay), changed: true });
            const rows = replay(state.unsent, state.baseline);
            const restored = { ...failed, rows, grab: keepGrab(state, rows) };
            const overlay = state.overlay;
            const gone = overlay.kind === "row-options" && !restored.rows.some(row => row.id === overlay.id);
            return settle(normalize({ ...restored, overlay: gone ? NO_OVERLAY : overlay }));
        }
    }
}

function move(state: RowsEditorState, direction: Direction): RowsEditorState {
    const grab = state.grab;
    if (grab !== undefined) {
        // `swapVisibleDuringDrag` waits for loaded rows.
        if (state.phase.kind !== "ready") return state;
        const count = state.rows.filter(row => !row.hidden).length;
        const index = direction === "up" ? grab.index - 1 : direction === "down" ? grab.index + 1 : grab.index;
        return index < 0 || index >= count || index === grab.index ? state : { ...state, grab: { ...grab, index } };
    }
    const targets = verticalTargets(state);
    const actions = footerActions(state);
    const focus = state.focus;
    if (focus.zone === "footer") {
        const index = actions.indexOf(focus.key);
        const key = direction === "left" ? actions[index - 1] : direction === "right" ? actions[index + 1] : undefined;
        if (key !== undefined) return { ...state, focus: { zone: "footer", key } };
        const last = targets[targets.length - 1];
        return direction === "up" && last !== undefined ? { ...state, focus: { zone: "rows", key: last } } : state;
    }
    const index = targets.indexOf(focus.key);
    if (direction === "up") {
        const previous = targets[index - 1];
        return index > 0 && previous !== undefined ? { ...state, focus: { zone: "rows", key: previous } } : state;
    }
    if (direction === "down") {
        const following = targets[index + 1];
        return following !== undefined ? { ...state, focus: { zone: "rows", key: following } } : { ...state, focus: { zone: "footer", key: actions[0] ?? "done" } };
    }
    return direction === "right" && canEditLayout(state) ? { ...state, overlay: { kind: "row-options", id: focus.key } } : state;
}

function select(state: RowsEditorState, target: EditorFocus | undefined): RowsEditorState {
    const grab = state.grab;
    if (grab !== undefined) {
        // `applyEdit` waits for loaded rows.
        if (state.phase.kind !== "ready") return state;
        return edit({ ...state, grab: undefined, focus: { zone: "rows", key: grab.id } }, drop(state, grab));
    }
    const focused = target !== undefined && isTarget(state, target) ? { ...state, focus: target } : state;
    const focus = focused.focus;
    if (focus.zone === "rows") {
        if (!canEditLayout(focused)) return focused;
        const row = focused.rows.find(candidate => candidate.id === focus.key);
        if (row === undefined) return focused;
        if (row.hidden) return edit(focused, setHidden(row.id, false));
        const origin = visibleRows(focused).findIndex(candidate => candidate.id === row.id);
        return { ...focused, grab: { id: row.id, origin, index: origin } };
    }
    switch (focus.key) {
        case "add-row":
            return canEditLayout(focused) ? { ...focused, overlay: { kind: "add-row", source: "recipes", focus: { zone: "sources", key: "recipes" } } } : focused;
        case "options":
            return focused.reset === undefined ? { ...focused, overlay: { kind: "options" } } : focused;
        case "retry":
            return { ...focused, phase: { kind: "loading" }, load: focused.load + 1, saveError: focused.unacknowledgedFailure ? focused.saveError : undefined, focus: DONE };
        case "hidden-rows": {
            const expanded = !focused.hiddenExpanded;
            const first = focused.rows.find(row => row.hidden);
            return { ...focused, hiddenExpanded: expanded, focus: expanded && first !== undefined ? { zone: "rows", key: first.id } : focus };
        }
        case "done":
            return focused.reset === undefined ? settle({ ...focused, leaving: true }) : focused;
    }
}

function chooseOption(state: RowsEditorState, id: string, option: RowOption): RowsEditorState {
    if (!canEditLayout(state) || !rowOptions(state, id).some(item => item.option === option && item.enabled)) return state;
    const row = state.rows.find(candidate => candidate.id === id);
    if (row === undefined) return state;
    const closed = { ...state, overlay: NO_OVERLAY };
    const onRow: EditorFocus = { zone: "rows", key: id };
    const elsewhere = (rows: readonly ProfileSectionSetting[]): EditorFocus => {
        const other = rows.find(candidate => !candidate.hidden && candidate.id !== id);
        return other === undefined ? DONE : { zone: "rows", key: other.id };
    };
    switch (option) {
        case "toggle-visibility": {
            const change = setHidden(id, !row.hidden);
            return edit({ ...closed, focus: row.hidden ? onRow : elsewhere(change(state.rows)) }, change);
        }
        case "move-top":
            return edit({ ...closed, focus: onRow }, moveTo(id, "top"));
        case "move-bottom":
            return edit({ ...closed, focus: onRow }, moveTo(id, "bottom"));
        case "delete": {
            const change: RowsEdit = rows => rows.filter(candidate => candidate.id !== id);
            return edit({ ...closed, focus: elsewhere(change(state.rows)) }, change);
        }
    }
}

/** `applyEdit`: the change is shown at once and saved next; with no save out, it starts afresh and clears the last error. */
function edit(state: RowsEditorState, change: RowsEdit): RowsEditorState {
    const rows = change(state.rows);
    // As Apple's `applyEdit`, a change that leaves the rows as they are is no edit: replaying it later would move rows.
    if (sameLayout(rows, state.rows)) return normalize(state);
    const fresh = state.inFlight === undefined ? { saveError: undefined, unacknowledgedFailure: false } : {};
    return normalize({ ...state, ...fresh, rows, unsent: [...state.unsent, change] });
}

/**
 * The grab over new rows, as Apple draws `activeDragPlacement` over `committedRows`: an unslid row stays where it lands,
 * a slid one goes beside the rows it was slid between (`drop`). It ends when its row is not visible there.
 */
function keepGrab(state: RowsEditorState, rows: readonly ProfileSectionSetting[]): Grab | undefined {
    const grab = state.grab;
    if (grab === undefined) return undefined;
    const position = (order: readonly ProfileSectionSetting[]): number => order.filter(row => !row.hidden).findIndex(row => row.id === grab.id);
    const origin = position(rows);
    if (origin < 0) return undefined;
    return { id: grab.id, origin, index: grab.index === grab.origin ? origin : position(drop(state, grab)(rows)) };
}

function replay(edits: readonly RowsEdit[], rows: readonly ProfileSectionSetting[]): readonly ProfileSectionSetting[] {
    return edits.reduce((current, change) => change(current), rows);
}

/** `waitForPendingSaves` then close: leave once nothing is out or unsaved, or stay once to show a failure that was not yet seen. */
function settle(state: RowsEditorState): RowsEditorState {
    if (!state.leaving || state.inFlight !== undefined || state.reset !== undefined || (state.phase.kind === "ready" && !sameLayout(state.rows, state.baseline))) return state;
    const needsReload = state.phase.kind !== "ready" && state.unsent.length > 0;
    if (needsReload || state.unacknowledgedFailure) return { ...state, leaving: false, unacknowledgedFailure: false };
    return { ...state, leaving: false, closed: true };
}

/** `normalizeHighlight`: focus moves only when its item has gone. */
function normalize(state: RowsEditorState): RowsEditorState {
    return isTarget(state, state.focus) ? state : { ...state, focus: fallback(state) };
}

function fallback(state: RowsEditorState): EditorFocus {
    const first = verticalTargets(state)[0];
    return first === undefined ? DONE : { zone: "rows", key: first };
}

function isTarget(state: RowsEditorState, focus: EditorFocus): boolean {
    return focus.zone === "rows" ? verticalTargets(state).includes(focus.key) : footerActions(state).includes(focus.key);
}

/** `reloadAfterReset`: the layout is read again from nothing, and the page reloads its rows. */
function afterReset(state: RowsEditorState): RowsEditorState {
    return { ...state, reset: undefined, phase: { kind: "loading" }, load: state.load + 1, rows: [], baseline: [], saved: [], grab: undefined, changed: true };
}

function withoutRowOptions(overlay: Overlay): Overlay {
    return overlay.kind === "row-options" ? NO_OVERLAY : overlay;
}

/**
 * `addRecipeRow` and `addCollectionRow`, kept so a failed save can replay them: show the hidden row that matches (the one
 * matching when added first), else append a new row with `id` after the page's highest position, unless it is already there.
 */
function addEntry(entry: AddRowEntry, id: string, preferred: string | undefined): RowsEdit {
    return rows => {
        const kept = rows.find(row => row.id === preferred && matchesEntry(row, entry));
        if (kept !== undefined) return setHidden(kept.id, false)(rows);
        const hidden = rows.find(row => row.hidden && matchesEntry(row, entry));
        if (hidden !== undefined) return setHidden(hidden.id, false)(rows);
        if (rows.some(row => row.id === id)) return rows;
        const position = nextAppendPosition(rows);
        if (entry.kind === "collection") return [...rows, makeCollectionRow({ id, title: entry.title, collectionId: entry.collectionId, isUserCollection: entry.isUserCollection, position })];
        return [...rows, {
            id, sectionType: entry.sectionType, title: entry.title, defaultTitle: entry.title, featured: false, itemLimit: ADDED_ITEM_LIMIT,
            hidden: false, isCustom: true, customized: true, position, config: normalizedConfig(entry.config) === undefined ? undefined : entry.config,
        }];
    };
}

/** `matchesRequestedRecipe` and `matchesRequestedCollection`: the same source, title (ignoring case) and Apple's defaults. */
function matchesEntry(row: ProfileSectionSetting, entry: AddRowEntry): boolean {
    const source = entry.kind === "recipe" ? matchesRecipe(row, entry.sectionType, entry.config) : matchingCollectionRow(entry.collectionId, entry.isUserCollection, [row]) !== undefined;
    return source && displayTitle(row).toLocaleLowerCase() === entry.title.toLocaleLowerCase() && row.itemLimit === ADDED_ITEM_LIMIT && !row.featured;
}

/** `matchesRecipe`: the same section type and config, an empty config counting as none and library filters as a set. */
function matchesRecipe(row: ProfileSectionSetting, sectionType: string, config: SectionConfig | undefined): boolean {
    return row.sectionType.toLowerCase() === sectionType.toLowerCase() && normalizedConfig(row.config) === normalizedConfig(config);
}

/** `normalizedRecipeConfig`, as a canonical JSON string so two configs compare by value. */
function normalizedConfig(config: SectionConfig | undefined): string | undefined {
    if (config === undefined || Object.keys(config).length === 0) return undefined;
    const ids = config.filter_library_ids;
    const integers = Array.isArray(ids) && ids.every(value => typeof value === "number" && Number.isInteger(value));
    const normalized = integers ? { ...config, filter_library_ids: [...new Set(ids as readonly number[])].sort((a, b) => a - b) } : config;
    return canonical(normalized);
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

function setHidden(id: string, hidden: boolean): RowsEdit {
    return rows => rows.map(row => row.id === id ? { ...row, hidden } : row);
}

function moveTo(id: string, end: "top" | "bottom"): RowsEdit {
    return rows => reorderVisible(rows, visible => {
        const row = visible.find(candidate => candidate.id === id);
        if (row === undefined) return visible;
        const others = visible.filter(candidate => candidate.id !== id);
        return end === "top" ? [row, ...others] : [...others, row];
    });
}

/**
 * A drop, kept as Apple's `DragPlacement` without its crossings: replayed on other rows, the row lands beside the
 * rows it was dropped between (after the one above when it moved down, before the one below when it moved up), else at its index.
 */
function drop(state: RowsEditorState, grab: Grab): RowsEdit {
    const shown = visibleRows(state);
    const above = shown[grab.index - 1]?.id;
    const below = shown[grab.index + 1]?.id;
    const anchors = grab.index > grab.origin ? [{ id: above, offset: 1 }, { id: below, offset: 0 }] : [{ id: below, offset: 0 }, { id: above, offset: 1 }];
    return rows => reorderVisible(rows, visible => {
        const row = visible.find(candidate => candidate.id === grab.id);
        if (row === undefined) return visible;
        const others = visible.filter(candidate => candidate.id !== grab.id);
        const anchor = anchors.map(({ id, offset }) => ({ at: others.findIndex(candidate => candidate.id === id), offset })).find(({ at }) => at >= 0);
        const at = anchor === undefined ? Math.min(grab.index, others.length) : anchor.at + anchor.offset;
        return [...others.slice(0, at), row, ...others.slice(at)];
    });
}

/** Slides a visible row to a visible index. */
function slide(id: string, index: number): RowsEdit {
    return rows => reorderVisible(rows, visible => {
        const from = visible.findIndex(row => row.id === id);
        if (from < 0) return visible;
        const next = [...visible];
        const [row] = next.splice(from, 1);
        if (row !== undefined) next.splice(index, 0, row);
        return next;
    });
}

/** `reorderVisibleSlots`: reorder only the visible rows, so every hidden row keeps its place in the page order. */
function reorderVisible(rows: readonly ProfileSectionSetting[], reorder: (visible: readonly ProfileSectionSetting[]) => readonly ProfileSectionSetting[]): readonly ProfileSectionSetting[] {
    const slots = rows.flatMap((row, index) => row.hidden ? [] : [index]);
    const visible = reorder(slots.map(index => rows[index]).filter(row => row !== undefined));
    const result = [...rows];
    slots.forEach((slot, index) => {
        const row = visible[index];
        if (row !== undefined) result[slot] = row;
    });
    return result;
}

function sameLayout(a: readonly ProfileSectionSetting[], b: readonly ProfileSectionSetting[]): boolean {
    return a.length === b.length && a.every((row, index) => row.id === b[index]?.id && row.hidden === b[index]?.hidden);
}
