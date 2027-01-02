import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type TVListing } from "../api/liveTVOperations.ts";
import { operations } from "../api/operations.ts";
import type { decodeCollections, decodeGroups, GuideCell, GuideRow, LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowProgram, ProgramKind } from "../contracts/v2/liveTV.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import type { NativeSession } from "../session/session.ts";
import type { FocusTarget } from "./browseFocus.ts";
import { GuideHold, guideZone, loadGuide, PAGE, STEP, terms, WINDOW, windowStart, type GuideWindow, type LivePlace } from "./liveTVGuide.ts";
import { OnNow } from "./liveTVOnNow.ts";
import type { ScheduleZone } from "./liveTVTime.ts";

export interface Selection {
    channel: LiveTVChannel;
    cell: GuideCell | undefined;
    slot: LiveTVOnNowProgram | undefined;
    next: LiveTVOnNowProgram | undefined;
    zone: (time: number) => ScheduleZone;
}

type ChannelFilter = { kind: "all" | "favorites" } | { kind: "group"; name: string; count?: number } | { kind: "collection"; id: string; name: string };
export type Filter = ChannelFilter & { programKind?: ProgramKind | undefined };
export function tvListing(filter: Filter, q: string, everywhere = false): TVListing {
    const scope = everywhere || filter.kind === "all" ? {} : filter.kind === "group" ? { group: filter.name }
        : filter.kind === "collection" ? { collection_id: filter.id } : { favorites_only: true as const };
    return { ...scope, ...(!everywhere && filter.programKind ? { program_kind: filter.programKind } : {}), ...(q ? { q } : {}) };
}

// Text search has its own revision. Check support with a type-only read first.
export function checkTypeSearch(session: NativeSession, listing: TVListing, signal: AbortSignal) {
    if (listing.q && listing.program_kind) {
        return session.call({ ...liveTV.onNow(undefined, { program_kind: listing.program_kind }, 1), profileScoped: true, signal });
    }
    return undefined;
}

export const CHECK_PROGRAMS_MS = 1500;
export const CHECK_PROGRAMS_LIMIT_MS = 30000;

type GuideColor = "type" | "channel" | "none";
type Panel =
    | { kind: "time" }
    | { kind: "filters" | "collections"; picker?: "program-kind" | "guide-color"; groups: ReturnType<typeof decodeGroups>["items"]; collections: ReturnType<typeof decodeCollections>["items"]; loading: boolean; failed: boolean; cursor?: string | undefined }
    | { kind: "details" | "menu"; selection: Selection; description?: string | undefined; library?: string; anchorKey?: string | undefined }
    | { kind: "search"; text: string; everywhere: boolean; items?: readonly LiveTVOnNowItem[] | undefined; failed?: boolean; partial?: boolean; pending?: boolean; input?: HTMLInputElement };

type Entry = {
    key: "guide" | "onNow" | "scope" | "retry";
    reset: boolean;
    moved?: "listing" | "control";
    change?: { filter: Filter; query: string };
};
const VIEW = "auger.liveView";
export type LiveFocus = FocusTarget | "enter" | "pending";

export class LiveBrowse {
    readonly hold = new GuideHold();
    readonly onNow: OnNow;
    readonly clock: Clock;
    readonly paint: (focus?: LiveFocus) => void;
    private readonly session: NativeSession;
    private readonly storage: PublicStorage | undefined;
    private readonly refused: () => void;
    private readonly authority: AbortSignal;
    private visit = new AbortController();
    private panelListing: AbortController | undefined;
    private paging: { page: GuideWindow } | undefined;
    private cancelPageRetry: (() => void) | undefined;
    private entry: Entry | undefined;
    private retryEntry: Entry | undefined;
    get retryReset(): boolean { return !!this.retryEntry?.reset; }
    guideColor: GuideColor = "type";
    private readonly colorKey: string;
    glide: ((from: LivePlace) => void) | undefined;
    private saving: AbortController | undefined;
    private favorites = new Map<string, { confirmed: boolean; desired: boolean; controller: AbortController; write: Promise<void> }>();
    scheduledOnly = false;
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
    private preferredView: "guide" | "onNow";
    private launch: LivePlace | undefined;
    private places: Record<"guide" | "onNow", LivePlace> = { guide: { index: 0 }, onNow: { index: 0 } };
    get place(): LivePlace { return this.places[this.view]; }
    set place(place: LivePlace) { this.places[this.view] = place; }
    guide: GuideWindow | undefined;
    failed = false;
    private cancelWarning: (() => void) | undefined;
    /** LiveTVStore.Notice: the save that was refused, shown for five seconds. */
    warning: "tv.favorite.saveFailed" | "tv.collections.saveFailed" | undefined;

    constructor(session: NativeSession, clock: Clock, storage: PublicStorage | undefined, paint: (focus?: LiveFocus) => void, refused: (channelId?: string) => void) {
        this.session = session;
        this.clock = clock;
        this.storage = storage;
        this.paint = paint;
        this.refused = refused;
        this.authority = session.authoritySignal;
        this.authority.addEventListener("abort", () => this.clear(), { once: true });
        try { if (storage?.getItem(VIEW) === "onNow") this.view = "onNow"; } catch { /* Use Guide. */ }
        this.preferredView = this.view;
        this.colorKey = "auger.guideColor." + JSON.stringify([session.server.serverId, session.activeProfile?.id]);
        try {
            const saved = storage?.getItem(this.colorKey);
            if (saved === "channel" || saved === "none") this.guideColor = saved;
        } catch { /* Use programme colours. */ }
        this.onNow = new OnNow(session, clock, () => this.finishRead(), refused, {
            missingCollection: () => this.missingCollection(),
            listing: () => this.listing(),
            accept: (count, partial) => this.acceptRead(count, partial),
            redraw: () => this.paint(),
            canRefresh: () => this.canRefresh,
            scheduledOnly: () => this.scheduledOnly,
        });
    }

    setGuideColor(color: GuideColor): void {
        this.guideColor = color;
        try { this.storage?.setItem(this.colorKey, color); } catch { /* Keep the choice for this visit. */ }
    }

    get loaded(): boolean { return this.view === "guide" ? !!this.guide : this.onNow.loaded; }
    get hasRows(): boolean { return this.view === "guide" ? !!this.guide?.items.length : this.onNow.hasRows; }
    get readFailed(): boolean { return this.view === "guide" ? this.failed : this.onNow.failed; }
    get now(): number { return this.view === "onNow" ? this.onNow.now : this.clock.now() + this.serverOffset; }
    get filtered(): boolean { return this.filter.kind !== "all" || !!this.filter.programKind || !!this.query; }

    get checking(): boolean { return this.searchSince !== undefined; }
    private get canRefresh(): boolean { return !this.retryEntry?.change && !this.checking; }

    private listing(q = this.query, everywhere = false, filter = this.filter): TVListing {
        return tvListing(filter, q, everywhere);
    }

    cover(): void {
        // The writer belongs to this Profile. Only its optimistic display belongs to the visit.
        for (const [id, state] of this.favorites) this.applyFavorite(id, state.confirmed);
        this.dismissWarning();
        this.saving?.abort();
        this.saving = undefined;
        this.stopReading();
    }

    private stopReading(keepListing = false): void {
        this.hold.reset();
        this.visit.abort();
        if (!keepListing) {
            this.panelListing?.abort();
            this.onNow.cover();
        }
        this.panelListing = undefined;
        this.stopPreview();
        this.cancelTick?.();
        this.tick = undefined;
        this.paging = undefined;
        this.cancelPageRetry?.();
        this.cancelPageRetry = undefined;
        this.entry = undefined;
        this.searchSince = undefined;
        this.glide = undefined;
        this.panel = undefined;
    }

    clear(): void {
        this.cover();
        for (const state of this.favorites.values()) state.controller.abort();
        this.favorites.clear();
        this.launch = undefined;
        this.guide = this.start = undefined;
        this.onNow.clear();
        this.descriptions.clear();
        this.places = { guide: { index: 0 }, onNow: { index: 0 } };
        this.retryEntry = undefined;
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

    focusMoved(key: string | undefined): void {
        if (this.entry && this.entry.key !== key) {
            this.entry.moved = key && /^(channel|program|unread):/.test(key) ? "listing" : "control";
        }
    }

    private acceptRead(count: number, partial: boolean): boolean {
        const change = this.entry?.change;
        if (partial) {
            this.searchSince ??= this.clock.now();
            if (this.clock.now() - this.searchSince >= CHECK_PROGRAMS_LIMIT_MS) this.searchSince = undefined;
        } else this.searchSince = undefined;
        this.retryEntry = undefined;
        if (partial && !count && (change?.filter ?? this.filter).programKind) {
            if (!this.checking) throw new Error("Incomplete TV listing");
            if (this.view === "guide") this.failed = false;
            else this.onNow.failed = false;
            return false;
        }
        if (change) {
            this.filter = change.filter;
            this.query = change.query;
            this.places = { guide: { index: 0 }, onNow: { index: 0 } };
            if (this.view === "guide") this.onNow.clearListing();
            else this.guide = undefined;
            // Further checks for a partial text search refresh the now-applied scope.
            if (this.checking) this.entry = undefined;
            return true;
        }
        if (this.entry?.reset && this.entry.moved) {
            if (this.hasRows) return false;
            // With nothing on screen to keep, show the reset listing without taking focus.
            this.place = { index: 0 };
            if (this.view === "guide") this.start = undefined;
        }
        if (this.entry?.reset && !count && (!this.filtered || this.hasRows)) this.retryEntry = this.entry;
        return !this.retryReset || !this.hasRows;
    }

    private finishRead(): void {
        for (const [id, state] of this.favorites) this.applyFavorite(id, state.desired);
        if (this.panel) return;
        const entry = this.entry;
        if (this.readFailed) {
            this.searchSince = undefined;
            if (entry?.reset || entry?.change) this.retryEntry = entry;
        }
        if (this.checking && (entry?.change || (entry?.reset && this.filter.programKind))) {
            this.paint();
            this.schedule();
            return;
        }
        this.entry = undefined;
        if (entry?.change && !this.readFailed && entry.moved !== "control") {
            this.paint("enter");
        } else if (entry && !entry.moved && !this.readFailed && !this.retryReset && (this.hasRows || (this.filtered && !this.checking))) {
            if (entry.reset && this.hasRows) this.enterFirst();
            else this.paint("enter");
        } else if (entry && !entry.moved) {
            this.paint({ zone: entry.key === "retry" && !this.hasRows ? "actions" : "views", key: entry.key });
        } else this.paint();
        this.schedule();
    }

    private enterFirst(): void {
        const from = this.place;
        this.place = { index: 0 };
        if (this.view === "guide") this.start = undefined;
        this.paint({ zone: "views", key: this.view });
        this.glide?.(from);
    }

    retry(): void {
        if (this.view === "onNow" && this.onNow.moreFailed && !this.retryEntry) return this.onNow.more(true);
        const entry: Entry = { key: "retry", reset: this.retryReset };
        if (this.retryEntry?.change) entry.change = this.retryEntry.change;
        void this.refresh(entry);
    }

    refreshOnChange(): void {
        if (!this.visit.signal.aborted && this.canRefresh) void this.refresh(this.entry, this.searchSince, true);
    }

    private missingCollection(): void {
        const change = this.entry?.change;
        const asked = change?.filter ?? this.filter;
        if (asked.kind !== "collection") return;
        const all: Filter = { kind: "all", programKind: asked.programKind };
        if (change) change.filter = all;
        else {
            this.filter = all;
            this.guide = undefined;
            this.onNow.clearListing();
        }
        this.retryEntry = undefined;
        void this.refresh(this.entry, this.searchSince, true);
    }

    async refresh(entry?: Entry, searchSince?: number, event = false): Promise<void> {
        if (this.authority.aborted) return;
        // A panel owns its own preview, details or filter request until the viewer closes it.
        if (event && this.panel) {
            this.panelListing?.abort();
            this.panelListing = new AbortController();
        }
        const signal = event && this.panelListing ? this.panelListing.signal : this.begin();
        // Opening a panel cancels a Guide event read. In that case close() must catch up.
        this.dirty = event && !this.panel && this.view === "guide";
        this.entry = entry;
        this.searchSince = searchSince;
        const reset = entry?.reset;
        const listing = this.listing(entry?.change?.query, false, entry?.change?.filter);
        let readingCollection = false;
        try {
            const probe = !this.filter.programKind && !this.checking && checkTypeSearch(this.session, listing, signal);
            if (probe) {
                await probe;
                if (signal.aborted) return;
            }
            if (this.view === "onNow") return this.onNow.refresh(listing, entry?.change ? "replace" : "refresh");
            readingCollection = !!listing.collection_id;
            const start = reset ? windowStart(this.now) : this.start ?? (event ? this.guide?.start : undefined) ?? windowStart(this.now);
            const place: LivePlace = reset || entry?.change ? { index: 0 } : this.place;
            const choice = this.onNow.readZoneChoice(signal);
            const read = (around?: string, offset?: number) => loadGuide(this.session, this.clock, signal, listing, start, { limit: PAGE, around, offset });
            let page: Awaited<ReturnType<typeof read>> | undefined;
            for (const id of new Set([place.channel, place.previous])) {
                if (!id) continue;
                try {
                    const around = await read(id);
                    if (around.searchPartial || around.items.some(row => row.channel.id === id)) { page = around; break; }
                } catch (error) {
                    // around returns 404 for a station outside the new lineup or filter.
                    if (!(error instanceof ApiError && error.status === 404)) throw error;
                    if (signal.aborted) return;
                    if (place.fromPlayer && (this.filter.kind !== "all" || this.filter.programKind)) {
                        this.filter = { kind: "all" };
                        return this.refresh();
                    }
                }
                if (signal.aborted) return;
            }
            if (!page) {
                const offset = Math.max(0, place.index - PAGE / 2);
                page = await read(undefined, offset);
                if (signal.aborted) return;
                if (offset && !page.searchPartial && !page.items.length && page.total) page = await read(undefined, Math.max(0, page.total - PAGE));
            }
            const chosen = await choice;
            if (signal.aborted) return;
            if ((reset || entry?.change) && page.offset !== 0) throw new Error("Unexpected first channel");
            if (this.acceptRead(page.items.length, page.searchPartial)) {
                this.serverOffset = page.serverTime - page.received;
                this.guide = { ...page, zone: chosen ? guideZone(page) : () => undefined };
                this.descriptions.clear();
                this.failed = false;
            }
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ApiError && (error.status === 403 || error.problemId === "capability_disabled")) return this.refused();
            if (readingCollection && error instanceof ApiError && error.status === 404) return this.missingCollection();
            if (this.view === "onNow") this.onNow.failed = true;
            else if (!reset || !entry.moved || !this.hasRows) this.failed = true;
        }
        if (!this.panel) this.dirty = false;
        this.finishRead();
    }

    private schedule(): void {
        this.cancelTick?.();
        const page = this.guide;
        if (this.panel || this.visit.signal.aborted) return;
        if (this.checking) {
            this.cancelTick = this.clock.schedule(() => {
                if (this.paging) this.schedule();
                else void this.refresh(this.entry, this.searchSince);
            }, CHECK_PROGRAMS_MS);
            return;
        }
        if (!page || this.view !== "guide") return;
        this.cancelTick = this.clock.schedule(() => {
            const following = !this.place.program || !this.place.instant || (this.place.ahead && this.place.instant <= this.now);
            const roll = !this.start && following && windowStart(this.now) !== page.start;
            if (!this.retryEntry?.change && !this.paging && (this.filter.programKind || roll)) {
                if (roll) delete this.place.instant;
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
        if (!page || signal.aborted || this.paging?.page === page || this.cancelPageRetry || (this.failed && !this.retryEntry) || this.panel || (this.entry && !this.entry.change)) return;
        const before = page.offset > 0 && index < 12;
        const end = page.offset + page.items.length;
        const more = page.total === undefined ? page.more : end < page.total;
        if (!before && (!more || index < page.items.length - 12)) return;
        const request = this.paging = { page };
        const seek = page.total !== undefined && (index < -PAGE || index >= page.items.length + PAGE);
        const limit = before && !seek ? Math.min(PAGE, page.offset) : PAGE;
        const offset = seek ? Math.max(0, Math.min(page.total! - PAGE, page.offset + index - PAGE / 2))
            : before ? page.offset - limit : end;
        try {
            const next = await loadGuide(this.session, this.clock, signal, this.listing(), page.start, { limit, offset });
            if (signal.aborted || this.guide !== page) return;
            if (next.lineupRevision !== page.lineupRevision || next.searchRevision !== page.searchRevision || next.timezone !== page.timezone) {
                if (!this.entry && !this.retryEntry?.change) void this.refresh();
                return;
            }
            const current = this.place.index - page.offset;
            if (page.total !== undefined && (seek
                ? this.place.index < offset || this.place.index >= offset + limit
                : current < -PAGE || current >= page.items.length + PAGE)) {
                this.paging = undefined;
                void this.nearEdge(current);
                return;
            }
            if (seek) {
                if (next.offset !== offset || !next.items[this.place.index - offset]) throw new Error("Missing Guide position");
                this.guide = { ...next, zone: page.zone };
                this.descriptions.clear();
                this.paint();
                return;
            }
            const loaded = new Set(page.items.map(row => row.channel.id));
            if (next.offset !== offset || !next.items.length || next.items.some(row => loaded.has(row.channel.id)) || (before && next.items.length !== limit)) {
                throw new Error("Unexpected channel page");
            }
            // Retain one page either side. A late response must never evict a viewer who reversed direction.
            const excess = page.items.length + next.items.length - 3 * PAGE;
            if (excess > 0) {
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
            // Without a total, focus stops at the loaded edge. Reveal the newly joined page.
            if (page.total === undefined && current === (before ? 0 : page.items.length - 1)) delete this.place.top;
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
            if (page.total !== undefined) {
                this.cancelPageRetry = this.clock.schedule(() => {
                    this.cancelPageRetry = undefined;
                    if (this.guide === page) void this.nearEdge(this.place.index - page.offset);
                }, 2000);
                return;
            }
            this.failed = true;
        } finally {
            if (this.paging === request) this.paging = undefined;
        }
        if (!signal.aborted) this.paint();
    }

    // LiveTVStore.swift:209-225,310-348. Search can open Guide for just one visit.
    restoreView(): void {
        if (this.view !== this.preferredView) this.retryEntry = undefined;
        this.view = this.preferredView;
    }

    private remember(view: "guide" | "onNow"): void {
        this.preferredView = view;
        try { this.storage?.setItem(VIEW, view); } catch { /* Keep the choice for this session. */ }
    }

    choose(view: "guide" | "onNow", filter?: Filter, query = this.query, place?: LivePlace): void {
        const switching = view !== this.view;
        if (!filter) this.remember(view);
        this.view = view;
        if (!filter) {
            const current = view === "onNow" ? !this.onNow.loading : (this.guide?.offset === 0 && this.guide.start === windowStart(this.now));
            if (!switching && current && this.hasRows && !this.readFailed && !this.retryReset && !this.entry) {
                if (view === "guide") {
                    this.begin();
                    this.schedule();
                }
                this.enterFirst();
                return;
            }
            if (switching) this.retryEntry = undefined;
            void this.refresh({ key: view, reset: true });
            this.paint({ zone: "views", key: view });
            return;
        }
        const previous = this.filter;
        const changed = filter.kind !== previous.kind || filter.programKind !== previous.programKind || query !== this.query
            || (filter.kind === "group" && previous.kind === "group" && filter.name !== previous.name)
            || (filter.kind === "collection" && previous.kind === "collection" && filter.id !== previous.id);
        if (!changed && !place && !switching && this.loaded && !this.readFailed) {
            this.close("enter");
            return;
        }
        if (!place && !switching && (filter.programKind || previous.programKind)) {
            this.retryEntry = undefined;
            this.failed = this.onNow.failed = false;
            void this.refresh({ key: "scope", reset: false, change: { filter, query } });
            this.paint({ zone: "views", key: "scope" });
            return;
        }
        const scope = this.panel?.kind === "filters";
        this.places = { guide: { index: 0 }, onNow: { index: 0 } };
        if (place) this.place = place;
        this.retryEntry = undefined;
        this.filter = filter;
        this.query = query;
        this.guide = undefined;
        this.onNow.clearListing();
        this.failed = false;
        // A player card can choose Guide while Browse is covered. Resume owns that read.
        if (this.visit.signal.aborted && place?.instant !== undefined) {
            this.serverOffset = place.instant - this.clock.now();
            return;
        }
        void this.refresh(scope ? { key: "scope", reset: false } : undefined);
        this.paint(scope ? { zone: "views", key: "scope" } : "pending");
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
        if (this.launch?.channel === id) {
            this.place = this.launch;
            return;
        }
        const previous = this.launch?.channel ?? this.place.channel;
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

    get completeLineup(): boolean {
        if (this.query || this.filter.programKind || this.checking) return false;
        if (this.view === "onNow") return this.onNow.complete;
        const page = this.guide;
        return page?.offset === 0 && !page.more && (page.total === undefined || page.total === page.items.length);
    }

    scheduleForPlayer(): { schedule: OnNow; lineup: LiveTVChannel[]; lineupComplete?: boolean } {
        this.launch = this.place;
        if (this.view === "onNow") return {
            schedule: this.onNow.forPlayer(), lineup: this.onNow.rows.map(item => item.channel),
            lineupComplete: !this.filtered && this.completeLineup,
        };
        const page = this.guide;
        if (!page) return { schedule: this.onNow.forPlayer([]), lineup: [] };
        const now = this.now;
        const schedule = this.onNow.forPlayer(page.items.map(row => {
            const cell = row.cells.find(entry => entry.start <= now && now < entry.end);
            const { slot, next } = this.selection(row, cell);
            return { channel: row.channel, now: slot, next, upcoming: undefined, reason: undefined };
        }), now, page.zone(now));
        return { schedule, lineup: page.items.map(row => row.channel) };
    }

    stopPreview(): void {
        this.cancelPreview?.();
        this.preview?.abort();
    }

    previewHero(selection: Selection, show: (description?: string) => void): void {
        this.stopPreview();
        const { slot, channel } = selection;
        const page = this.guide;
        if (!page || this.visit.signal.aborted) return;
        if (this.panel) return show(slot && this.descriptions.get(slot.program.id));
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
        if (this.panelListing && !this.dirty) {
            // Keep the event read even if the viewer closes the panel before it answers.
            const listing = this.panelListing;
            this.stopReading(true);
            this.visit = listing;
            this.schedule();
        } else if (this.dirty || this.view === "onNow" || !this.guide) void this.refresh();
        else {
            this.begin();
            this.schedule();
        }
        this.paint(target);
    }

    open(panel: Panel): void {
        if (panel.kind === "menu" && panel.anchorKey === undefined && typeof document !== "undefined") {
            panel.anchorKey = document.activeElement?.getAttribute("data-focus") ?? undefined;
        }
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
            for (let attempt = 0; attempt < 2; attempt++) {
                const cursor = attempt ? undefined : panel.cursor;
                const [groups, collections] = await Promise.all([
                    this.scheduledOnly ? undefined : this.session.call({ ...liveTV.groups(cursor), profileScoped: true, signal }),
                    this.session.call({ ...liveTV.collections(), profileScoped: true, signal }),
                ]);
                if (signal.aborted) return;
                const revision = this.view === "guide" ? this.guide?.lineupRevision : this.onNow.revision;
                if ((groups && groups.lineupRevision !== collections.lineupRevision) || (revision && collections.lineupRevision !== revision)) {
                    if (this.panelListing && !attempt) continue;
                    this.dirty = true;
                    if (!this.panelListing) return this.close("enter");
                    break;
                }
                if (groups) {
                    if (cursor && cursor === groups.page?.nextCursor) throw new Error("Repeated group cursor");
                    const unique = new Map((cursor ? panel.groups : []).map(group => [group.name.toLowerCase(), group]));
                    for (const group of groups.items) unique.set(group.name.toLowerCase(), group);
                    panel.groups = [...unique.values()];
                    panel.cursor = groups.page?.nextCursor;
                }
                panel.collections = collections.items;
                break;
            }
        } catch {
            if (signal.aborted) return;
            panel.failed = true;
        }
        panel.loading = false;
        this.paint();
    }

    private dismissWarning(): void {
        this.cancelWarning?.();
        this.cancelWarning = this.warning = undefined;
    }

    private warn(warning: NonNullable<LiveBrowse["warning"]>): void {
        this.dismissWarning();
        this.warning = warning;
        this.cancelWarning = this.clock.schedule(() => {
            this.dismissWarning();
            this.paint();
        }, 5000);
    }

    private applyFavorite(id: string, favorite: boolean): void {
        const panel = this.panel;
        if ((panel?.kind === "details" || panel?.kind === "menu") && panel.selection.channel.id === id) {
            panel.selection.channel = { ...panel.selection.channel, favorite };
        }
        this.onNow.favorite(id, favorite);
        const row = this.guide?.items.find(item => item.channel.id === id);
        if (row) row.channel = { ...row.channel, favorite };
    }

    // LiveTVStore.swift:2210-2258. One writer per station, with the latest press shown over in-flight reads.
    private async favorite(id: string, marked: boolean): Promise<void> {
        const pending = this.favorites.get(id);
        const state = pending ?? { confirmed: !marked, desired: marked, controller: new AbortController(), write: Promise.resolve() };
        state.desired = marked;
        this.favorites.set(id, state);
        this.dismissWarning();
        this.applyFavorite(id, marked);
        this.paint();
        if (pending) return pending.write;
        const { signal } = state.controller;
        const save = async () => {
            while (!signal.aborted) {
                const value = state.desired;
                let failed = false;
                try {
                    await this.session.call({ ...liveTV.mark("favorites", id, value), profileScoped: true, signal });
                    if (signal.aborted) return;
                    state.confirmed = value;
                } catch {
                    if (signal.aborted) return;
                    failed = true;
                }
                if (value !== state.desired) continue;
                this.favorites.delete(id);
                if (this.visit.signal.aborted) return;
                this.applyFavorite(id, state.confirmed);
                if (failed) {
                    this.warn("tv.favorite.saveFailed");
                    if (!this.panel) this.paint();
                }
                if (this.panel) {
                    this.dirty = true;
                    this.panelListing?.abort();
                    this.paint();
                } else await this.refresh(this.entry, this.searchSince);
                return;
            }
        };
        state.write = save();
        return state.write;
    }

    async mark(kind: "favorites" | "hidden-collections", id: string, marked: boolean): Promise<void> {
        if (this.visit.signal.aborted) return;
        if (kind === "favorites") return this.favorite(id, marked);
        if (this.saving) return;
        const { signal } = this.saving = new AbortController();
        this.dismissWarning();
        try {
            await this.session.call({ ...liveTV.mark(kind, id, marked), profileScoped: true, signal });
            if (signal.aborted) return;
            this.dirty = true;
            const panel = this.panel;
            const collection = (panel?.kind === "collections" || panel?.kind === "filters") && panel.collections.find(entry => entry.id === id);
            if (collection) collection.hidden = marked;
            if (marked && this.filter.kind === "collection" && this.filter.id === id) {
                this.filter = { kind: "all", programKind: this.filter.programKind };
                this.retryEntry = undefined;
                this.guide = undefined;
                this.onNow.clearListing();
            }
        } catch {
            if (signal.aborted) return;
            this.warn("tv.collections.saveFailed");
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
        panel.pending = true;
        panel.failed = false;
        let answered = false;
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
                answered = true;
                panel.items = items;
                panel.failed = false;
                panel.partial = partial === true && this.clock.now() - since < 30000;
                if (panel.partial) this.cancelPreview = this.clock.schedule(() => void read(), 1500);
            } catch {
                if (signal.aborted) return;
                if (!answered) panel.items = [];
                panel.partial = false;
                panel.failed = !panel.items?.length;
            }
            panel.pending = false;
            this.paint();
        };
        this.cancelPreview = this.clock.schedule(() => void read(), q ? 260 : 0);
    }

    showMatch(channel: LiveTVChannel, time: number, everywhere: boolean, source: "search" | "player" = "search"): void {
        if (source === "player") this.remember("guide");
        const current = windowStart(this.now);
        this.start = time < current + WINDOW - STEP ? undefined : windowStart(time);
        this.choose("guide", everywhere ? { kind: "all" } : this.filter, "", {
            channel: channel.id, instant: time, index: 0, program: true, ahead: true, fromPlayer: source === "player",
        });
    }
}
