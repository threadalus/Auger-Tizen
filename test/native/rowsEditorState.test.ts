import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProfileSectionSetting, SectionOverride } from "../../src/contracts/v2/profileSections.ts";
import { profileSectionOperations } from "../../src/api/profileSectionOperations.ts";
import { canReset, displayedRows, footerActions, initialEditorState, isEntryPresent, nextSave, reduceEditor, resetDue, rowOptions, type AddRowEntry, type EditorAction, type RowsEditorState } from "../../src/ui/rowsEditorState.ts";

function row(id: string, position: number, extra: Partial<ProfileSectionSetting> = {}): ProfileSectionSetting {
    return { id, sectionType: "recently_added", title: id.toUpperCase(), defaultTitle: id.toUpperCase(), featured: false, itemLimit: 20, hidden: false, isCustom: false, customized: false, position, ...extra };
}

const A = row("a", 0);
const B = row("b", 1);
const C = row("c", 2);
const H = row("h", 3, { hidden: true, customized: true });
const MINE = row("mine", 4, { isCustom: true, customized: true, sectionType: "collection", title: "Mine", config: { user_collection_id: "col-1" } });
const HIDDEN_OVERRIDE: SectionOverride = { id: "ovr-h", sectionId: "h", position: null, hidden: true, removed: false, sectionType: "", title: "", featured: null, itemLimit: null, isUserAdded: false, userSectionType: "", userTitle: "" };
const MINE_OVERRIDE: SectionOverride = { id: "mine", sectionId: "", position: 4, hidden: false, removed: false, sectionType: "", title: "", featured: null, itemLimit: 20, isUserAdded: true, userSectionType: "collection", userTitle: "Mine", userConfig: { user_collection_id: "col-1" } };

/** Stands for the read the state last asked for, so a test answers the current read without counting reads. */
const CURRENT = -1;

function run(state: RowsEditorState, ...actions: EditorAction[]): RowsEditorState {
    return actions.reduce((current, action) => reduceEditor(current, (action.type === "loaded" || action.type === "loadFailed") && action.load === CURRENT ? { ...action, load: current.load } : action), state);
}

function loaded(rows: readonly ProfileSectionSetting[] = [A, B, C, H, MINE], saved: readonly SectionOverride[] = [HIDDEN_OVERRIDE, MINE_OVERRIDE]): RowsEditorState {
    return run(initialEditorState(), { type: "loaded", load: CURRENT, rows, saved });
}

const ids = (rows: readonly ProfileSectionSetting[]): string[] => rows.map(entry => entry.hidden ? `(${entry.id})` : entry.id);
const counter = (): (() => string) => { let count = 0; return () => `new-${++count}`; };

function save(state: RowsEditorState, outcome: EditorAction = { type: "saveSucceeded" }): RowsEditorState {
    const pending = nextSave(state, counter());
    assert.ok(pending !== undefined, "a save is due");
    return run(state, { type: "saveStarted", save: pending }, outcome);
}

function nextPutBody(state: RowsEditorState): unknown {
    const pending = nextSave(state, counter());
    assert.ok(pending !== undefined, "a save is due");
    return profileSectionOperations.replaceProfileSectionOverrides(pending.overrides).body;
}

test("the editor opens loading with Add Row, Options and Done, then focuses the first visible row once rows load", () => {
    const start = initialEditorState();
    assert.equal(start.phase.kind, "loading");
    assert.deepEqual(footerActions(start), ["add-row", "options", "done"]);
    assert.deepEqual(start.focus, { zone: "footer", key: "done" });
    const ready = loaded();
    assert.deepEqual(ready.focus, { zone: "rows", key: "a" });
    assert.deepEqual(footerActions(ready), ["add-row", "hidden-rows", "options", "done"]);
    assert.deepEqual(footerActions(loaded([A, B])), ["add-row", "options", "done"], "Hidden Rows only while a row is hidden");
});

test("a failed load offers Retry and Done, and Retry reads again", () => {
    const failed = run(initialEditorState(), { type: "loadFailed", load: CURRENT, message: "Server unreachable" });
    assert.deepEqual(failed.phase, { kind: "failed", message: "Server unreachable" });
    assert.deepEqual(footerActions(failed), ["retry", "done"]);
    assert.deepEqual(failed.focus, { zone: "footer", key: "retry" });
    const retried = run(failed, { type: "select" });
    assert.equal(retried.phase.kind, "loading");
    assert.equal(retried.saveError, undefined);
    assert.deepEqual(run(retried, { type: "loaded", load: CURRENT, rows: [A, B], saved: [] }).focus, { zone: "rows", key: "a" });
    assert.equal(run(failed, { type: "move", direction: "right" }, { type: "select" }).closed, true, "Done leaves a failed editor");
});

test("Up and Down walk the visible rows into the footer; Left and Right walk the footer; Up from the footer lands on the last row", () => {
    let state = loaded();
    state = run(state, { type: "move", direction: "up" });
    assert.deepEqual(state.focus, { zone: "rows", key: "a" }, "Up at the first row stays");
    state = run(state, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" });
    assert.deepEqual(state.focus, { zone: "rows", key: "mine" });
    state = run(state, { type: "move", direction: "down" });
    assert.deepEqual(state.focus, { zone: "footer", key: "add-row" });
    state = run(state, { type: "move", direction: "down" });
    assert.deepEqual(state.focus, { zone: "footer", key: "add-row" }, "Down in the footer stays");
    state = run(state, { type: "move", direction: "right" }, { type: "move", direction: "right" }, { type: "move", direction: "right" });
    assert.deepEqual(state.focus, { zone: "footer", key: "done" });
    state = run(state, { type: "move", direction: "right" });
    assert.deepEqual(state.focus, { zone: "footer", key: "done" });
    state = run(state, { type: "move", direction: "left" }, { type: "move", direction: "up" });
    assert.deepEqual(state.focus, { zone: "rows", key: "mine" });
});

test("Hidden Rows opens the hidden list into the rows zone and Select on a hidden row shows it", () => {
    let state = run(loaded(), { type: "select", target: { zone: "footer", key: "hidden-rows" } });
    assert.equal(state.hiddenExpanded, true);
    assert.deepEqual(state.focus, { zone: "rows", key: "h" });
    state = run(state, { type: "move", direction: "up" });
    assert.deepEqual(state.focus, { zone: "rows", key: "mine" }, "hidden rows follow the visible rows");
    state = run(state, { type: "select", target: { zone: "rows", key: "h" } });
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "h", "mine"]);
    assert.deepEqual(state.focus, { zone: "rows", key: "h" });
    assert.deepEqual(footerActions(state), ["add-row", "options", "done"]);
});

test("Select grabs a row, Up and Down slide it without saving, and Select drops it into a save", () => {
    let state = run(loaded(), { type: "move", direction: "down" }, { type: "select" });
    assert.deepEqual(state.grab, { id: "b", origin: 1, index: 1 });
    state = run(state, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" });
    assert.deepEqual(state.grab, { id: "b", origin: 1, index: 3 }, "the slide stops at the last visible row");
    assert.deepEqual(ids(displayedRows(state)), ["a", "c", "mine", "(h)", "b"], "the hidden row keeps its slot");
    assert.equal(nextSave(state), undefined, "no save while grabbed");
    state = run(state, { type: "move", direction: "left" }, { type: "playPause" });
    assert.equal(state.overlay.kind, "none", "Row Options stay shut while grabbed");
    state = run(state, { type: "select" });
    assert.equal(state.grab, undefined);
    assert.deepEqual(ids(state.rows), ["a", "c", "mine", "(h)", "b"]);
    assert.deepEqual(state.focus, { zone: "rows", key: "b" });
    assert.ok(nextSave(state) !== undefined);
});

test("Back cancels a grab without a save", () => {
    const state = run(loaded(), { type: "select" }, { type: "move", direction: "down" }, { type: "back" });
    assert.equal(state.grab, undefined);
    assert.equal(state.leaving, false);
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)", "mine"]);
    assert.equal(nextSave(state), undefined);
});

test("Play/Pause and Right open Row Options on a row, which lists Apple's items, and Back closes them onto the row", () => {
    const opened = run(loaded(), { type: "playPause" });
    assert.deepEqual(opened.overlay, { kind: "row-options", id: "a" });
    assert.deepEqual(rowOptions(opened, "a"), [{ option: "toggle-visibility", enabled: true }, { option: "move-top", enabled: false }, { option: "move-bottom", enabled: true }]);
    assert.deepEqual(rowOptions(opened, "mine").map(item => item.option), ["toggle-visibility", "move-top", "move-bottom", "delete"]);
    assert.deepEqual(rowOptions(opened, "mine")[2], { option: "move-bottom", enabled: false });
    assert.deepEqual(rowOptions(opened, "h"), [{ option: "toggle-visibility", enabled: true }]);
    assert.deepEqual(run(opened, { type: "move", direction: "down" }).focus, { zone: "rows", key: "a" }, "the list ignores keys while Row Options are open");
    const closed = run(opened, { type: "back" });
    assert.equal(closed.overlay.kind, "none");
    assert.equal(closed.leaving, false);
    assert.deepEqual(closed.focus, { zone: "rows", key: "a" });
    assert.deepEqual(run(loaded(), { type: "move", direction: "right" }).overlay, { kind: "row-options", id: "a" });
    assert.equal(run(loaded(), { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "playPause" }).overlay.kind, "none", "not from the footer");
    assert.deepEqual(run(opened, { type: "chooseOption", option: "move-top" }), opened, "a disabled option does nothing");
});

test("Row Options hide, show, move to top, move to bottom and delete, each focusing where Apple does", () => {
    const hide = run(loaded(), { type: "move", direction: "down" }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    assert.deepEqual(ids(hide.rows), ["a", "(b)", "c", "(h)", "mine"]);
    assert.deepEqual(hide.focus, { zone: "rows", key: "a" });
    assert.equal(hide.overlay.kind, "none");

    const expanded = run(loaded(), { type: "select", target: { zone: "footer", key: "hidden-rows" } }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    assert.deepEqual(ids(expanded.rows), ["a", "b", "c", "h", "mine"]);
    assert.deepEqual(expanded.focus, { zone: "rows", key: "h" });

    const top = run(loaded(), { type: "select", target: { zone: "rows", key: "c" } }, { type: "back" }, { type: "playPause" }, { type: "chooseOption", option: "move-top" });
    assert.deepEqual(ids(top.rows), ["c", "a", "b", "(h)", "mine"]);
    assert.deepEqual(top.focus, { zone: "rows", key: "c" });

    const bottom = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    assert.deepEqual(ids(bottom.rows), ["b", "c", "mine", "(h)", "a"]);

    const removed = run(loaded(), { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "up" }, { type: "move", direction: "down" }, { type: "playPause" }, { type: "chooseOption", option: "delete" });
    assert.deepEqual(ids(removed.rows), ["a", "b", "c", "(h)"]);
    assert.deepEqual(removed.focus, { zone: "rows", key: "a" });

    const lastRow = run(loaded([MINE], [MINE_OVERRIDE]), { type: "playPause" }, { type: "chooseOption", option: "delete" });
    assert.deepEqual(lastRow.focus, { zone: "footer", key: "done" }, "with no row left, Done");
});

test("each change writes the override set Apple writes", () => {
    const base = loaded();
    const hide = run(base, { type: "move", direction: "down" }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    assert.deepEqual(nextPutBody(hide), { overrides: [
        { id: "new-1", section_id: "b", position: null, hidden: true, removed: false, section_type: "", title: "", featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "", config: undefined, user_config: undefined },
        { id: "ovr-h", section_id: "h", position: null, hidden: true, removed: false, section_type: "", title: "", featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "", config: undefined, user_config: undefined },
        { id: "mine", section_id: undefined, position: 4, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: 20, is_user_added: true, user_section_type: "collection", user_title: "Mine", config: undefined, user_config: { user_collection_id: "col-1" } },
    ] });

    const show = run(base, { type: "select", target: { zone: "footer", key: "hidden-rows" } }, { type: "select" });
    assert.deepEqual(nextPutBody(show), { overrides: [
        { id: "ovr-h", section_id: "h", position: null, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "", config: undefined, user_config: undefined },
        { id: "mine", section_id: undefined, position: 4, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: 20, is_user_added: true, user_section_type: "collection", user_title: "Mine", config: undefined, user_config: { user_collection_id: "col-1" } },
    ] });

    const positioned = (overrides: unknown): [string, unknown, boolean][] => (overrides as { overrides: { section_id?: string; id: string; position: unknown; hidden: boolean }[] }).overrides.map(entry => [entry.section_id ?? entry.id, entry.position, entry.hidden]);
    const reorder = run(base, { type: "select" }, { type: "move", direction: "down" }, { type: "select" });
    assert.deepEqual(positioned(nextPutBody(reorder)), [["b", 0, false], ["a", 1, false], ["c", 2, false], ["h", 3, true], ["mine", 4, false]]);
    const top = run(base, { type: "select", target: { zone: "rows", key: "mine" } }, { type: "back" }, { type: "playPause" }, { type: "chooseOption", option: "move-top" });
    assert.deepEqual(positioned(nextPutBody(top)), [["mine", 0, false], ["a", 1, false], ["b", 2, false], ["h", 3, true], ["c", 4, false]]);
    const bottom = run(base, { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    assert.deepEqual(positioned(nextPutBody(bottom)), [["b", 0, false], ["c", 1, false], ["mine", 2, false], ["h", 3, true], ["a", 4, false]]);
    const removed = run(base, { type: "select", target: { zone: "rows", key: "mine" } }, { type: "back" }, { type: "playPause" }, { type: "chooseOption", option: "delete" });
    assert.deepEqual(positioned(nextPutBody(removed)), [["h", null, true]], "the deleted row's override leaves the set");
});

test("saves run one at a time, each sending the latest rows, and a success becomes the new baseline", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const first = nextSave(state, counter());
    assert.ok(first !== undefined);
    state = run(state, { type: "saveStarted", save: first });
    assert.equal(nextSave(state), undefined, "nothing sends while a save is out");
    state = run(state, { type: "move", direction: "up" }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    assert.deepEqual(ids(state.rows), ["b", "c", "(mine)", "(h)", "a"]);
    state = run(state, { type: "saveSucceeded" });
    assert.deepEqual(ids(state.baseline), ["b", "c", "mine", "(h)", "a"]);
    assert.equal(state.changed, true);
    const second = nextSave(state, counter());
    assert.deepEqual(second?.rows, state.rows, "the next save carries the edit made meanwhile");
});

test("a refused save restores the last saved order and shows the error", () => {
    let state = save(run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" }));
    state = run(state, { type: "playPause" }, { type: "chooseOption", option: "move-top" });
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)", "mine"]);
    state = save(state, { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(ids(state.rows), ["b", "c", "mine", "(h)", "a"], "back to the order the server holds");
    assert.equal(state.saveError, "Not allowed");
    assert.equal(nextSave(state), undefined, "nothing left to save");
    assert.deepEqual(state.focus, { zone: "rows", key: "a" });
    const cleared = run(state, { type: "playPause" }, { type: "chooseOption", option: "move-top" });
    assert.equal(cleared.saveError, undefined, "the next change starts afresh");
});

function editWhileSaving(): RowsEditorState {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, { type: "move", direction: "up" }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    assert.deepEqual(ids(state.rows), ["b", "c", "(mine)", "(h)", "a"]);
    return state;
}

test("a refused save keeps an edit made while it was out, replayed on the last saved order", () => {
    const state = run(editWhileSaving(), { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)", "(mine)"]);
    assert.equal(state.saveError, "Not allowed");
    assert.deepEqual(nextSave(state)?.rows, state.rows, "the kept edit saves next");
});

const FIVE = ["a", "b", "c", "d", "e"].map((id, position) => row(id, position));

function dropWhileSaving(first: EditorAction[], drag: EditorAction[]): RowsEditorState {
    let state = run(loaded(FIVE, []), ...first);
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    return run(state, { type: "saveStarted", save: sent }, ...drag);
}

test("a drop replayed after a refused save lands beside the rows it was dropped between, as Apple's applyingDragPlacement", () => {
    const down: EditorAction = { type: "move", direction: "down" };
    const up: EditorAction = { type: "move", direction: "up" };
    const select: EditorAction = { type: "select" };
    const refused: EditorAction = { type: "saveFailed", message: "Not allowed", uncertain: false };
    const below = dropWhileSaving([down, down, down, down, { type: "playPause" }, { type: "chooseOption", option: "move-top" }], [down, select, down, down, select]);
    assert.deepEqual(ids(below.rows), ["e", "b", "c", "a", "d"]);
    assert.deepEqual(ids(run(below, refused).rows), ["b", "c", "a", "d", "e"], "a stays between c and d");
    const last = dropWhileSaving([{ type: "playPause" }, { type: "chooseOption", option: "move-bottom" }], [up, up, select, down, select]);
    assert.deepEqual(ids(last.rows), ["b", "c", "e", "d", "a"]);
    assert.deepEqual(ids(run(last, refused).rows), ["a", "b", "c", "e", "d"], "d stays below e");
});

test("dropping a row where it was is no edit, so a refused save replays nothing", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, { type: "move", direction: "up" }, { type: "move", direction: "up" });
    assert.deepEqual(state.focus, { zone: "rows", key: "c" });
    state = run(state, { type: "select" }, { type: "select" });
    assert.equal(state.unsent.length, 0);
    state = run(state, { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(ids(state.rows), ids(state.baseline));
    assert.equal(nextSave(state), undefined);
});

/** a b c d e with a sent to the bottom and saving, then e grabbed and slid up one: b c e d a on screen. */
function grabWhileSaving(): RowsEditorState {
    const state = dropWhileSaving([{ type: "playPause" }, { type: "chooseOption", option: "move-bottom" }], [
        { type: "move", direction: "up" }, { type: "select" }, { type: "move", direction: "up" },
    ]);
    assert.deepEqual(state.grab, { id: "e", origin: 3, index: 2 });
    assert.deepEqual(ids(displayedRows(state)), ["b", "c", "e", "d", "a"]);
    return state;
}

test("a refused save keeps a grab beside the row it was slid next to, over the restored order, until Select drops it or Back cancels it", () => {
    const state = run(grabWhileSaving(), { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(state.grab, { id: "e", origin: 4, index: 3 });
    assert.deepEqual(ids(displayedRows(state)), ["a", "b", "c", "e", "d"], "e stays above d, where it was slid, as Apple's applyingDragPlacement over committedRows");
    assert.deepEqual(state.focus, { zone: "rows", key: "e" });
    assert.equal(state.saveError, "Not allowed");
    assert.equal(nextSave(state), undefined, "no save while grabbed");
    const dropped = run(state, { type: "move", direction: "up" }, { type: "select" });
    assert.equal(dropped.grab, undefined);
    assert.deepEqual(ids(dropped.rows), ["a", "b", "e", "c", "d"]);
    assert.deepEqual(nextSave(dropped)?.rows, dropped.rows, "the drop saves the order the user sees");
    assert.deepEqual(dropped.focus, { zone: "rows", key: "e" });
    const cancelled = run(state, { type: "back" });
    assert.equal(cancelled.grab, undefined);
    assert.deepEqual(ids(cancelled.rows), ["a", "b", "c", "d", "e"]);
    assert.equal(nextSave(cancelled), undefined);
});

test("a grab that was not slid stays where its row lands after a refused save, and its drop saves nothing", () => {
    const state = dropWhileSaving([{ type: "playPause" }, { type: "chooseOption", option: "move-bottom" }], [{ type: "move", direction: "up" }, { type: "select" }]);
    assert.deepEqual(state.grab, { id: "e", origin: 3, index: 3 });
    const kept = run(state, { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(kept.grab, { id: "e", origin: 4, index: 4 });
    assert.deepEqual(ids(displayedRows(kept)), ["a", "b", "c", "d", "e"]);
    const dropped = run(kept, { type: "select" });
    assert.equal(dropped.grab, undefined);
    assert.equal(nextSave(dropped), undefined, "a drop in place saves nothing");
});

test("a refused save clamps a grab to fewer visible rows, and drops it when the restore hides its row", () => {
    const refused: EditorAction = { type: "saveFailed", message: "Not allowed", uncertain: false };
    const down: EditorAction = { type: "move", direction: "down" };
    // Hidden Rows, then Select on h shows it: a b c h mine, saving.
    const shown = run(loaded(), down, down, down, down, { type: "move", direction: "right" }, { type: "select" }, { type: "select" });
    assert.deepEqual(ids(shown.rows), ["a", "b", "c", "h", "mine"]);
    const sent = nextSave(shown, counter());
    assert.ok(sent !== undefined);
    const saving = run(shown, { type: "saveStarted", save: sent });
    const last = run(saving, { type: "move", direction: "up" }, { type: "move", direction: "up" }, { type: "move", direction: "up" }, { type: "select" }, down, down, down, down);
    assert.deepEqual(last.grab, { id: "a", origin: 0, index: 4 });
    const clamped = run(last, refused);
    assert.deepEqual(clamped.grab, { id: "a", origin: 0, index: 3 });
    assert.deepEqual(ids(displayedRows(clamped)), ["b", "c", "mine", "(h)", "a"]);
    const dropped = run(clamped, { type: "select" });
    assert.deepEqual(nextSave(dropped)?.rows, displayedRows(clamped), "the drop saves the order the user sees");
    const hidden = run(saving, { type: "select" }, refused);
    assert.equal(hidden.grab, undefined, "the restore hid the grabbed row");
    assert.deepEqual(ids(hidden.rows), ["a", "b", "c", "(h)", "mine"]);
});

test("a lost save keeps a grab across the reload and drops it only when the reloaded rows lose or hide its row", () => {
    const lost = run(grabWhileSaving(), { type: "saveFailed", message: "Network lost", uncertain: true });
    assert.equal(lost.phase.kind, "loading");
    assert.deepEqual(lost.grab, { id: "e", origin: 3, index: 2 });
    const waiting = run(lost, { type: "move", direction: "up" }, { type: "select" });
    assert.deepEqual(waiting.grab, lost.grab, "the grab neither slides nor drops while the rows reload");
    const [a, b, c, d, e] = FIVE as [ProfileSectionSetting, ProfileSectionSetting, ProfileSectionSetting, ProfileSectionSetting, ProfileSectionSetting];
    const reloaded = run(lost, { type: "loaded", load: CURRENT, rows: [b, c, d, e, a], saved: [] });
    assert.deepEqual(reloaded.grab, { id: "e", origin: 3, index: 2 });
    assert.deepEqual(ids(displayedRows(reloaded)), ["b", "c", "e", "d", "a"]);
    assert.deepEqual(reloaded.focus, { zone: "rows", key: "e" });
    assert.equal(reloaded.saveError, "Network lost");
    const dropped = run(reloaded, { type: "move", direction: "up" }, { type: "select" });
    assert.deepEqual(ids(dropped.rows), ["b", "e", "c", "d", "a"]);
    assert.deepEqual(nextSave(dropped)?.rows, dropped.rows, "the drop saves the order the user sees");
    const cancelled = run(reloaded, { type: "back" });
    assert.equal(cancelled.grab, undefined);
    assert.equal(nextSave(cancelled), undefined);
    const gone = run(lost, { type: "loaded", load: CURRENT, rows: [a, b, c, d], saved: [] });
    assert.equal(gone.grab, undefined, "the reloaded rows lost the grabbed row");
    assert.deepEqual(gone.focus, { zone: "rows", key: "a" });
    const hidden = run(lost, { type: "loaded", load: CURRENT, rows: [a, b, c, d, { ...e, hidden: true }], saved: [] });
    assert.equal(hidden.grab, undefined, "the reloaded rows hide the grabbed row");
    assert.equal(run(lost, { type: "loadFailed", load: CURRENT, message: "Server unreachable" }).grab, undefined, "a failed reload ends the grab");
});

test("a lost save keeps an edit made while it was out, replayed on the layout read again", () => {
    let state = run(editWhileSaving(), { type: "saveFailed", message: "Network lost", uncertain: true });
    state = run(state, { type: "loaded", load: CURRENT, rows: [B, C, H, MINE, A], saved: [] });
    assert.deepEqual(ids(state.rows), ["b", "c", "(h)", "(mine)", "a"]);
    assert.deepEqual(ids(state.baseline), ["b", "c", "(h)", "mine", "a"]);
    assert.deepEqual(nextSave(state)?.rows, state.rows, "the kept edit saves next");
});

test("a save whose answer was lost reads the layout again and keeps the error", () => {
    let state = save(run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" }), { type: "saveFailed", message: "Network lost", uncertain: true });
    assert.equal(state.phase.kind, "loading");
    assert.equal(state.changed, true);
    state = run(state, { type: "loaded", load: CURRENT, rows: [B, C, H, MINE, A], saved: [] });
    assert.equal(state.phase.kind, "ready");
    assert.equal(state.saveError, "Network lost");
    assert.equal(nextSave(state), undefined);
});

test("Done and Back leave only once saves settle, and stay once to show a failure", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const pending = nextSave(state, counter());
    assert.ok(pending !== undefined);
    state = run(state, { type: "saveStarted", save: pending }, { type: "back" });
    assert.equal(state.leaving, true);
    assert.equal(state.closed, false, "waits for the save");
    assert.deepEqual(run(state, { type: "move", direction: "down" }).focus, state.focus, "keys wait too");
    assert.equal(run(state, { type: "saveSucceeded" }).closed, true);

    const failed = run(state, { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.equal(failed.closed, false, "the failure shows first");
    assert.equal(failed.leaving, false);
    assert.equal(failed.saveError, "Not allowed");
    assert.equal(run(failed, { type: "back" }).closed, true, "the next Back leaves");

    const idle = run(loaded(), { type: "back" });
    assert.equal(idle.closed, true);
    assert.equal(idle.changed, false, "nothing saved, nothing to reload");
    assert.equal(run(initialEditorState(), { type: "back" }).closed, true, "Back leaves while loading");
});

test("library pages write to their own scope", () => {
    const spec = profileSectionOperations.replaceProfileSectionOverrides([], { kind: "library", libraryId: "7" });
    assert.equal(spec.method, "PUT");
    assert.equal(spec.path, "/profile/sections?scope=library&library_id=7");
    assert.equal(spec.retry, "never");
});

const TRENDING: AddRowEntry = { kind: "recipe", key: "trending_on_server", sectionType: "trending_on_server", title: "Trending on Server", config: undefined };
const MOODS: AddRowEntry = { kind: "recipe", key: "mood_feel_good", sectionType: "mood_collection", title: "Feel-Good", config: { mood: "feel_good" } };
const RAINY: AddRowEntry = { kind: "collection", key: "user:c1", collectionId: "c1", title: "Rainy days", isUserCollection: true };
const OSCARS: AddRowEntry = { kind: "collection", key: "lib:oscar", collectionId: "oscar", title: "Oscar Winners", isUserCollection: false };
const openAddRow: EditorAction = { type: "select", target: { zone: "footer", key: "add-row" } };
const openOptions: EditorAction = { type: "select", target: { zone: "footer", key: "options" } };
const add = (entry: AddRowEntry, id = "row-1"): EditorAction => ({ type: "addRow", entry, id });
const userAdded = (id: string, position: number, type: string, title: string, userConfig?: object) => ({
    id, section_id: undefined, position, hidden: false, removed: false, section_type: "", title: "", featured: null, item_limit: 20,
    is_user_added: true, user_section_type: type, user_title: title, config: undefined, user_config: userConfig,
});
const KEPT = [
    { id: "ovr-h", section_id: "h", position: null, hidden: true, removed: false, section_type: "", title: "", featured: null, item_limit: null, is_user_added: false, user_section_type: "", user_title: "", config: undefined, user_config: undefined },
    userAdded("mine", 4, "collection", "Mine", { user_collection_id: "col-1" }),
];

test("Add Row opens on the Rows tab with focus there, a tab takes focus, and Back returns focus to Add Row", () => {
    const opened = run(loaded(), { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "move", direction: "down" }, { type: "select" });
    assert.deepEqual(opened.overlay, { kind: "add-row", source: "recipes", focus: { zone: "sources", key: "recipes" } });
    assert.deepEqual(run(opened, { type: "move", direction: "up" }).focus, opened.focus, "the list behind takes no keys");
    const server = run(opened, { type: "chooseSource", source: "server" });
    assert.deepEqual(server.overlay, { kind: "add-row", source: "server", focus: { zone: "sources", key: "server" } });
    const closed = run(server, { type: "back" });
    assert.equal(closed.overlay.kind, "none");
    assert.equal(closed.leaving, false);
    assert.deepEqual(closed.focus, { zone: "footer", key: "add-row" });
    assert.equal(run(initialEditorState(), openAddRow).overlay.kind, "none", "not before the rows load");
});

test("a recipe adds a profile row after the page's last position and saves it, once", () => {
    let state = run(loaded(), openAddRow);
    assert.equal(isEntryPresent(state, TRENDING), false);
    state = run(state, add(TRENDING));
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)", "mine", "row-1"]);
    assert.deepEqual(state.rows.at(-1), { id: "row-1", sectionType: "trending_on_server", title: "Trending on Server", defaultTitle: "Trending on Server", featured: false, itemLimit: 20, hidden: false, isCustom: true, customized: true, position: 5, config: undefined });
    assert.deepEqual(state.overlay, { kind: "add-row", source: "recipes", focus: { zone: "entries", key: "trending_on_server" } }, "Add Row stays open on the added card");
    assert.equal(isEntryPresent(state, TRENDING), true);
    assert.deepEqual(nextPutBody(state), { overrides: [...KEPT, userAdded("row-1", 5, "trending_on_server", "Trending on Server")] });
    assert.deepEqual(run(state, add(TRENDING, "row-2")), state, "an added recipe is not added twice");
    const moods = run(loaded(), openAddRow, add(MOODS));
    assert.deepEqual(nextPutBody(moods), { overrides: [...KEPT, { ...userAdded("row-1", 5, "mood_collection", "Feel-Good"), user_config: { mood: "feel_good" } }] }, "a preset's config is saved with the row");
});

test("a recipe that matches a hidden row shows that row instead of adding another", () => {
    const hiddenTrending = row("t", 3, { sectionType: "trending_on_server", title: "trending on server", hidden: true });
    const state = run(loaded([A, B, hiddenTrending], []), openAddRow, add(TRENDING));
    assert.deepEqual(ids(state.rows), ["a", "b", "t"]);
    assert.equal(isEntryPresent(state, TRENDING), true);
});

test("your collections and server collections add pinned collection rows with Apple's config keys", () => {
    const personal = run(loaded(), openAddRow, { type: "chooseSource", source: "personal" }, add(RAINY));
    assert.deepEqual(personal.rows.at(-1)?.config, { user_collection_id: "c1" });
    assert.deepEqual(nextPutBody(personal), { overrides: [...KEPT, userAdded("row-1", 5, "collection", "Rainy days", { user_collection_id: "c1" })] });
    const server = run(loaded(), openAddRow, { type: "chooseSource", source: "server" }, add(OSCARS));
    assert.deepEqual(nextPutBody(server), { overrides: [...KEPT, userAdded("row-1", 5, "collection", "Oscar Winners", { library_collection_id: "oscar" })] });
    const pinned: AddRowEntry = { kind: "collection", key: "user:col-1", collectionId: "col-1", title: "Mine", isUserCollection: true };
    assert.equal(isEntryPresent(loaded(), pinned), true, "My Picks already pins col-1");
    assert.equal(isEntryPresent(loaded(), { ...pinned, isUserCollection: false }), false, "a server collection of the same id is another row");
});

test("a row added while a save is out is replayed after that save is refused or lost", () => {
    let state = run(loaded(), { type: "move", direction: "down" }, { type: "playPause" }, { type: "chooseOption", option: "toggle-visibility" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, openAddRow, add(RAINY));
    assert.deepEqual(ids(state.rows), ["a", "(b)", "c", "(h)", "mine", "row-1"]);
    const refused = run(state, { type: "saveFailed", message: "Not allowed", uncertain: false });
    assert.deepEqual(ids(refused.rows), ["a", "b", "c", "(h)", "mine", "row-1"], "the hide is undone, the added row stays");
    assert.equal(refused.overlay.kind, "add-row", "Add Row stays open");
    assert.deepEqual(nextPutBody(refused), { overrides: [...KEPT, userAdded("row-1", 5, "collection", "Rainy days", { user_collection_id: "c1" })] });
    const lost = run(state, { type: "saveFailed", message: "Network lost", uncertain: true }, { type: "loaded", load: CURRENT, rows: [B, A, C, H, row("x", 9, { isCustom: true })], saved: [] });
    assert.deepEqual(ids(lost.rows), ["b", "a", "c", "(h)", "x", "row-1"]);
    assert.equal(lost.rows.at(-1)?.position, 10, "after the highest position the server now holds");
    assert.deepEqual(nextSave(lost)?.rows, lost.rows, "the added row saves next");
});

test("Options opens with focus, Next Up Mode and Reset are submenus Back returns from, and Back returns focus to Options", () => {
    const opened = run(loaded(), openOptions);
    assert.deepEqual(opened.overlay, { kind: "options" });
    const nextUp = run(opened, { type: "openSubmenu", menu: "next-up" });
    assert.deepEqual(nextUp.overlay, { kind: "next-up" });
    assert.deepEqual(run(nextUp, { type: "back" }).overlay, { kind: "options" });
    assert.equal(run(nextUp, { type: "closeOverlay" }).overlay.kind, "none", "choosing a mode closes Options");
    const closed = run(opened, { type: "back" });
    assert.equal(closed.overlay.kind, "none");
    assert.deepEqual(closed.focus, { zone: "footer", key: "options" });
    assert.equal(closed.leaving, false);
    const loading = run(initialEditorState(), openOptions);
    assert.deepEqual(loading.overlay, { kind: "options" }, "Options open before the rows load");
    assert.equal(canReset(loading), false);
    assert.deepEqual(run(loading, { type: "openSubmenu", menu: "reset-confirm" }), loading, "Reset waits for the rows");
});

test("Reset to Server Default asks first, waits for a save that is out, then reads the layout again from nothing", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, openOptions, { type: "openSubmenu", menu: "reset-confirm" });
    assert.deepEqual(state.overlay, { kind: "reset-confirm" });
    assert.deepEqual(run(state, { type: "back" }).overlay, { kind: "options" }, "Back cancels the reset");
    state = run(state, { type: "confirmReset" });
    assert.equal(state.overlay.kind, "none");
    assert.equal(state.reset, "queued");
    assert.equal(resetDue(state), false, "it waits for the save that is out");
    assert.equal(run(state, openAddRow).overlay.kind, "none", "no edits while resetting");
    assert.equal(run(state, { type: "select", target: { zone: "footer", key: "done" } }).leaving, false, "Done waits out the reset");
    state = run(state, { type: "saveSucceeded" });
    assert.equal(nextSave(state), undefined);
    assert.equal(resetDue(state), true);
    state = run(state, { type: "resetStarted" });
    assert.equal(resetDue(state), false);
    state = run(state, { type: "resetSucceeded" });
    assert.equal(state.phase.kind, "loading");
    assert.deepEqual([state.rows, state.baseline, state.saved, state.unsent], [[], [], [], []]);
    assert.equal(state.changed, true, "the page reloads its rows");
    assert.deepEqual(state.focus, { zone: "footer", key: "options" }, "focus stays on Options");
    state = run(state, { type: "loaded", load: CURRENT, rows: [A, B, C, H], saved: [] });
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)"]);
    assert.equal(nextSave(state), undefined);
    assert.equal(run(state, { type: "back" }).closed, true);
});

test("a read started before a reset never brings back the overrides the reset deleted, as Apple's loadGeneration", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, openOptions, { type: "openSubmenu", menu: "reset-confirm" }, { type: "confirmReset" });
    state = run(state, { type: "saveFailed", message: "Network lost", uncertain: true });
    const before = state.load;
    assert.equal(state.phase.kind, "loading");
    state = run(state, { type: "resetStarted" }, { type: "resetSucceeded" });
    assert.notEqual(state.load, before, "the reset asks for a fresh read");
    state = run(state, { type: "loaded", load: before, rows: [B, C, H, MINE, A], saved: [HIDDEN_OVERRIDE, MINE_OVERRIDE] });
    assert.equal(state.phase.kind, "loading", "the earlier read's answer is dropped");
    state = run(state, { type: "loaded", load: CURRENT, rows: [A, B, C, H], saved: [] });
    assert.deepEqual(state.saved, [], "later saves build on the reset's empty set, so the deleted overrides are never sent back");
    assert.deepEqual(ids(state.rows), ["a", "b", "c", "(h)"]);
});

test("a read that answers while a reset is out is dropped, so the old layout never shows during the reset", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, openOptions, { type: "openSubmenu", menu: "reset-confirm" }, { type: "confirmReset" });
    state = run(state, { type: "saveFailed", message: "Network lost", uncertain: true }, { type: "resetStarted" });
    const during = run(state, { type: "loaded", load: CURRENT, rows: [B, C, H, MINE, A], saved: [HIDDEN_OVERRIDE, MINE_OVERRIDE] });
    assert.equal(during.phase.kind, "loading", "the read is dropped while the reset is out");
    assert.deepEqual(during.rows, state.rows);
    assert.equal(run(state, { type: "loadFailed", load: CURRENT, message: "Network lost" }).phase.kind, "loading", "and so is a failed read");
    const after = run(during, { type: "resetSucceeded" }, { type: "loaded", load: CURRENT, rows: [A, B, C, H], saved: [] });
    assert.deepEqual(ids(after.rows), ["a", "b", "c", "(h)"]);
});

test("a refused reset keeps the edits not yet sent and replays them on the layout read again; a lost one drops them", () => {
    let state = run(loaded(), { type: "playPause" }, { type: "chooseOption", option: "move-bottom" });
    const sent = nextSave(state, counter());
    assert.ok(sent !== undefined);
    state = run(state, { type: "saveStarted", save: sent }, openAddRow, add(OSCARS), { type: "back" }, openOptions, { type: "openSubmenu", menu: "reset-confirm" }, { type: "confirmReset" }, { type: "saveSucceeded" }, { type: "resetStarted" });
    const refused = run(state, { type: "resetFailed", message: "Not allowed", uncertain: false });
    assert.equal(refused.phase.kind, "loading");
    assert.equal(refused.saveError, "Not allowed");
    const failed = run(refused, { type: "loadFailed", load: CURRENT, message: "Unavailable" }, { type: "back" }, { type: "back" });
    assert.equal(failed.closed, false);
    assert.equal(failed.leaving, false);
    assert.deepEqual(failed.focus, { zone: "footer", key: "retry" });
    const retry = run(failed, { type: "select" }, { type: "loaded", load: CURRENT, rows: [A, B, C], saved: [] });
    assert.deepEqual(ids(nextSave(retry)!.rows), ["a", "b", "c", "row-1"]);
    assert.equal(run(save(retry), { type: "back" }).closed, true);
    const reloaded = run(refused, { type: "loaded", load: CURRENT, rows: [B, C, H, MINE, A], saved: [] });
    assert.deepEqual(ids(reloaded.rows), ["b", "c", "(h)", "mine", "a", "row-1"]);
    assert.equal(reloaded.saveError, "Not allowed", "the error stays until seen");
    assert.deepEqual(nextSave(reloaded)?.rows, reloaded.rows);
    const lost = run(state, { type: "resetFailed", message: "Network lost", uncertain: true }, { type: "loaded", load: CURRENT, rows: [A, B, C], saved: [] });
    assert.deepEqual(ids(lost.rows), ["a", "b", "c"]);
    assert.equal(nextSave(lost), undefined);
});

test("reset deletes the page's own overrides", () => {
    for (const [scope, path] of [[{ kind: "home" }, "/profile/sections?scope=home"], [{ kind: "library", libraryId: "7" }, "/profile/sections?scope=library&library_id=7"]] as const) {
        const spec = profileSectionOperations.resetProfileSectionOverrides(scope);
        assert.deepEqual([spec.method, spec.path, spec.retry, spec.body], ["DELETE", path, "never", undefined]);
    }
});
