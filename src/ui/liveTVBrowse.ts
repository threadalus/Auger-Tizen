import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type TVListing } from "../api/liveTVOperations.ts";
import { operations } from "../api/operations.ts";
import type { decodeCollections, decodeGroups, GuideCell, GuideRow, LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowProgram } from "../contracts/v2/liveTV.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import type { NativeSession } from "../session/session.ts";
import type { FocusTarget } from "./browseFocus.ts";
import { guideZone, loadGuide, PAGE, STEP, terms, WINDOW, windowStart, type GuideWindow, type LivePlace } from "./liveTVGuide.ts";
import { OnNow } from "./liveTVOnNow.ts";
import type { ScheduleZone } from "./liveTVTime.ts";

export interface Selection {
    channel: LiveTVChannel;
    cell: GuideCell | undefined;
    slot: LiveTVOnNowProgram | undefined;
    next: LiveTVOnNowProgram | undefined;
    zone: (time: number) => ScheduleZone;
}

type Filter = { kind: "all" | "favorites" } | { kind: "group"; name: string } | { kind: "collection"; id: string; name: string };
type Panel =
    | { kind: "time" }
    | { kind: "filters" | "collections"; groups: ReturnType<typeof decodeGroups>["items"]; collections: ReturnType<typeof decodeCollections>["items"]; loading: boolean; failed: boolean; cursor?: string | undefined }
    | { kind: "details" | "menu"; selection: Selection; description?: string | undefined; library?: string }
    | { kind: "search"; text: string; everywhere: boolean; items?: readonly LiveTVOnNowItem[] | undefined; failed?: boolean; partial?: boolean; input?: HTMLInputElement };

const VIEW = "auger.liveView";
export type LiveFocus = FocusTarget | "enter" | "pending";

export class LiveBrowse {
    readonly onNow: OnNow;
    readonly clock: Clock;
    readonly paint: (focus?: LiveFocus) => void;
    private readonly session: NativeSession;
    private readonly storage: PublicStorage | undefined;
    private readonly refused: () => void;
    private readonly authority: AbortSignal;
    private visit = new AbortController();
    private paging: { page: GuideWindow } | undefined;
    private saving: AbortController | undefined;
    private serverOffset = 0;
    private cancelTick: (() => void) | undefined;
    tick: (() => void) | undefined;
    private cancelPreview: (() => void) | undefined;
    private preview: AbortController | undefined;
    private descriptions = new Map<string, string>();
    private dirty = false;
    private start: number | undefined;
    private searchSince: number | undefined;
    panel: Panel | undefined;
    filter: Filter = { kind: "all" };
    query = "";
    view: "guide" | "onNow" = "guide";
    place: LivePlace = { index: 0 };
    guide: GuideWindow | undefined;
    failed = false;
    writeFailed = false;

    constructor(session: NativeSession, clock: Clock, storage: PublicStorage | undefined, paint: (focus?: LiveFocus) => void, refused: () => void) {
        this.session = session;
        this.clock = clock;
        this.storage = storage;
        this.paint = paint;
        this.refused = refused;
        this.authority = session.authoritySignal;
        this.authority.addEventListener("abort", () => this.clear(), { once: true });
        try { if (storage?.getItem(VIEW) === "onNow") this.view = "onNow"; } catch { /* Use Guide. */ }
        this.onNow = new OnNow(session, clock, () => { paint(); this.schedule(); }, refused, () => this.listing());
    }

    get loaded(): boolean { return this.view === "guide" ? !!this.guide : this.onNow.loaded; }
    get now(): number { return this.view === "onNow" ? this.onNow.now : this.clock.now() + this.serverOffset; }
    get filtered(): boolean { return this.filter.kind !== "all" || !!this.query; }

    get checking(): boolean {
        const partial = this.view === "guide" ? this.guide?.searchPartial : this.onNow.searchPartial;
        return !!partial && this.clock.now() - (this.searchSince ?? this.clock.now()) < 30000;
    }

    private listing(q = this.query, everywhere = false): TVListing {
        const filter = this.filter;
        const scope = everywhere || filter.kind === "all" ? {} : filter.kind === "group" ? { group: filter.name }
            : filter.kind === "collection" ? { collection_id: filter.id } : { favorites_only: true as const };
        return q ? { ...scope, q } : scope;
    }

    cover(): void {
        this.saving?.abort();
        this.saving = undefined;
        this.stopReading();
    }

    private stopReading(): void {
        this.visit.abort();
        this.onNow.cover();
        this.stopPreview();
        this.cancelTick?.();
        this.tick = undefined;
        this.paging = undefined;
        this.writeFailed = false;
        this.panel = undefined;
    }

    clear(): void {
        this.cover();
        this.guide = this.start = undefined;
        this.onNow.clear();
        this.descriptions.clear();
        this.place = { index: 0 };
        this.filter = { kind: "all" };
        this.query = "";
        this.serverOffset = 0;
        this.failed = this.dirty = false;
    }

    private begin(): AbortSignal {
        this.stopReading();
        this.visit = new AbortController();
        return this.visit.signal;
    }

    async refresh(): Promise<void> {
        if (this.authority.aborted) return;
        const signal = this.begin();
        this.dirty = false;
        if (this.view === "onNow") return this.onNow.refresh();
        const start = this.start ?? windowStart(this.now);
        const place = this.place;
        try {
            const choice = this.onNow.readZoneChoice(signal);
            const read = (around?: string, offset?: number) => loadGuide(this.session, this.clock, signal, this.listing(), start, { limit: PAGE, around, offset });
            let page: Awaited<ReturnType<typeof read>> | undefined;
            for (const id of new Set([place.channel, place.previous])) {
                if (!id) continue;
                try {
                    const around = await read(id);
                    if (around.items.some(row => row.channel.id === id)) { page = around; break; }
                } catch (error) {
                    // around returns 404 for a station outside the new lineup or filter.
                    if (!(error instanceof ApiError && error.status === 404)) throw error;
                }
                if (signal.aborted) return;
            }
            if (!page) {
                const offset = Math.max(0, place.index - PAGE / 2);
                page = await read(undefined, offset);
                if (signal.aborted) return;
                if (offset && !page.items.length && page.total) page = await read(undefined, Math.max(0, page.total - PAGE));
            }
            const chosen = await choice;
            if (signal.aborted) return;
            this.serverOffset = page.serverTime - page.received;
            this.guide = { ...page, zone: chosen ? guideZone(page) : () => undefined };
            this.descriptions.clear();
            this.failed = false;
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ApiError && (error.status === 403 || error.problemId === "capability_disabled")) return this.refused();
            this.failed = true;
        }
        this.paint();
        this.schedule();
    }

    private schedule(): void {
        this.cancelTick?.();
        const page = this.guide;
        if (this.panel || this.visit.signal.aborted) return;
        if (this.checking) {
            this.searchSince ??= this.clock.now();
            this.cancelTick = this.clock.schedule(() => void this.refresh(), 1500);
            return;
        }
        if (!page || this.view !== "guide") return;
        this.cancelTick = this.clock.schedule(() => {
            const following = !this.place.program || !this.place.instant || (this.place.ahead && this.place.instant <= this.now);
            if (!this.start && following && windowStart(this.now) !== page.start) {
                if (following) delete this.place.instant;
                void this.refresh();
            } else {
                this.tick?.();
                this.schedule();
            }
        }, 30000);
    }

    async nearEdge(index: number): Promise<void> {
        const page = this.guide;
        const signal = this.visit.signal;
        if (!page || signal.aborted || this.paging?.page === page || this.failed || this.panel) return;
        const before = page.offset > 0 && index < 12;
        if (!before && (!page.more || index < page.items.length - 12)) return;
        const request = this.paging = { page };
        const limit = before ? Math.min(PAGE, page.offset) : PAGE;
        const offset = before ? page.offset - limit : page.offset + page.items.length;
        try {
            const next = await loadGuide(this.session, this.clock, signal, this.listing(), page.start, { limit, offset });
            if (signal.aborted || this.guide !== page) return;
            if (next.lineupRevision !== page.lineupRevision || next.searchRevision !== page.searchRevision || next.timezone !== page.timezone) {
                void this.refresh();
                return;
            }
            const loaded = new Set(page.items.map(row => row.channel.id));
            if (next.offset !== offset || !next.items.length || next.items.some(row => loaded.has(row.channel.id)) || (before && next.items.length !== limit)) {
                throw new Error("Unexpected channel page");
            }
            // Retain one page either side. A late response must never evict a viewer who reversed direction.
            const excess = page.items.length + next.items.length - 3 * PAGE;
            if (excess > 0) {
                const current = this.place.index - page.offset;
                if (before ? current >= page.items.length - excess : current < excess) {
                    this.paging = undefined;
                    void this.nearEdge(current);
                    return;
                }
                if (before) {
                    page.items.splice(-excess);
                    page.more = true;
                } else {
                    page.items.splice(0, excess);
                    page.offset += excess;
                }
                const retained = new Set<string>();
                for (const row of page.items) for (const cell of row.cells) {
                    if (cell.program?.mediaItemId) retained.add(cell.program.mediaItemId);
                }
                for (const id of page.summaries.keys()) if (!retained.has(id)) page.summaries.delete(id);
                this.descriptions.clear();
            }
            if (before) {
                page.items.unshift(...next.items);
                page.offset = offset;
            } else {
                page.items.push(...next.items);
                page.more = next.more;
            }
            for (const [id, summary] of next.summaries) page.summaries.set(id, summary);
            for (const offset of next.offsets) if (!page.offsets.some(entry => entry.from === offset.from)) page.offsets.push(offset);
            page.offsets.sort((a, b) => a.from - b.from);
        } catch (error) {
            if (signal.aborted || this.guide !== page) return;
            if (error instanceof ApiError && (error.status === 403 || error.problemId === "capability_disabled")) return this.refused();
            this.failed = true;
        } finally {
            if (this.paging === request) this.paging = undefined;
        }
        if (!signal.aborted) this.paint();
    }

    choose(view: "guide" | "onNow", filter = this.filter, query = this.query, place?: LivePlace): void {
        const changed = filter !== this.filter || query !== this.query;
        if (!changed && !place && view === this.view && this.loaded && !this.failed) {
            this.close("enter");
            return;
        }
        if (view !== this.view) {
            try { this.storage?.setItem(VIEW, view); } catch { /* Keep the choice for this visit. */ }
        }
        if (place) this.place = place;
        else if (changed) this.place = { index: 0 };
        if (!place && view !== this.view) this.start = undefined;
        this.view = view;
        this.filter = filter;
        this.query = query;
        this.searchSince = undefined;
        this.guide = undefined;
        this.onNow.clearListing();
        this.failed = false;
        void this.refresh();
        this.paint("pending");
    }

    clearFilter(): void {
        this.choose(this.view, this.query ? this.filter : { kind: "all" }, "");
    }

    shift(delta: number): number {
        const current = windowStart(this.now);
        return Math.max(current - 96 * STEP, Math.min(current + 14 * 48 * STEP - WINDOW - STEP, (this.guide?.start ?? current) + delta));
    }

    showTime(delta: number): void {
        const start = delta ? this.shift(delta) : windowStart(this.now);
        this.start = start === windowStart(this.now) ? undefined : start;
        this.place = { ...this.place, instant: this.start ?? this.now, ahead: start > this.now };
        this.guide = undefined;
        void this.refresh();
        this.paint("pending");
    }

    selectChannel(id: string): void {
        if (this.place.channel === id) return;
        const previous = this.place.previous ?? this.place.channel;
        this.place = { channel: id, index: this.place.index, ...(previous ? { previous } : {}) };
        if (this.view === "guide" && !this.guide?.items.some(row => row.channel.id === id)) this.guide = undefined;
    }

    selection(row: GuideRow, cell?: GuideCell): Selection {
        const page = this.guide!;
        const slot = (cell?: GuideCell) => cell?.program && cell.program.listing !== "none"
            ? { program: cell.program, summary: cell.program.mediaItemId ? page.summaries.get(cell.program.mediaItemId) : undefined } : undefined;
        const next = cell && cell.program?.listing !== "none" ? row.cells.find(other => other.start >= cell.end && other.program && other.program.listing !== "none") : undefined;
        return { channel: row.channel, cell, slot: slot(cell), next: slot(next), zone: page.zone };
    }

    scheduleForPlayer(): LiveTVChannel[] {
        if (this.view === "onNow") return this.onNow.rows.map(item => item.channel);
        const page = this.guide;
        if (!page) return [];
        const now = this.now;
        this.onNow.seed(page.items.map(row => {
            const cell = row.cells.find(entry => entry.start <= now && now < entry.end);
            const { slot, next } = this.selection(row, cell);
            return { channel: row.channel, now: slot, next, upcoming: undefined, reason: undefined };
        }), now, page.zone(now));
        return page.items.map(row => row.channel);
    }

    private stopPreview(): void {
        this.cancelPreview?.();
        this.preview?.abort();
    }

    previewHero(selection: Selection, show: (description?: string) => void): void {
        this.stopPreview();
        const { slot, channel } = selection;
        const page = this.guide;
        if (!page || this.visit.signal.aborted || this.panel) return;
        const controller = this.preview = new AbortController();
        const signal = controller.signal;
        this.cancelPreview = this.clock.schedule(() => {
            if (signal.aborted || page !== this.guide) return;
            const id = slot?.program.id;
            show(id ? this.descriptions.get(id) : undefined);
            if (channel.mode !== "live" || !id || slot?.summary?.overview || slot?.program.description || this.descriptions.has(id)) return;
            void this.session.call({ ...liveTV.program(id, channel.id), profileScoped: true, signal }).then(program => {
                if (signal.aborted || page !== this.guide) return;
                this.descriptions.set(id, program.description ?? "");
                show(program.description);
            }, () => { /* The compact programme still describes this slot. */ });
        }, 180);
    }

    close(target: LiveFocus = "enter"): void {
        const panel = this.panel;
        if (!panel) { this.paint(target); return; }
        const refresh = this.dirty || this.view === "onNow" || !this.guide;
        this.begin();
        if (refresh) void this.refresh();
        else this.schedule();
        this.paint(target);
    }

    open(panel: Panel): void {
        const signal = this.begin();
        this.panel = panel;
        if (panel.kind === "filters") void this.filters();
        this.paint("enter");
        if (panel.kind === "search") this.search(panel);
        if (panel.kind !== "details") return;
        const cell = panel.selection.cell;
        const boundary = () => {
            if (!cell || signal.aborted || this.now >= cell.end) return;
            const at = this.now < cell.start ? cell.start : cell.end;
            this.cancelTick = this.clock.schedule(() => {
                this.paint();
                boundary();
            }, at - this.now);
        };
        boundary();
        if (!panel.selection.slot) return;
        const { program } = panel.selection.slot;
        void this.session.call({ ...liveTV.program(program.id, panel.selection.channel.id), profileScoped: true, signal }).then(async full => {
            if (signal.aborted) return;
            panel.description = full.description;
            this.paint();
            if (!full.mediaItemId) return;
            const item = await this.session.call({ ...operations.getCatalogItem(full.mediaItemId), profileScoped: true, signal });
            if (signal.aborted || item.id !== full.mediaItemId) return;
            panel.library = item.id;
            panel.description = item.overview || panel.description;
            this.paint();
        }).catch(() => { /* A missing or restricted title has no library action. */ });
    }

    async filters(): Promise<void> {
        const panel = this.panel;
        if (panel?.kind !== "filters" || panel.loading) return;
        const signal = this.visit.signal;
        panel.loading = true;
        panel.failed = false;
        try {
            const [groups, collections] = await Promise.all([
                this.session.call({ ...liveTV.groups(panel.cursor), profileScoped: true, signal }),
                this.session.call({ ...liveTV.collections(), profileScoped: true, signal }),
            ]);
            if (signal.aborted) return;
            const revision = this.view === "guide" ? this.guide?.lineupRevision : this.onNow.revision;
            if (groups.lineupRevision !== collections.lineupRevision || (revision && groups.lineupRevision !== revision)) {
                this.dirty = true;
                this.close("enter");
                return;
            }
            if (panel.cursor && panel.cursor === groups.page?.nextCursor) throw new Error("Repeated group cursor");
            panel.groups.push(...groups.items);
            panel.cursor = groups.page?.nextCursor;
            panel.collections = collections.items;
        } catch {
            if (signal.aborted) return;
            panel.failed = true;
        }
        panel.loading = false;
        this.paint();
    }

    async mark(kind: "favorites" | "hidden-collections", id: string, marked: boolean): Promise<void> {
        if (this.saving || this.visit.signal.aborted) return;
        const origin = this.panel;
        const { signal } = this.saving = new AbortController();
        this.writeFailed = false;
        try {
            await this.session.call({ ...liveTV.mark(kind, id, marked), profileScoped: true, signal });
            if (signal.aborted) return;
            this.dirty = true;
            const panel = this.panel;
            if (kind === "favorites") {
                if ((panel?.kind === "details" || panel?.kind === "menu") && panel.selection.channel.id === id) {
                    panel.selection.channel = { ...panel.selection.channel, favorite: marked };
                }
                this.onNow.favorite(id, marked);
                const row = this.guide?.items.find(item => item.channel.id === id);
                if (row) row.channel = { ...row.channel, favorite: marked };
            } else {
                const collection = (panel?.kind === "collections" || panel?.kind === "filters") && panel.collections.find(entry => entry.id === id);
                if (collection) collection.hidden = marked;
                if (marked && this.filter.kind === "collection" && this.filter.id === id) this.filter = { kind: "all" };
            }
        } catch {
            if (signal.aborted || this.panel !== origin) return;
            this.writeFailed = true;
        } finally {
            if (!signal.aborted) this.saving = undefined;
        }
        if (this.panel) this.paint();
        else await this.refresh();
    }

    search(panel: Extract<Panel, { kind: "search" }>): void {
        this.stopPreview();
        const controller = this.preview = new AbortController();
        const signal = controller.signal;
        const q = terms(panel.text);
        const listing = this.listing(q, panel.everywhere);
        const since = this.clock.now();
        const read = async () => {
            try {
                const get = (cursor?: string) => this.session.call({ ...liveTV.onNow(cursor, listing, q ? 100 : 12), profileScoped: true, signal });
                const first = await get();
                if (signal.aborted) return;
                const items = [...first.items];
                let partial = first.searchPartial;
                let cursor = first.page?.nextCursor;
                for (let i = 1; i < 5 && cursor && q && items.at(-1)?.channel.matched?.by === "channel"; i++) {
                    const more = await get(cursor).catch(() => undefined);
                    if (signal.aborted) return;
                    if (!more || more.lineupRevision !== first.lineupRevision || more.searchRevision !== first.searchRevision) break;
                    partial ||= more.searchPartial;
                    items.push(...more.items);
                    cursor = more.page?.nextCursor;
                }
                panel.items = items;
                panel.failed = false;
                panel.partial = partial === true && this.clock.now() - since < 30000;
                if (panel.partial) this.cancelPreview = this.clock.schedule(() => void read(), 1500);
            } catch {
                if (signal.aborted) return;
                panel.failed = true;
                panel.items = [];
            }
            this.paint();
        };
        this.cancelPreview = this.clock.schedule(() => void read(), q ? 260 : 0);
    }

    showMatch(channel: LiveTVChannel, time: number, everywhere: boolean): void {
        const current = windowStart(this.now);
        this.start = time < current + WINDOW - STEP ? undefined : windowStart(time);
        this.choose("guide", everywhere ? { kind: "all" } : this.filter, "", { channel: channel.id, instant: time, index: 0, program: true, ahead: true });
    }
}
