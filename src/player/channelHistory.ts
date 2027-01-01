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

    invalidate(): void {
        this.known = new Map();
    }

    async list(session: NativeSession, schedule: OnNow, signal: AbortSignal): Promise<LiveTVOnNowItem[]> {
        if (this.revision !== schedule.revision) this.invalidate();
        this.revision = schedule.revision;
        const known = this.known;
        const items = await Promise.all(this.ids.map(async id => {
            const cached = schedule.watchedItem(id) ?? known.get(id);
            if (cached?.now && !cached.channel.unplayable) {
                const program = cached.now.program;
                if (program.startAt <= schedule.now && schedule.now < program.endAt) return cached;
            }
            try {
                const page = await session.call({ ...liveTV.watched(id), signal, profileScoped: true });
                const item = page.items.find(item => item.channel.id === id && !item.channel.unplayable);
                if (!signal.aborted && item?.now && (!schedule.revision || schedule.revision === page.lineupRevision)) known.set(id, item);
                return item;
            } catch (error) {
                if (signal.aborted || lostTV(error) || error instanceof ApiError && error.status === 401) throw error;
                return undefined;
            }
        }));
        return items.filter((item): item is LiveTVOnNowItem => !!item);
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
