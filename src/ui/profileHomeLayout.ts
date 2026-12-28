// silo-apple b4da090b ProfileHomeLayout.swift (AGPL-3.0-or-later).

import type { ProfileSectionSetting, SectionOverride } from "../contracts/v2/profileSections.ts";
import { uuidV4 } from "./watchPartyApi.ts";

const USER_COLLECTION_KEY = "user_collection_id";
const LIBRARY_COLLECTION_KEY = "library_collection_id";
const COLLECTION_ROW_TYPES: ReadonlySet<string> = new Set(["collection", "user_collection", "library_collection"]);

/**
 * The override set to save after the profile reordered, showed, hid, added or removed rows.
 * `rows` is the whole settings list in its new order with each row's new `hidden`; `baseline` is the list as last read or saved; `saved` is what the profile saved before.
 *
 * Positions are written only once the profile orders the page: `rows` changes the order of `baseline`, a new row was moved,
 * or an admin row's saved override already pins one. Until then the page follows the admin's order (the server uses any saved position),
 * so a show or hide stores only visibility, and an admin row without a saved override gets one only when it is hidden.
 * A removed profile-built row loses its override, which deletes it; saved overrides of admin rows not in `rows` are kept.
 */
export function layoutOverrides(
    rows: readonly ProfileSectionSetting[],
    baseline: readonly ProfileSectionSetting[],
    saved: readonly SectionOverride[],
    newId: () => string = uuidV4,
): SectionOverride[] {
    // The server applies the last override saved for a section, so the last one wins here too.
    const latest = new Map<string, { readonly index: number; readonly override: SectionOverride }>();
    saved.forEach((override, index) => latest.set(matchKey(override), { index, override }));

    const ordered = pageIsOrdered(rows, baseline, saved);

    const used = new Set<number>();
    const result: SectionOverride[] = [];
    rows.forEach((row, position) => {
        const match = latest.get(row.isCustom ? `custom:${row.id}` : `section:${row.id}`);
        if (match === undefined) {
            if (row.isCustom) {
                result.push({
                    id: row.id === "" ? newId() : row.id,
                    sectionId: "",
                    position: ordered ? position : row.position,
                    hidden: row.hidden,
                    removed: false,
                    sectionType: "",
                    title: "",
                    featured: row.featured ? true : null,
                    itemLimit: row.itemLimit > 0 ? row.itemLimit : null,
                    isUserAdded: true,
                    userSectionType: row.sectionType,
                    userTitle: row.title,
                    userConfig: row.config,
                });
            } else if (ordered || row.hidden) {
                result.push({
                    id: newId(), sectionId: row.id, position: ordered ? position : null, hidden: row.hidden, removed: false,
                    sectionType: "", title: "", featured: null, itemLimit: null, isUserAdded: false, userSectionType: "", userTitle: "",
                });
            }
            return;
        }
        used.add(match.index);
        const { override } = match;
        const kept = ordered ? position : row.isCustom && override.position === null ? row.position : override.position;
        result.push({ ...override, id: override.id === "" ? newId() : override.id, position: kept, hidden: row.hidden });
    });

    const latestIndices = new Set([...latest.values()].map(entry => entry.index));
    saved.forEach((override, index) => {
        if (used.has(index) || !latestIndices.has(index) || override.isUserAdded || override.sectionId === "") return;
        result.push(override);
    });
    return result;
}

/** One past the highest position on the page: admin positions can be sparse, so the row count could land a new row above others. */
export function nextAppendPosition(rows: readonly ProfileSectionSetting[]): number {
    return Math.max(-1, ...rows.map(row => row.position)) + 1;
}

export function makeCollectionRow(options: {
    readonly id?: string;
    readonly title: string;
    readonly collectionId: string;
    readonly isUserCollection: boolean;
    readonly position: number;
    readonly itemLimit?: number;
    readonly featured?: boolean;
}): ProfileSectionSetting {
    return {
        id: options.id ?? uuidV4(),
        sectionType: "collection",
        title: options.title,
        defaultTitle: options.title,
        featured: options.featured ?? false,
        itemLimit: options.itemLimit ?? 20,
        hidden: false,
        isCustom: true,
        customized: true,
        position: options.position,
        config: { [options.isUserCollection ? USER_COLLECTION_KEY : LIBRARY_COLLECTION_KEY]: options.collectionId },
    };
}

export function matchingCollectionRow(collectionId: string, isUserCollection: boolean, rows: readonly ProfileSectionSetting[]): ProfileSectionSetting | undefined {
    const key = isUserCollection ? USER_COLLECTION_KEY : LIBRARY_COLLECTION_KEY;
    return rows.find(row => COLLECTION_ROW_TYPES.has(row.sectionType.toLowerCase()) && row.config?.[key] === collectionId && collectionId !== "");
}

export function pinnedCollectionRow(collectionId: string, isUserCollection: boolean, rows: readonly ProfileSectionSetting[]): ProfileSectionSetting | undefined {
    return matchingCollectionRow(collectionId, isUserCollection, rows.filter(row => !row.hidden));
}

export function setCollectionPin(rows: readonly ProfileSectionSetting[], collection: { id: string; personal: boolean; title: string }, pinned: boolean): readonly ProfileSectionSetting[] {
    const { id, personal, title } = collection;
    if (!!pinnedCollectionRow(id, personal, rows) === pinned) return rows;
    if (!pinned) return rows.flatMap(row => {
        if (row.hidden || !matchingCollectionRow(id, personal, [row])) return [row];
        return row.isCustom ? [] : [{ ...row, hidden: true }];
    });
    const hidden = matchingCollectionRow(id, personal, rows);
    if (hidden) return rows.map(row => row === hidden ? { ...row, hidden: false } : row);
    return [...rows, makeCollectionRow({ title, collectionId: id, isUserCollection: personal, position: nextAppendPosition(rows) })];
}

export interface CollectionShuffleScope {
    readonly kind: "user_collection" | "library_collection";
    readonly id: string;
}

/** The Server resolves a personal Collection first when both keys are present. */
export function rowShuffleScope(sectionId: string, rows: readonly ProfileSectionSetting[]): CollectionShuffleScope | undefined {
    const row = rows.find(entry => entry.id === sectionId);
    if (!row || row.hidden || !COLLECTION_ROW_TYPES.has(row.sectionType.toLowerCase())) return undefined;
    const personal = row.config?.[USER_COLLECTION_KEY];
    if (typeof personal === "string" && personal.trim() !== "") return { kind: "user_collection", id: personal };
    const library = row.config?.[LIBRARY_COLLECTION_KEY];
    if (typeof library === "string" && library.trim() !== "") return { kind: "library_collection", id: library };
    return undefined;
}

function pageIsOrdered(rows: readonly ProfileSectionSetting[], baseline: readonly ProfileSectionSetting[], saved: readonly SectionOverride[]): boolean {
    const before = sharedOrder(baseline, rows);
    return sharedOrder(rows, baseline).some((id, index) => id !== before[index])
        || saved.some(override => override.sectionId !== "" && override.position !== null)
        || movedNewRow(rows, baseline);
}

function movedNewRow(rows: readonly ProfileSectionSetting[], baseline: readonly ProfileSectionSetting[]): boolean {
    const known = new Set(baseline.map(row => row.id));
    const firstNew = rows.findIndex(row => !known.has(row.id));
    if (firstNew < 0) return false;
    let previous: number | undefined;
    for (const row of rows.slice(firstNew)) {
        if (known.has(row.id) || (previous !== undefined && row.position < previous)) return true;
        previous = row.position;
    }
    return false;
}

function sharedOrder(a: readonly ProfileSectionSetting[], b: readonly ProfileSectionSetting[]): string[] {
    const ids = new Set(b.map(row => row.id));
    return a.map(row => row.id).filter(id => ids.has(id));
}

function matchKey(override: SectionOverride): string {
    return override.sectionId === "" ? `custom:${override.id}` : `section:${override.sectionId}`;
}
