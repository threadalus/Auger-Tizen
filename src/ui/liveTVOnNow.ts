import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type TVListing } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVChannelPage, LiveTVOnNowItem, LiveTVOnNowPage, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { settingsOperations } from "../api/settingsOperations.ts";
import { TV_TIMEZONE_KEY } from "../contracts/v2/settings.ts";
import { displayZone, type ScheduleZone } from "./liveTVTime.ts";
import type { NativeSession } from "../session/session.ts";

interface Continuation<P> {
    first: P;
    received: number;
    cursor: string;
    cursors: ReadonlySet<string>;
}

// LiveTVStore.swift:1362-1447. Refresh the reached rows together. A stale append
// rebuilds that range from the beginning, never joining different revisions.
async function pages<T, P extends LiveTVChannelPage | LiveTVOnNowPage>(
    signal: AbortSignal, read: (cursor?: string) => Promise<P>, items: (page: P) => readonly T[], id: (item: T) => string,
    now: () => number, target = Infinity, resume?: Continuation<P> & { items: readonly T[] },
) {
    for (let restart = 0; restart <= 3; restart++) {
        const held = restart === 0 ? resume : undefined;
        const result = held ? [...held.items] : [];
        const seen = new Set(result.map(id));
        const cursors = new Set(held?.cursors);
        let first = held?.first;
        let received = held?.received ?? 0;
        let cursor = held?.cursor;
        for (let i = cursors.size; i < 50; i++) {
            if (signal.aborted) throw new Error("Cancelled");
            let page: P;
            try { page = await read(cursor); }
            catch (error) {
                if (cursor && error instanceof ApiError && error.problemId === "invalid_cursor") break;
                throw error;
            }
            if (signal.aborted) throw new Error("Cancelled");
            if (!first) { first = page; received = now(); }
            if (first.lineupRevision !== page.lineupRevision ||
                ("searchRevision" in first && "searchRevision" in page && first.searchRevision !== page.searchRevision)) break;
            for (const item of items(page)) {
                const key = id(item);
                if (seen.has(key)) continue;
                seen.add(key);
                result.push(item);
            }
            if (!page.page?.hasMore) return { items: result, first, received, next: undefined };
            cursor = page.page.nextCursor;
            if (!cursor || cursors.has(cursor) || i === 49) throw new Error("Invalid TV cursor");
            cursors.add(cursor);
            if (result.length >= target) return { items: result, first, received, next: { first, received, cursor, cursors } };
        }
    }
    throw new Error("Unstable TV lineup");
}

export async function readLineup(session: NativeSession, signal: AbortSignal, first?: LiveTVChannelPage): Promise<LiveTVChannel[]> {
    const result = await pages<LiveTVChannel, LiveTVChannelPage>(signal,
        cursor => {
            const seed = first;
            first = undefined;
            return seed ? Promise.resolve(seed) : session.call({ ...liveTV.channelList(undefined, cursor), profileScoped: true, signal });
        },
        page => page.items, channel => channel.id, Date.now);
    return result.items.filter(channel => channel.listed);
}

export function at(item: LiveTVOnNowItem, instant: number): LiveTVOnNowItem {
    const following = item.upcoming ?? (item.next ? [item.next] : []);
    const now = [item.now, ...following].find(slot => slot && slot.program.startAt <= instant && instant < slot.program.endAt);
    return { ...item, now, next: following.find(slot => slot.program.startAt > instant) };
}

interface OnNowBrowse {
    listing(): TVListing;
    accept(count: number, partial: boolean): boolean;
    redraw(): void;
    canRefresh(): boolean;
    scheduledOnly(): boolean;
    missingCollection(): void;
}

export class OnNow {
    private readonly browse: OnNowBrowse | undefined;
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly paint: () => void;
    readonly refused: (channelId?: string) => void;
    revision: string | undefined;
    private active: AbortController | undefined;
    private cancelRead: (() => void) | undefined;
    private cancelPaint: (() => void) | undefined;
    private tick: ((time: number, shown: ReadonlySet<string> | undefined) => void) | undefined;
    private observer: IntersectionObserver | undefined;
    private appendCards: ((rows: readonly LiveTVOnNowItem[]) => HTMLElement[]) | undefined;
    private shown: ReadonlySet<string> | undefined;
    private items: readonly LiveTVOnNowItem[] = [];
    private next: Continuation<LiveTVOnNowPage> | undefined;
    moreFailed = false;
    private sequence = 0;
    private clockRead = 0;
    private itemReads = new Map<string, number>();
    private watched: {
        id: string;
        state: "loading" | "failed" | { revision: string };
        read: (check?: AbortSignal) => Promise<void>;
        schedule: (item: LiveTVOnNowItem) => void;
    } | undefined;

    private drawerChanged: ((item?: LiveTVOnNowItem) => void) | undefined;
    private offset = 0;
    private readAt = 0;
    loading = false;
    loaded = false;
    failed = false;
    timezone: ScheduleZone;
    private zoneChosen: boolean | undefined;

    async readZoneChoice(signal: AbortSignal): Promise<boolean | undefined> {
        if (this.zoneChosen !== undefined) return this.zoneChosen;
        try {
            const settings = await this.session.call({ ...settingsOperations.effectiveSettings([TV_TIMEZONE_KEY]), profileScoped: true, signal });
            const source = settings.get(TV_TIMEZONE_KEY)?.source;
            if (signal.aborted) return undefined;
            this.zoneChosen = !!source && source !== "default";
            return this.zoneChosen;
        } catch {
            // The listing is usable in local time. Try settings again on the next refresh.
            return undefined;
        }
    }

    constructor(session: NativeSession, clock: Clock, paint: () => void, refused: (channelId?: string) => void, browse?: OnNowBrowse) {
        this.browse = browse;
        this.session = session;
        this.clock = clock;
        this.paint = paint;
        this.refused = refused;
    }

    get refreshWatched() { return this.watched?.read; }
    get watchFailed(): boolean { return this.watched?.state === "failed"; }
    watchedItem(id: string): LiveTVOnNowItem | undefined {
        const watched = this.watched;
        return watched?.id === id && typeof watched.state === "object" && watched.state.revision === this.revision
            ? this.item(id) : undefined;
    }
    private get watchedId() { return this.watched?.id; }
    hasRead(channelId: string): boolean { return this.itemReads.has(channelId); }

    get hasRows(): boolean {
        const kind = this.browse?.listing().program_kind;
        const time = this.now;
        return kind ? this.items.some(item => at(item, time).now?.program.kind === kind) : this.items.length > 0;
    }
    get now(): number { return this.clock.now() + this.offset; }
    item(channelId: string): LiveTVOnNowItem | undefined {
        const row = this.items.find(item => item.channel.id === channelId);
        return row && at(row, this.now);
    }

    private syncClock(order: number, page: LiveTVOnNowPage, received: number, chosen = this.zoneChosen ?? this.timezone !== undefined): void {
        if (order <= this.clockRead) return;
        this.clockRead = order;
        this.revision = page.lineupRevision;
        this.offset = page.serverTime - received;
        this.timezone = displayZone(page, chosen);
    }

    // LiveTVStore.watchChannel keeps now/next current while the grid is covered.
    // Consume short clips locally until the last known programme becomes current.
    watch(channelId: string, changed?: (next: LiveTVProgram | undefined) => void): () => void {
        const controller = new AbortController();
        const signal = controller.signal;
        const authority = this.session.authoritySignal;
        let cancel: (() => void) | undefined;
        const stop = () => {
            authority.removeEventListener("abort", stop);
            controller.abort();
            cancel?.();
            if (this.watched?.read === read) this.watched = undefined;
        };
        const announce = (item: LiveTVOnNowItem) => {
            changed?.(item.channel.mode === "scheduled" ? item.next?.program : undefined);
        };
        const schedule = (item: LiveTVOnNowItem) => {
            cancel?.();
            announce(item);
            const boundary = item.now?.program.endAt ?? item.next?.program.startAt;
            cancel = this.clock.schedule(() => {
                const current = this.item(channelId);
                if (current?.next) schedule(current);
                else void read();
            }, boundary === undefined ? 300000 : Math.max(3000, boundary - this.now));
        };
        let latest = 0;
        const read = async (check?: AbortSignal) => {
            cancel?.();
            if (this.watched) this.watched.state = "loading";
            const order = latest = ++this.sequence;
            const stale = () => signal.aborted || check?.aborted || latest !== order || order < (this.itemReads.get(channelId) ?? 0);
            try {
                const page = await this.session.call({ ...liveTV.watched(channelId), signal: check ?? signal, profileScoped: true });
                if (stale()) return;
                const item = page.items[0];
                if (!item || item.channel.id !== channelId) throw new Error("Unexpected TV station");
                if (this.watched) this.watched.state = { revision: page.lineupRevision };
                this.itemReads.set(channelId, order);
                this.syncClock(order, page, this.clock.now());
                this.items = this.items.some(row => row.channel.id === channelId)
                    ? this.items.map(row => row.channel.id === channelId ? item : row) : [...this.items, item];
                schedule(item);
                this.drawerChanged?.(item);
            } catch (error) {
                if (stale()) return;
                if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.problemId === "capability_disabled")) {
                    this.itemReads.set(channelId, order);
                    const row = this.item(channelId);
                    if (row) {
                        const cleared = { ...row, now: undefined, next: undefined, upcoming: undefined };
                        this.items = this.items.map(item => item.channel.id === channelId ? cleared : item);
                        this.drawerChanged?.(cleared);
                    }
                    changed?.(undefined);
                    if (check) throw error;
                    this.refused(error.problemId === "capability_disabled" ? undefined : channelId);
                    return;
                }
                if (this.watched) this.watched.state = "failed";
                this.drawerChanged?.();
                cancel = this.clock.schedule(() => { void read(); }, 20000);
            }
        };
        if (!authority.aborted) {
            this.watched = { id: channelId, state: "loading", read, schedule };
            authority.addEventListener("abort", stop, { once: true });
            const cached = this.item(channelId);
            if (cached) announce(cached);
            void read();
        }
        return stop;
    }

    private readPages(signal: AbortSignal, listing: TVListing, target = Infinity, next?: Continuation<LiveTVOnNowPage>) {
        return pages<LiveTVOnNowItem, LiveTVOnNowPage>(signal,
            cursor => this.session.call({ ...liveTV.onNow(cursor, listing), signal, profileScoped: true }),
            page => page.items, item => item.channel.id, () => this.clock.now(), target, next && { ...next, items: this.items });
    }

    async channelPage(listing: TVListing, signal: AbortSignal, cursor?: string, around?: string): Promise<LiveTVOnNowPage> {
        const order = ++this.sequence;
        const page = await this.session.call({ ...liveTV.onNow(cursor, listing, 40, around), signal, profileScoped: true });
        // Every page of one read carries its first page's time, so only the first one sets the clock.
        if (!signal.aborted && !cursor) this.syncClock(order, page, this.clock.now());
        return page;
    }

    // Browse stays covered. One clock advances every row, even while a refill is in flight.
    watchDrawer(stations: readonly LiveTVChannel[], paint: (rows: ReadonlyMap<string, LiveTVOnNowItem>, now: number) => void,
        window?: { items: readonly LiveTVOnNowItem[]; filteredByType: boolean; refresh(): void }): () => void {
        const controller = new AbortController();
        const signal = controller.signal;
        const authority = this.session.authoritySignal;
        const listings = new Map((window?.items ?? this.items).map(row => [row.channel.id, row]));
        const watched = this.watchedId && this.items.find(item => item.channel.id === this.watchedId);
        if (watched && this.hasRead(watched.channel.id)) listings.set(watched.channel.id, watched);
        // A filtered grid or a Guide window away from now may not cover the full lineup.
        const incomplete = !window && stations.some(station => {
            const row = listings.get(station.id);
            return station.id !== this.watchedId && !row?.now && !row?.next && !row?.reason;
        });
        let nextRead = this.clock.now() + (incomplete ? 0 : window?.filteredByType ? 30000 : 300000);
        let earliest = window ? this.clock.now() + 20000 : 0;
        let cancel: (() => void) | undefined;
        let reading = false;
        const refill = async () => {
            reading = true;
            const order = ++this.sequence;
            try {
                const result = await this.readPages(signal, {}, stations.length);
                if (signal.aborted) return;
                this.syncClock(order, result.first, result.received);
                const fresh = new Map(result.items.filter(row => row.channel.listed).map(row => [row.channel.id, row]));
                for (const station of stations) {
                    if (station.id === this.watchedId) continue;
                    const row = fresh.get(station.id);
                    if (row) listings.set(station.id, row);
                    else listings.delete(station.id);
                }
                nextRead = this.clock.now() + 300000;
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof ApiError && (error.problemId === "capability_disabled" || error.status === 403)) {
                    this.refused();
                    return;
                }
                nextRead = this.clock.now() + 20000;
            }
            reading = false;
            earliest = this.clock.now() + 20000;
            update();
        };
        const update = (watched?: LiveTVOnNowItem) => {
            if (signal.aborted) return;
            cancel?.();
            if (watched) listings.set(watched.channel.id, watched);
            const time = this.now;
            const rows = new Map<string, LiveTVOnNowItem>();
            let delay = Infinity;
            for (const station of stations) {
                const item = listings.get(station.id);
                if (!item) continue;
                const row = at(item, time);
                rows.set(item.channel.id, row);
                const end = row.now?.program.endAt;
                const boundary = end ?? row.next?.program.startAt;
                if (boundary !== undefined) delay = Math.min(delay, boundary - time);
                else if (station.id !== this.watchedId && (item.now || item.next)) nextRead = earliest;
                if (end !== undefined && row.now?.program.listing !== "none") delay = Math.min(delay, ((end - time - 1) % 60000) + 1);
            }
            paint(rows, time);
            if (!reading && (window || stations.some(station => station.id !== this.watchedId))) {
                if (nextRead <= this.clock.now() && window) {
                    reading = true;
                    window.refresh();
                    return;
                } else if (nextRead <= this.clock.now()) void refill();
                else delay = Math.min(delay, nextRead - this.clock.now());
            }
            if (Number.isFinite(delay)) cancel = this.clock.schedule(update, delay);
        };
        const stop = () => {
            cancel?.();
            controller.abort();
            this.drawerChanged = undefined;
            authority.removeEventListener("abort", stop);
        };
        if (authority.aborted) return stop;
        authority.addEventListener("abort", stop, { once: true });
        this.drawerChanged = update;
        update();
        return stop;
    }

    get complete(): boolean { return this.loaded && !this.next; }

    get rows(): readonly LiveTVOnNowItem[] {
        const time = this.now;
        const kind = this.browse?.listing().program_kind;
        const rows = this.items.map(item => at(item, time));
        return kind ? rows.filter(item => item.now?.program.kind === kind) : rows;
    }

    // The player can switch to stations outside the current filter. Keep its updates out of the cached cards.
    forPlayer(items = this.items, now = this.now, zone = this.timezone): OnNow {
        const schedule = new OnNow(this.session, this.clock, () => {}, this.refused);
        schedule.items = items;
        schedule.offset = now - this.clock.now();
        schedule.timezone = zone;
        schedule.zoneChosen = this.zoneChosen;
        return schedule;
    }

    favorite(id: string, favorite: boolean): void {
        this.items = this.items.map(item => item.channel.id === id ? { ...item, channel: { ...item.channel, favorite } } : item);
    }

    more(retry = false): void {
        if (!this.next || !this.active || this.loading || (this.failed && !retry) || !this.browse?.canRefresh()) return;
        void this.refresh(this.browse.listing(), "append");
    }

    async refresh(listing: TVListing = this.browse?.listing() ?? {}, mode: "refresh" | "replace" | "append" = "refresh"): Promise<void> {
        const next = mode === "append" ? this.next : undefined;
        const reached = mode === "replace" ? 0 : this.items.length;
        const complete = !this.browse || (reached > 0 && this.browse.scheduledOnly());
        const target = complete ? Infinity : Math.max(1, reached + (next ? 1 : 0));
        if (!next) this.cover();
        this.active ??= new AbortController();
        const signal = this.active.signal;
        this.cancelRead?.();
        this.loading = true;
        let appended = false;
        const order = ++this.sequence;
        if (this.browse?.listing().program_kind) this.schedule();
        try {
            const [result, chosen] = await Promise.all([
                this.readPages(signal, listing, target, next),
                this.readZoneChoice(signal),
            ]);
            if (signal.aborted) return;
            this.readAt = result.received;
            if (this.browse && !this.browse.accept(result.items.length, result.first.searchPartial === true)) return;
            this.next = result.next;
            this.moreFailed = false;
            // A station read may have finished while this lineup was still paging.
            const reads = new Map<string, number>();
            this.items = result.items.map(row => {
                const id = row.channel.id;
                const previous = this.itemReads.get(id) ?? 0;
                reads.set(id, Math.max(order, previous));
                if (previous > order) return this.items.find(item => item.channel.id === id)
                    ?? { ...row, now: undefined, next: undefined, upcoming: undefined };
                return row;
            });
            this.itemReads = reads;
            this.syncClock(order, result.first, result.received, chosen);
            if (this.watched && reads.get(this.watched.id) === order) {
                const current = this.item(this.watched.id)!;
                this.watched.schedule(current);
                this.drawerChanged?.(current);
            }
            // Append to the mounted grid without replacing its focused card. A revision
            // restart, retry or programme-type change needs a fresh layout instead.
            if (next?.first === result.first && !this.failed && !listing.program_kind && this.appendCards) {
                const now = this.now;
                const cards = this.appendCards(this.items.slice(reached).map(row => at(row, now)));
                for (const card of cards) this.observer?.observe(card);
                appended = true;
            }
            this.failed = false;
            this.loaded = true;
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ApiError && (error.problemId === "capability_disabled" || error.status === 403)) {
                this.refused();
                return;
            }
            if (error instanceof ApiError && error.status === 404 && listing.collection_id && this.browse) {
                return this.browse.missingCollection();
            }
            this.failed = true;
            this.moreFailed = !!next;
            this.readAt = this.clock.now();
        } finally {
            if (!signal.aborted) {
                this.loading = false;
                if (!appended) this.paint();
                this.schedule();
                // Complete a short first row, and keep scheduled-only servers' complete lineup.
                if (!signal.aborted && (this.items.length < 4 || this.browse?.scheduledOnly())) this.more();
            }
        }
    }

    observe(cards: readonly HTMLElement[], tick: (time: number, shown: ReadonlySet<string> | undefined) => void,
        append: (rows: readonly LiveTVOnNowItem[]) => HTMLElement[]): void {
        this.tick = tick;
        this.appendCards = append;
        this.observer?.disconnect();
        if (!this.active || typeof IntersectionObserver === "undefined" || !cards.length) return;
        const ids = new Set<string>();
        this.observer = new IntersectionObserver((entries, observer) => {
            if (this.observer !== observer) return;
            for (const entry of entries) {
                const id = (entry.target as HTMLElement).dataset.channel!;
                if (entry.isIntersecting) ids.add(id);
                else ids.delete(id);
            }
            this.visible(ids);
        });
        for (const card of cards) this.observer.observe(card);
    }

    visible(ids: ReadonlySet<string>): void {
        this.shown = ids;
        this.tick?.(this.now, ids);
        this.schedule();
    }

    private schedule(): void {
        this.cancelRead?.();
        this.cancelPaint?.();
        const kind = this.browse?.listing().program_kind;
        if (!this.active || (!kind && (this.loading || this.shown?.size === 0))) return;
        // LiveTVOnNowRefresh: short clips can change locally between two server reads.
        const time = this.now;
        let due = kind ? this.readAt + 30000 : Infinity;
        let redraw = Infinity;
        let countdown = Infinity;
        for (const item of this.items) {
            if (!kind && this.shown && !this.shown.has(item.channel.id)) continue;
            const boundary = item.now?.program.endAt ?? item.next?.program.startAt;
            if (boundary !== undefined) due = Math.min(due, boundary - this.offset);
            const current = at(item, time);
            const end = current.now?.program.endAt;
            const change = end ?? current.next?.program.startAt;
            if (change !== undefined) redraw = Math.min(redraw, change - time);
            if (end !== undefined && current.now?.program.listing !== "none") countdown = Math.min(countdown, ((end - time - 1) % 60000) + 1);
        }
        const next = this.failed ? this.readAt + 20000 : Number.isFinite(due) ? Math.max(this.readAt + 20000, due) : this.readAt + 300000;
        const delay = this.loading || this.browse?.canRefresh() === false ? Infinity : Math.max(0, next - this.clock.now());
        // At a shared deadline remove expired matches before a slow read can delay the redraw.
        const repaint = Math.min(redraw, countdown);
        if (repaint < delay || (kind && redraw === delay && Number.isFinite(redraw))) this.cancelPaint = this.clock.schedule(() => {
            // A minute badge is a local update. Leave the grid, held Select and artwork mounted.
            if (this.tick && this.now < time + redraw) this.tick(this.now, this.shown);
            else if (this.browse) this.browse.redraw();
            else this.paint();
            this.schedule();
        }, repaint);
        if (Number.isFinite(delay)) this.cancelRead = this.clock.schedule(() => { void this.refresh(); }, delay);
    }

    clear(): void {
        this.zoneChosen = undefined;
        this.clearListing();
    }

    clearListing(): void {
        this.cover();
        this.items = [];
        this.itemReads.clear();
        this.next = undefined;
        this.moreFailed = false;
        this.revision = undefined;
        this.timezone = undefined;
        this.loaded = this.failed = false;
    }

    cover(): void {
        this.active?.abort();
        this.loading = false;
        this.active = undefined;
        this.observer?.disconnect();
        this.observer = undefined;
        this.shown = undefined;
        this.tick = undefined;
        this.appendCards = undefined;
        this.cancelRead?.();
        this.cancelPaint?.();
    }
}
