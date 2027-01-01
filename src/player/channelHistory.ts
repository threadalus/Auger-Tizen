import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVOnNowItem } from "../contracts/v2/liveTV.ts";
import type { NativeSession } from "../session/session.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";

// LiveTVRecentStore and LiveTVListTip at 9cf66a72. Never keep programme or station metadata.
export class ChannelHistory {
    private readonly storage: PublicStorage | undefined;
    private readonly key: string;
    private holds = 0;
    private recent: string[] = [];

    constructor(storage: PublicStorage | undefined, server: string, profile: string | undefined) {
        this.storage = profile ? storage : undefined;
        this.key = "auger.channelHistory." + JSON.stringify([server, profile]);
        try {
            const saved = JSON.parse(this.storage?.getItem(this.key) ?? "null");
            if (Array.isArray(saved?.ids)) this.recent = saved.ids.filter((id: unknown) => typeof id === "string" && id).slice(0, 20);
            if (Number.isInteger(saved?.holds) && saved.holds > 0) this.holds = saved.holds;
        } catch { /* Start this visit without saved channels. */ }
    }

    get ids(): readonly string[] { return this.recent; }
    get needsTip(): boolean { return this.holds < 3; }

    note(id: string): void {
        if (this.recent[0] === id) return;
        this.recent = [id, ...this.recent.filter(item => item !== id)].slice(0, 20);
        this.save();
    }

    async list(session: NativeSession, schedule: OnNow, signal: AbortSignal): Promise<LiveTVOnNowItem[]> {
        const items = await Promise.all(this.ids.map(async id => {
            const cached = schedule.item(id);
            if (cached?.now && !cached.channel.unplayable) return cached;
            try {
                const page = await session.call({ ...liveTV.watched(id), signal, profileScoped: true });
                return page.items.find(item => item.channel.id === id && !item.channel.unplayable);
            } catch (error) {
                if (error instanceof ApiError && error.status === 404) return undefined;
                throw error;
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
