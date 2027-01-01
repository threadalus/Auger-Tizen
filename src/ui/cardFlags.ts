import type { PersonalAction } from "../api/detailOperations.ts";
import { CATALOG_BATCH_LIMIT, operations } from "../api/operations.ts";
import type { Episode, ItemFlags } from "../contracts/v2/catalog.ts";
import type { NativeSession } from "../session/session.ts";

const fields = { watched: "played", favorites: "favorite", watchlist: "watchlist" } as const;
type Field = typeof fields[PersonalAction];
const keys = Object.values(fields);
type Flag = { value: boolean | undefined; order: number; pending?: boolean };

/** One Browse Authority. A partial answer can fill a gap without rolling back another field. */
export class CardFlags {
    private readonly items = new Map<string, Partial<Record<Field, Flag>>>();
    private order = 0;
    private cleared = 0;

    stamp(): number { return ++this.order; }

    clear(): void {
        this.cleared = this.stamp();
        this.items.clear();
    }

    read(item: ItemFlags, started: number): void {
        if (started <= this.cleared) return;
        const flags = this.items.get(item.id) ?? {};
        for (const field of keys) {
            const value = item[field], previous = flags[field];
            if (value === undefined || previous?.pending || (previous && previous.order > started)) continue;
            flags[field] = { value, order: started };
        }
        this.items.set(item.id, flags);
    }

    known<T extends ItemFlags>(card: T): T {
        const flags = this.items.get(card.id);
        if (!flags) return card;
        const result: Partial<Record<Field, boolean>> = {};
        for (const field of keys) {
            const flag = flags[field];
            if (flag?.value !== undefined) result[field] = flag.value;
        }
        return { ...card, ...result };
    }

    /** Keep the last confirmed value while writing. Even a read sent during the write predates its answer. */
    changing(id: string, action: PersonalAction): (accepted?: boolean) => void {
        const field = fields[action];
        const flags = this.items.get(id) ?? {};
        const change = { value: flags[field]?.value, order: this.stamp(), pending: true };
        flags[field] = change;
        this.items.set(id, flags);
        return accepted => {
            if (flags[field] !== change) return;
            flags[field] = { value: accepted ?? change.value, order: this.stamp() };
        };
    }
}

/** The selected season owns only the reads. Answers outlive the 16 playback owners and season changes. */
export function episodeBatches(session: NativeSession, flags: CardFlags, supported: () => Promise<boolean>, changed: () => void) {
    let page: readonly Episode[] | undefined;
    let controller: AbortController | undefined;

    async function load(episodes: readonly Episode[], signal: AbortSignal): Promise<void> {
        const authority = session.authoritySignal;
        if (!await supported() || signal.aborted || authority.aborted) return;
        const ids = [...new Set(episodes.map(episode => episode.id.trim()).filter(Boolean))];
        for (let start = 0; start < ids.length && !signal.aborted; start += CATALOG_BATCH_LIMIT) {
            const order = flags.stamp();
            const spec = operations.getCatalogItemsBatch(ids.slice(start, start + CATALOG_BATCH_LIMIT));
            const items = await session.call({ ...spec, profileScoped: true, signal }).catch(() => []);
            if (signal.aborted || authority.aborted) return;
            for (const item of items) flags.read(item, order);
            if (items.length) changed();
        }
    }

    return (episodes: readonly Episode[] | undefined): void => {
        if (episodes === page) return;
        page = episodes;
        controller?.abort();
        if (!episodes?.length) return;
        controller = new AbortController();
        void load(episodes, controller.signal);
    };
}
