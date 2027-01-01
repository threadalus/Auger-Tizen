import { ApiError } from "../api/errors.ts";
import type { Card, CatalogPage } from "../contracts/v2/catalog.ts";

const SECTION_PAGE_SIZE = 60;
const LOAD_MORE_LEAD = 6;
const MAX_THIN_PAGES = 4;

export interface SectionSnapshot {
    readonly page: CatalogPage;
    readonly cursors: ReadonlySet<string>;
    readonly unavailable: boolean;
}

/** Keep the next title in the same slot, or step back when the last one leaves. */
export function removeSectionTitle(page: CatalogPage, id: string): { page: CatalogPage; neighbor: Card | undefined } | undefined {
    const index = page.items.findIndex(item => item.id === id);
    if (index < 0) return undefined;
    const items = page.items.filter(item => item.id !== id);
    return { page: { ...page, items, total: items.length }, neighbor: items[index] ?? items[index - 1] };
}

/** Publish only completed batches, so failed refreshes leave the old snapshot usable. */
export async function readSectionCatalog(
    previous: SectionSnapshot | undefined,
    append: boolean,
    read: (cursor: string | undefined, limit: number) => Promise<CatalogPage>,
    signal: AbortSignal,
    mode: "batch" | "all" | "collection" | "titles" = "batch",
): Promise<SectionSnapshot> {
    let items: Card[] = append ? [...(previous?.page.items ?? [])] : [];
    const seen = new Set(items.map(card => card.id));
    let initialCount = items.length;
    let cursor = append ? previous?.page.nextCursor : undefined;
    let cursors = new Set(append ? previous?.cursors : undefined);
    const loaded = previous?.page.items.length ?? 0;
    // CollectionDetailViewModel.fetch publishes the first usable page, even a single card.
    const lead = mode === "titles" ? 1 : LOAD_MORE_LEAD;
    const fromTop = Math.max(mode === "collection" ? 1 : lead, loaded);
    let target = append ? items.length + lead : fromTop;
    let totalExact = !append || previous?.page.totalExact === true;
    let restarted = false;
    let thinPages = 0;
    for (;;) {
        if (signal.aborted) throw new ApiError({ kind: "aborted" });
        if (cursor !== undefined) {
            if (cursors.has(cursor)) throw new ApiError({ kind: "invalid_response", path: "catalog.page.next_cursor" });
            cursors.add(cursor);
        }
        let page: CatalogPage;
        try {
            page = await read(cursor, SECTION_PAGE_SIZE);
        } catch (error) {
            if (signal.aborted) throw new ApiError({ kind: "aborted" });
            if (error instanceof ApiError && error.problemId === "invalid_cursor" && !restarted && (mode !== "collection" || cursor !== undefined)) {
                restarted = true;
                // A fresh page must not re-arm the observer with the cursor just rejected.
                cursors = new Set(mode === "collection" && cursor !== undefined ? [cursor] : []);
                cursor = undefined;
                items = [];
                seen.clear();
                initialCount = 0;
                thinPages = 0;
                totalExact = true;
                // Keep the Collection's append target so the replacement advances past the old end.
                if (mode !== "collection") target = fromTop;
                continue;
            }
            if (error instanceof ApiError && error.problemId === "invalid_cursor") throw new ApiError({ kind: "invalid_response", path: "catalog.page.cursor" });
            if (error instanceof ApiError && error.status === 404 && !append && mode !== "collection" && mode !== "titles") {
                return { page: { items: [], nextCursor: undefined, total: 0, totalExact: true }, cursors: new Set(), unavailable: true };
            }
            throw error;
        }
        if (signal.aborted) throw new ApiError({ kind: "aborted" });
        if (page.items.length < LOAD_MORE_LEAD) thinPages++;
        totalExact = totalExact && page.totalExact;
        for (const card of page.items) {
            if (seen.has(card.id)) continue;
            seen.add(card.id);
            items.push(card);
        }
        cursor = page.nextCursor;
        if (cursor !== undefined && cursors.has(cursor)) throw new ApiError({ kind: "invalid_response", path: "catalog.page.next_cursor" });
        const partial = mode === "batch" && thinPages >= MAX_THIN_PAGES && items.length > initialCount;
        if (cursor === undefined || partial || (mode !== "all" && items.length >= target)) {
            return { page: { ...page, items, totalExact }, cursors, unavailable: false };
        }
    }
}

export function sectionCountLabel(page: CatalogPage): string | undefined {
    const count = page.totalExact ? page.total : page.nextCursor === undefined ? page.items.length : undefined;
    return count === undefined ? undefined : `${count.toLocaleString()} item${count === 1 ? "" : "s"}`;
}
