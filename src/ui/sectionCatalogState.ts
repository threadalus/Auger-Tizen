import { ApiError } from "../api/errors.ts";
import type { Card, CatalogPage } from "../contracts/v2/catalog.ts";

const SECTION_PAGE_SIZE = 60;
const LOAD_MORE_LEAD = 6;
const MAX_THIN_PAGES = 4;

export interface SectionSnapshot {
    readonly page: CatalogPage;
    readonly firstPage?: CatalogPage;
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

function checkedCollection(previous: SectionSnapshot, first: CatalogPage): SectionSnapshot | undefined {
    const count = first.items.length;
    if (!count || count !== previous.firstPage?.items.length || !first.items.every((card, i) => card.id === previous.page.items[i]?.id)) return;
    const later = count < previous.page.items.length;
    if (later && (!first.nextCursor || !first.totalExact || !previous.page.totalExact || first.total === undefined || first.total !== previous.page.total)) return;

    // feedGrid retains the poster nodes only when the cards themselves did not change.
    const unchanged = JSON.stringify(first.items) === JSON.stringify(previous.firstPage.items);
    if (!later) {
        const page = unchanged ? { ...first, items: previous.page.items } : first;
        return { page, firstPage: page, cursors: new Set(), unavailable: false };
    }
    if (unchanged) return previous;
    const page = { ...previous.page, items: [...first.items, ...previous.page.items.slice(count)] };
    return { ...previous, firstPage: first, page };
}

/** Publish only completed batches, so failed refreshes leave the old snapshot usable. */
export async function readSectionCatalog(
    previous: SectionSnapshot | undefined,
    append: boolean,
    read: (cursor: string | undefined, limit: number) => Promise<CatalogPage>,
    signal: AbortSignal,
    mode: "batch" | "all" | "collection" | "check" | "titles" = "batch",
): Promise<SectionSnapshot> {
    const collection = mode === "collection" || mode === "check";
    let firstPage = append ? previous?.firstPage : undefined;
    let items: Card[] = append ? [...(previous?.page.items ?? [])] : [];
    const seen = new Set(items.map(card => card.id));
    let initialCount = items.length;
    let cursor = append ? previous?.page.nextCursor : undefined;
    let cursors = new Set(append ? previous?.cursors : undefined);
    const loaded = previous?.page.items.length ?? 0;
    // CollectionDetailViewModel.fetch publishes the first usable page, even a single card.
    const lead = mode === "titles" ? 1 : LOAD_MORE_LEAD;
    const fromTop = Math.max(collection ? 1 : lead, loaded);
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
            if (error instanceof ApiError && error.problemId === "invalid_cursor" && !restarted && (!collection || cursor !== undefined)) {
                restarted = true;
                // A fresh page must not re-arm the observer with the cursor just rejected.
                cursors = new Set(collection && cursor !== undefined ? [cursor] : []);
                cursor = undefined;
                items = [];
                seen.clear();
                initialCount = 0;
                thinPages = 0;
                totalExact = true;
                // Keep the Collection's append target so the replacement advances past the old end.
                if (!collection) target = fromTop;
                continue;
            }
            if (error instanceof ApiError && error.problemId === "invalid_cursor") throw new ApiError({ kind: "invalid_response", path: "catalog.page.cursor" });
            if (error instanceof ApiError && error.status === 404 && !append && !collection && mode !== "titles") {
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
        if (collection && cursor === undefined) {
            firstPage = { ...page, items: items.slice() };
            if (mode === "check" && !restarted && previous) {
                const checked = checkedCollection(previous, firstPage);
                if (checked) return checked;
            }
        }
        cursor = page.nextCursor;
        if (cursor !== undefined && cursors.has(cursor)) throw new ApiError({ kind: "invalid_response", path: "catalog.page.next_cursor" });
        const partial = mode === "batch" && thinPages >= MAX_THIN_PAGES && items.length > initialCount;
        if (cursor === undefined || partial || (mode !== "all" && items.length >= target)) {
            return { page: { ...page, items, totalExact }, cursors, unavailable: false, ...(firstPage && { firstPage }) };
        }
    }
}

export function sectionCountLabel(page: CatalogPage): string | undefined {
    const count = page.totalExact ? page.total : page.nextCursor === undefined ? page.items.length : undefined;
    return count === undefined ? undefined : `${count.toLocaleString()} item${count === 1 ? "" : "s"}`;
}
