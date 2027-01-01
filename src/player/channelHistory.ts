import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVOnNowItem } from "../contracts/v2/liveTV.ts";
import type { NativeSession } from "../session/session.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import { lostTV } from "./channelPages.ts";

// LiveTVRecentStore and LiveTVListTip at 9cf66a72. Only ids and holds go to storage.
export class ChannelHistory {
    private readonly storage: PublicStorage | undefined;
    private readonly key: string;
    private holds = 0;
    private recent: string[] = [];
    private known = new Map<string, LiveTVOnNowItem>();
    /** What the viewer or the panel settled. It outlives every answer asked for before it. No favorite means the channel is gone. */
    private settled = new Map<string, { favorite?: boolean; turn: number }>();
    private turn = 0;
    private revision: string | undefined;

    constructor(storage: PublicStorage | undefined, server: string, profile: string | undefined) {
        this.storage = profile ? storage : undefined;
        this.key = "auger.channelHistory." + JSON.stringify([server, profile]);
        try {
            const saved = JSON.parse(this.storage?.getItem(this.key) ?? "null");
            if (Array.isArray(saved?.ids)) {
                const ids: string[] = saved.ids.filter((id: unknown) => typeof id === "string" && id);
                this.recent = [...new Set(ids)].slice(0, 20);
            }
            if (Number.isInteger(saved?.holds) && saved.holds > 0) this.holds = saved.holds;
        } catch { /* Start this visit without saved channels. */ }
    }

    get ids(): readonly string[] { return this.recent; }
    get needsTip(): boolean { return this.holds < 3; }

    note(id: string): void {
        if (this.recent[0] === id) return;
        this.recent = [id, ...this.recent.filter(item => item !== id)].slice(0, 20);
        for (const key of this.known.keys()) if (!this.ids.includes(key)) this.known.delete(key);
        this.save();
    }

    remove(id: string): void {
        this.recent = this.recent.filter(item => item !== id);
        this.save();
    }

    /** The Profile cannot watch this channel now, so the next read asks again. */
    forget(id: string): void {
        this.settled.set(id, { turn: ++this.turn });
        this.known.delete(id);
    }

    mark(id: string, favorite: boolean): void {
        this.settled.set(id, { favorite, turn: ++this.turn });
        const item = this.known.get(id);
        if (item) this.known.set(id, { ...item, channel: { ...item.channel, favorite } });
    }

    invalidate(): void {
        this.known = new Map();
    }

    async list(session: NativeSession, schedule: OnNow, signal: AbortSignal): Promise<LiveTVOnNowItem[]> {
        return (await this.read(session, schedule, signal)).items;
    }

    /** LiveTVStore+PlayerRows.swift:8-61. Not whole when a read failed. A channel the Profile cannot watch now is left out. */
    async read(session: NativeSession, schedule: OnNow, signal: AbortSignal, besides?: string, limit = 20): Promise<{ items: LiveTVOnNowItem[]; whole: boolean }> {
        if (this.revision !== schedule.revision) this.invalidate();
        this.revision = schedule.revision;
        const known = this.known;
        let whole = true;
        const readItem = async (id: string) => {
            const cached = schedule.watchedItem(id) ?? known.get(id);
            if (cached?.now && !cached.channel.unplayable) {
                const program = cached.now.program;
                if (program.startAt <= schedule.now && schedule.now < program.endAt) return cached;
            }
            try {
                const turn = this.turn;
                const page = await session.call({ ...liveTV.watched(id), signal, profileScoped: true });
                let item = page.items.find(item => item.channel.id === id && !item.channel.unplayable);
                const settled = this.settled.get(id);
                if (item && settled && settled.turn > turn) {
                    if (settled.favorite === undefined) return undefined;
                    item = { ...item, channel: { ...item.channel, favorite: settled.favorite } };
                }
                if (!signal.aborted && item?.now && (!schedule.revision || schedule.revision === page.lineupRevision)) known.set(id, item);
                return item;
            } catch (error) {
                if (signal.aborted || lostTV(error) || error instanceof ApiError && error.status === 401) throw error;
                if (!(error instanceof ApiError && error.status === 404)) whole = false;
                return undefined;
            }
        };
        const ids = this.ids.filter(id => id !== besides);
        const items: LiveTVOnNowItem[] = [];
        while (ids.length && items.length < limit) {
            for (const item of await Promise.all(ids.splice(0, limit - items.length).map(readItem))) if (item) items.push(item);
        }
        return { items, whole };
    }

    held(): void {
        if (!this.needsTip) return;
        this.holds++;
        this.save();
    }

    hideTip(): void {
        this.holds = 3;
        this.save();
    }

    private save(): void {
        try { this.storage?.setItem(this.key, JSON.stringify({ ids: this.ids, holds: this.holds })); }
        catch { /* Keep the choices for this player visit. */ }
    }
}
