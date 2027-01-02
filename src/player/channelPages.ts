import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import type { LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowPage, ProgramKind } from "../contracts/v2/liveTV.ts";
import type { NativeSession } from "../session/session.ts";
import { CHECK_PROGRAMS_LIMIT_MS, CHECK_PROGRAMS_MS, checkTypeSearch, tvListing, type Filter } from "../ui/liveTVBrowse.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import type { ChannelHistory } from "./channelHistory.ts";

export type ChannelChoice = Filter | { kind: "recent"; programKind?: ProgramKind | undefined }
    | { kind: "search"; text: string; programKind?: ProgramKind | undefined };

type Edge = "before" | "after";
type Read = { edge: Edge; cursor: string } | { edge?: undefined; around?: string | undefined };
type State = { phase: "ready" } | { phase: "loading" | "failed"; read: Read };

/** LiveTVStore pages of the channel list: 40 with the channel near the middle, then 36 earlier or 40 later. */
const FIRST_PAGE = 40;
const AROUND = 20;
const EARLIER_PAGE = 36;

export function lostTV(error: unknown): boolean {
    return error instanceof ApiError && (error.status === 403 || error.problemId === "capability_disabled");
}

// One open browser owns its reads. The player retains just the choice between openings.
export class ChannelPages {
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly schedule: OnNow;
    private readonly history: ChannelHistory;
    private readonly paged: boolean;
    private readonly paint: () => void;
    private page: LiveTVOnNowPage | undefined;
    private pending: AbortController | undefined;
    private stopClock: (() => void) | undefined;
    private cancelCheck: (() => void) | undefined;
    private checkedKind = false;
    /** The rows Apple TV would have read of a lineup this player already holds whole. */
    private reached: { first: number; end: number } | undefined;
    state: State = { phase: "ready" };
    choice: ChannelChoice = { kind: "all" };
    anchor: string | undefined;
    stations: readonly LiveTVChannel[] = [];
    rows: ReadonlyMap<string, LiveTVOnNowItem> = new Map();

    constructor(session: NativeSession, clock: Clock, schedule: OnNow, history: ChannelHistory, paged: boolean, paint: () => void) {
        this.session = session;
        this.clock = clock;
        this.schedule = schedule;
        this.history = history;
        this.paged = paged;
        this.paint = paint;
    }

    get count(): number | undefined {
        if (this.choice.kind === "group" && !this.choice.programKind && this.choice.count !== undefined) return this.choice.count;
        if (this.page && (this.page.offset || this.page.page?.hasMore || this.page.searchPartial)) return undefined;
        if (this.reached && (this.reached.first > 0 || this.reached.end < this.stations.length)) return undefined;
        return this.state.phase === "ready" ? this.stations.length : undefined;
    }

    choose(choice: ChannelChoice, around?: string, complete?: readonly LiveTVChannel[], delay = 0): void {
        this.stop();
        this.choice = choice;
        this.anchor = around;
        this.page = this.reached = undefined;
        this.stations = [];
        this.rows = new Map();
        if (complete?.length && !choice.programKind && (choice.kind === "all" || choice.kind === "search" && !choice.text)) {
            this.state = { phase: "ready" };
            if (this.paged) {
                const first = Math.max(0, complete.findIndex(station => station.id === around) - AROUND);
                this.reached = { first, end: first + FIRST_PAGE };
            }
            this.watch(complete);
        } else if (delay) {
            this.state = { phase: "loading", read: { around } };
            this.paint();
            this.cancelCheck = this.clock.schedule(() => void this.load({ around }), delay);
        } else void this.load({ around });
    }

    refresh(): void {
        void this.load({ around: this.anchor });
    }

    retry(): void {
        if (this.state.phase === "failed") void this.load(this.state.read);
    }

    near(index: number, delta: number): void {
        if (this.reached) {
            const { first, end } = this.reached;
            if (delta < 0 && index - first < 12) this.reached.first -= EARLIER_PAGE;
            else if (delta > 0 && end - index <= 6) this.reached.end += FIRST_PAGE;
            else return;
            return this.paint();
        }
        if (!this.page || this.state.phase === "loading") return;
        const before = delta < 0;
        const edge = before ? "before" : "after";
        if (this.state.phase === "failed" && (!this.state.read.edge || this.state.read.edge === edge)) return;
        if ((before ? index : this.stations.length - index - 1) >= 6) return;
        const cursor = before ? this.page.previousCursor : this.page.page?.nextCursor;
        if (cursor) void this.load({ edge, cursor });
    }

    private watch(stations: readonly LiveTVChannel[], items?: readonly LiveTVOnNowItem[]): void {
        this.stopClock?.();
        const kind = this.choice.programKind;
        this.stopClock = this.schedule.watchDrawer(stations, rows => {
            this.rows = rows;
            this.stations = kind ? stations.filter(station => rows.get(station.id)?.now?.program.kind === kind) : stations;
            this.paint();
        }, items && { items, filteredByType: !!kind, refresh: () => this.refresh() });
    }

    private async load(read: Read, checkingSince?: number): Promise<void> {
        this.pending?.abort();
        this.cancelCheck?.();
        this.reached = undefined;
        if (!read.edge) {
            this.stopClock?.();
            this.stopClock = undefined;
            this.page = undefined;
        }
        const otherFailure = read.edge && this.state.phase === "failed" && this.state.read.edge !== read.edge
            ? this.state : undefined;
        this.pending = new AbortController();
        const signal = this.pending.signal;
        this.state = { phase: "loading", read };
        this.paint();
        const choice = this.choice;
        try {
            if (choice.kind === "recent") {
                const items = await this.history.list(this.session, this.schedule, signal);
                if (signal.aborted) return;
                this.state = { phase: "ready" };
                this.watch(items.map(item => item.channel), items);
                return;
            }
            const listing = choice.kind === "search"
                ? tvListing({ kind: "all", programKind: choice.programKind }, choice.text) : tvListing(choice, "");
            const probe = !this.checkedKind && checkTypeSearch(this.session, listing, signal);
            if (probe) {
                await probe;
                if (signal.aborted) return;
                this.checkedKind = true;
            }
            const page = await this.schedule.channelPage(listing, signal, read.edge ? read.cursor : undefined, read.edge ? undefined : read.around);
            if (signal.aborted) return;
            if (listing.program_kind) this.checkedKind = true;
            if (read.edge && this.page && (page.lineupRevision !== this.page.lineupRevision
                || page.searchRevision !== this.page.searchRevision || page.total !== this.page.total)) return this.refresh();
            if (page.searchPartial) {
                const since = checkingSince ?? this.clock.now();
                if (this.clock.now() - since >= CHECK_PROGRAMS_LIMIT_MS) throw new Error("Incomplete TV listing");
                this.cancelCheck = this.clock.schedule(() => void this.load({ around: this.anchor }, since), CHECK_PROGRAMS_MS);
                if (!page.items.length) return;
            }
            const joined = read.edge && this.page ? join(this.page, page, read.edge) : page;
            if (!joined) return this.refresh();
            this.page = joined;
            this.state = otherFailure ?? { phase: "ready" };
            this.watch(this.page.items.map(item => item.channel), this.page.items);
        } catch (error) {
            if (signal.aborted) return;
            if (lostTV(error)) return this.schedule.refused();
            if (error instanceof ApiError) {
                if (read.edge && error.problemId === "invalid_cursor") return this.refresh();
                if (error.status === 404 && error.problemId === "not_found") {
                    if (!read.edge && read.around) return void this.load({});
                    if (choice.kind === "collection") return this.choose({ kind: "all", programKind: choice.programKind });
                }
            }
            if (!read.edge) this.stations = [];
            this.state = { phase: "failed", read };
            this.paint();
        }
    }

    stop(): void {
        this.pending?.abort();
        this.cancelCheck?.();
        this.stopClock?.();
    }
}

function join(loaded: LiveTVOnNowPage, next: LiveTVOnNowPage, edge: Edge): LiveTVOnNowPage | undefined {
    const [first, last] = edge === "before" ? [next, loaded] : [loaded, next];
    const ids = new Set(loaded.items.map(item => item.channel.id));
    if (!next.items.length || first.offset + first.items.length !== last.offset || next.items.some(item => ids.has(item.channel.id))) return undefined;
    return { ...first, page: last.page, items: [...first.items, ...last.items] };
}
