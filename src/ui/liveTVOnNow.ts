import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { liveTV, type TVListing } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVChannelPage, LiveTVOnNowItem, LiveTVOnNowPage, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { settingsOperations } from "../api/settingsOperations.ts";
import { TV_TIMEZONE_KEY } from "../contracts/v2/settings.ts";
import { displayZone, type ScheduleZone } from "./liveTVTime.ts";
import type { NativeSession } from "../session/session.ts";

// LiveTVOnNowLoader and LiveTVGuideLoader.restarting at silo-apple 39fedb94.
// A cursor expires with its revision. Publish a whole list or keep the last good one.
async function pages<T, P extends LiveTVChannelPage | LiveTVOnNowPage>(
    signal: AbortSignal, read: (cursor?: string) => Promise<P>, items: (page: P) => readonly T[], id: (item: T) => string,
    now: () => number,
) {
    for (let restart = 0; restart <= 3; restart++) {
        const seen = new Set<string>();
        const cursors = new Set<string>();
        const result: T[] = [];
        let first: P | undefined;
        let received = 0;
        let cursor: string | undefined;
        for (let i = 0; i < 50; i++) {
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
            if (!page.page?.hasMore) return { items: result, first, received };
            cursor = page.page.nextCursor;
            if (!cursor || cursors.has(cursor) || i === 49) throw new Error("Invalid TV cursor");
            cursors.add(cursor);
        }
    }
    throw new Error("Unstable TV lineup");
}

export async function readLineup(session: NativeSession, signal: AbortSignal): Promise<LiveTVChannel[]> {
    const result = await pages<LiveTVChannel, LiveTVChannelPage>(signal,
        cursor => session.call({ ...liveTV.channelList(undefined, cursor), profileScoped: true, signal }),
        page => page.items, channel => channel.id, Date.now);
    return result.items.filter(channel => channel.listed);
}

function at(item: LiveTVOnNowItem, instant: number): LiveTVOnNowItem {
    const following = item.upcoming ?? (item.next ? [item.next] : []);
    const now = [item.now, ...following].find(slot => slot && slot.program.startAt <= instant && instant < slot.program.endAt);
    return { ...item, now, next: following.find(slot => slot.program.startAt > instant) };
}

export class OnNow {
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly paint: () => void;
    private readonly refused: (channelId?: string) => void;
    private readonly listing: () => TVListing;
    private readonly accept: (count: number) => boolean;
    missingCollection: (() => void) | undefined;
    revision: string | undefined;
    searchPartial = false;
    private active: AbortController | undefined;
    private cancelRead: (() => void) | undefined;
    private cancelPaint: (() => void) | undefined;
    private tick: ((time: number, shown: ReadonlySet<string> | undefined) => void) | undefined;
    private observer: IntersectionObserver | undefined;
    private shown: ReadonlySet<string> | undefined;
    private items: readonly LiveTVOnNowItem[] = [];
    private sequence = 0;
    private clockRead = 0;
    private itemReads = new Map<string, number>();
    private watched: {
        id: string;
        read: (check?: AbortSignal) => Promise<void>;
        schedule: (item: LiveTVOnNowItem) => void;
    } | undefined;

    private drawerChanged: ((item: LiveTVOnNowItem) => void) | undefined;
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

    constructor(session: NativeSession, clock: Clock, paint: () => void, refused: (channelId?: string) => void, listing: () => TVListing = () => ({}), accept: (count: number) => boolean = () => true) {
        this.session = session;
        this.clock = clock;
        this.paint = paint;
        this.refused = refused;
        this.listing = listing;
        this.accept = accept;
    }

    get refreshWatched() { return this.watched?.read; }
    private get watchedId() { return this.watched?.id; }
    hasRead(channelId: string): boolean { return this.itemReads.has(channelId); }

    get hasRows(): boolean { return this.items.length > 0; }
    get now(): number { return this.clock.now() + this.offset; }
    item(channelId: string): LiveTVOnNowItem | undefined {
        const row = this.items.find(item => item.channel.id === channelId);
        return row && at(row, this.now);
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
            const order = latest = ++this.sequence;
            const stale = () => signal.aborted || check?.aborted || latest !== order || order < (this.itemReads.get(channelId) ?? 0);
            try {
                const page = await this.session.call({ ...liveTV.watched(channelId), signal: check ?? signal, profileScoped: true });
                if (stale()) return;
                const item = page.items[0];
                if (!item || item.channel.id !== channelId) throw new Error("Unexpected TV station");
                this.itemReads.set(channelId, order);
                if (order > this.clockRead) {
                    this.clockRead = order;
                    this.offset = page.serverTime - this.clock.now();
                    this.timezone = displayZone(page, this.zoneChosen ?? this.timezone !== undefined);
                }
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
                cancel = this.clock.schedule(() => { void read(); }, 20000);
            }
        };
        if (!authority.aborted) {
            this.watched = { id: channelId, read, schedule };
            authority.addEventListener("abort", stop, { once: true });
            const cached = this.item(channelId);
            if (cached) announce(cached);
            void read();
        }
        return stop;
    }

    private readPages(signal: AbortSignal, listing: TVListing) {
        return pages<LiveTVOnNowItem, LiveTVOnNowPage>(signal,
            cursor => this.session.call({ ...liveTV.onNow(cursor, listing), signal, profileScoped: true }),
            page => page.items, item => item.channel.id, () => this.clock.now());
    }

    // Browse stays covered. One clock advances every row, even while a refill is in flight.
    watchDrawer(stations: readonly LiveTVChannel[], paint: (rows: ReadonlyMap<string, LiveTVOnNowItem>, now: number) => void): () => void {
        const controller = new AbortController();
        const signal = controller.signal;
        const authority = this.session.authoritySignal;
        const listings = new Map(this.items.map(row => [row.channel.id, row]));
        // A filtered grid or a Guide window away from now may not cover the full lineup.
        const incomplete = stations.some(station => {
            const row = listings.get(station.id);
            return station.id !== this.watchedId && !row?.now && !row?.next && !row?.reason;
        });
        let nextRead = this.clock.now() + (incomplete ? 0 : 300000);
        let earliest = 0;
        let cancel: (() => void) | undefined;
        let reading = false;
        const refill = async () => {
            reading = true;
            try {
                const result = await this.readPages(signal, {});
                if (signal.aborted) return;
                this.offset = result.first.serverTime - result.received;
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
            if (!reading && stations.some(station => station.id !== this.watchedId)) {
                if (nextRead <= this.clock.now()) void refill();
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

    get rows(): readonly LiveTVOnNowItem[] {
        const time = this.now;
        return this.items.map(item => at(item, time));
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

    async refresh(): Promise<void> {
        this.cover();
        this.active = new AbortController();
        const signal = this.active.signal;
        this.loading = true;
        const order = ++this.sequence;
        try {
            const listing = this.listing();
            const [result, chosen] = await Promise.all([
                this.readPages(signal, listing),
                this.readZoneChoice(signal),
            ]);
            if (signal.aborted) return;
            this.readAt = result.received;
            if (!this.accept(result.items.length)) return;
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
            this.revision = result.first.lineupRevision;
            this.searchPartial = result.first.searchPartial === true;
            if (order > this.clockRead) {
                this.clockRead = order;
                this.timezone = displayZone(result.first, chosen);
                this.offset = result.first.serverTime - result.received;
            }
            if (this.watched && reads.get(this.watched.id) === order) {
                const current = this.item(this.watched.id)!;
                this.watched.schedule(current);
                this.drawerChanged?.(current);
            }
            this.failed = false;
            this.loaded = true;
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ApiError && (error.problemId === "capability_disabled" || error.status === 403)) {
                this.refused();
                return;
            }
            if (error instanceof ApiError && error.status === 404 && this.listing().collection_id && this.missingCollection) {
                return this.missingCollection();
            }
            this.failed = true;
            this.readAt = this.clock.now();
        } finally {
            if (!signal.aborted) {
                this.loading = false;
                this.paint();
                this.schedule();
            }
        }
    }

    observe(cards: readonly HTMLElement[], tick: (time: number, shown: ReadonlySet<string> | undefined) => void): void {
        this.tick = tick;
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
        if (!this.active || this.loading || this.shown?.size === 0) return;
        // LiveTVOnNowRefresh: short clips can change locally between two server reads.
        const time = this.now;
        let due = Infinity;
        let redraw = Infinity;
        let countdown = Infinity;
        for (const item of this.items) {
            if (this.shown && !this.shown.has(item.channel.id)) continue;
            const boundary = item.now?.program.endAt ?? item.next?.program.startAt;
            if (boundary !== undefined) due = Math.min(due, boundary - this.offset);
            const current = at(item, time);
            const end = current.now?.program.endAt;
            const change = end ?? current.next?.program.startAt;
            if (change !== undefined) redraw = Math.min(redraw, change - time);
            if (end !== undefined && current.now?.program.listing !== "none") countdown = Math.min(countdown, ((end - time - 1) % 60000) + 1);
        }
        const next = this.failed ? this.readAt + 20000 : Number.isFinite(due) ? Math.max(this.readAt + 20000, due) : this.readAt + 300000;
        const delay = Math.max(0, next - this.clock.now());
        this.cancelRead = this.clock.schedule(() => { void this.refresh(); }, delay);
        const repaint = Math.min(redraw, countdown);
        if (repaint < delay) this.cancelPaint = this.clock.schedule(() => {
            // A minute badge is a local update. Leave the grid, held Select and artwork mounted.
            if (this.tick && this.now < time + redraw) this.tick(this.now, this.shown);
            else this.paint();
            this.schedule();
        }, repaint);
    }

    clear(): void {
        this.zoneChosen = undefined;
        this.clearListing();
    }

    clearListing(): void {
        this.cover();
        this.items = [];
        this.itemReads.clear();
        this.revision = undefined;
        this.searchPartial = false;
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
        this.cancelRead?.();
        this.cancelPaint?.();
    }
}
