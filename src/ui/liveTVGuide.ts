import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type GuidePosition, type TVListing } from "../api/liveTVOperations.ts";
import type { GuideCell, GuidePage, GuideRow } from "../contracts/v2/liveTV.ts";
import type { NativeSession } from "../session/session.ts";
import type { ScheduleZone } from "./liveTVTime.ts";

export const STEP = 30 * 60000;
export const WINDOW = 12 * STEP;
export const PAGE = 40;

export function windowStart(time: number): number { return Math.floor(time / STEP) * STEP; }

export function terms(text: string): string {
    return Array.from(text.trim().split(/\s+/).slice(0, 8).join(" ")).slice(0, 200).join("");
}

export interface LivePlace {
    channel?: string;
    previous?: string;
    fromPlayer?: boolean;
    index: number;
    instant?: number;
    program?: boolean;
    ahead?: boolean;
    top?: number;
    left?: number;
}

// TVLibraryScroll.advance adds up to half the distance after one screen of steady travel.
export class GuideHold {
    private direction = 0;
    private started = 0;
    private steps = 0;
    private extra = 0;

    reset(): void { this.direction = 0; }

    move(direction: number, repeat: boolean, now: number, visible: number): number {
        if (!repeat || direction !== this.direction) {
            this.direction = direction;
            this.started = now;
            this.steps = this.extra = 0;
        }
        if (++this.steps > visible && now - this.started > 400) {
            this.extra += Math.min(0.5, (now - this.started - 400) / 2500);
        }
        const step = 1 + Math.floor(this.extra);
        this.extra %= 1;
        return direction * step;
    }
}

export function destination(rows: readonly { channel: { id: string } }[], place: LivePlace, offset: number): number {
    for (const id of [place.channel, place.previous]) {
        if (!id) continue;
        const index = rows.findIndex(row => row.channel.id === id);
        if (index >= 0) return index;
    }
    return Math.max(0, Math.min(place.index - offset, rows.length - 1));
}

export function guideZone(page: Pick<GuidePage, "timezone" | "offsets">): (time: number) => ScheduleZone {
    try {
        const zone = new Intl.DateTimeFormat(undefined, { timeZone: page.timezone }).resolvedOptions().timeZone;
        return () => zone;
    } catch {
        return time => {
            let offset: number | undefined;
            for (const entry of page.offsets) {
                if (entry.from > time) break;
                offset = entry.seconds;
            }
            return offset;
        };
    }
}

export function gridCells(cells: GuideCell[]): GuideCell[] {
    const short = (cell: GuideCell) => cell.program && cell.program.listing !== "none" && cell.program.endAt - cell.program.startAt < 300000;
    const result: GuideCell[] = [];
    for (let i = 0; i < cells.length;) {
        const first = cells[i]!;
        let next = i + 1;
        if (short(first)) while (next < cells.length && short(cells[next]!)) next++;
        result.push(next === i + 1 ? first : { start: first.start, end: cells[next - 1]!.end, count: next - i });
        i = next;
    }
    return result;
}

function append(cells: GuideCell[], cell: GuideCell): void {
    const last = cells.at(-1);
    if (!last) { cells.push(cell); return; }
    if (cell.end <= last.end) return;
    if (last.end < cell.start) throw new Error("Incomplete guide row");
    if (!last.count && !cell.count && last.program?.id === cell.program?.id) last.end = cell.end;
    else cells.push({ ...cell, start: last.end });
}

export type GuideWindow = Awaited<ReturnType<typeof loadGuide>> & { zone: ReturnType<typeof guideZone> };

// A cursor moves down the same window. A time cut starts a new pass across the same channel positions.
export async function loadGuide(session: NativeSession, clock: Clock, signal: AbortSignal, listing: TVListing, start: number, position: GuidePosition) {
    const end = start + WINDOW;
    const authority = session.authoritySignal;
    const check = () => { if (signal.aborted || authority.aborted) throw new Error("Cancelled guide"); };
    restart: for (let attempt = 0; attempt <= 3; attempt++) {
        let first: GuidePage | undefined;
        let received = 0;
        const rows: GuideRow[] = [];
        const channels = new Set<string>();
        let more = false;
        let from = start;
        for (let pass = 0; from < end && pass < 12; pass++) {
            const seen = new Set<string>();
            let cursor: string | undefined;
            let through = end;
            let count = 0;
            do {
                check();
                const limit = position.limit - count;
                const at = first ? { offset: first.offset ?? position.offset } : position;
                let page: GuidePage;
                try {
                    page = await session.call({ ...liveTV.guide(from, end, listing, { ...at, limit, cursor }), profileScoped: true, signal });
                } catch (error) {
                    if (cursor && error instanceof ApiError && error.problemId === "invalid_cursor") continue restart;
                    throw error;
                }
                check();
                if (page.start !== from || page.end > end || page.items.length > limit) throw new Error("Invalid guide page");
                if (!first) { first = page; received = clock.now(); }
                else {
                    if (page.lineupRevision !== first.lineupRevision || page.searchRevision !== first.searchRevision || page.timezone !== first.timezone) continue restart;
                    for (const [id, summary] of page.summaries) first.summaries.set(id, summary);
                    first.offsets.push(...page.offsets);
                    first.searchPartial ||= page.searchPartial;
                }
                through = Math.min(through, page.end);
                for (const row of page.items) {
                    if (!pass) {
                        if (channels.has(row.channel.id)) throw new Error("Repeated guide channel");
                        channels.add(row.channel.id);
                        rows.push({ channel: row.channel, cells: [] });
                    }
                    const existing = rows[count++];
                    if (existing?.channel.id !== row.channel.id) continue restart;
                    for (const cell of row.cells) append(existing.cells, cell);
                }
                cursor = page.page?.nextCursor;
                more = !!cursor;
                if (cursor && (!page.items.length || seen.has(cursor))) throw new Error("Invalid guide cursor");
                if (cursor) seen.add(cursor);
            } while (cursor && count < position.limit);
            if (rows.length !== count) continue restart;
            from = through;
        }
        if (!first || from < end) throw new Error("Incomplete guide window");
        for (const row of rows) row.cells = gridCells(row.cells);
        first.offsets.sort((a, b) => a.from - b.from);
        return { ...first, end, items: rows, offset: first.offset ?? position.offset ?? 0, more, received };
    }
    throw new Error("Unstable guide lineup");
}
