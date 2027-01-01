import type { PersonalAction } from "../api/detailOperations.ts";
import { CATALOG_BATCH_LIMIT, operations } from "../api/operations.ts";
import type { Episode, ItemFlags } from "../contracts/v2/catalog.ts";
import type { NativeSession } from "../session/session.ts";

const fields = { watched: "played", favorites: "favorite", watchlist: "watchlist" } as const;
type Field = typeof fields[PersonalAction];
const keys = Object.values(fields);
const MAX_ITEMS = 2048;
type Flag = { value: boolean | undefined; order: number; pending?: boolean };
type Flags = Partial<Record<Field, Flag>>;

export function hasMenuFlags(item: ItemFlags): boolean {
    return item.played !== undefined && item.favorite !== undefined && item.watchlist !== undefined;
}

/** One Browse Authority. A partial answer can fill a gap without rolling back another field. */
export class CardFlags {
    private readonly items = new Map<string, Flags>();
    private order = 0;
    private cleared = 0;

    stamp(): number { return ++this.order; }

    clear(): void {
        this.cleared = this.stamp();
        this.items.clear();
    }

    /** Capture the order before sending a listing. Only its own cards get that order. */
    listing(): (items: readonly ItemFlags[]) => void {
        const started = this.stamp();
        return items => { for (const item of items) this.read(item, started); };
    }

    private remember(id: string, flags: Flags): void {
        this.items.delete(id);
        this.items.set(id, flags);
        if (this.items.size <= MAX_ITEMS) return;
        for (const [oldest, entry] of this.items) {
            if (keys.some(field => entry[field]?.pending)) continue;
            this.items.delete(oldest);
            if (this.items.size <= MAX_ITEMS) break;
        }
    }

    read(item: ItemFlags, started: number): void {
        if (started <= this.cleared) return;
        const flags = this.items.get(item.id) ?? {};
        let updated = false;
        for (const field of keys) {
            const value = item[field], previous = flags[field];
            if (value === undefined || previous?.pending || (previous && previous.order > started)) continue;
            flags[field] = { value, order: started };
            updated = true;
        }
        if (updated) this.remember(item.id, flags);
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
        const previous = flags[field];
        const change = { value: previous?.value, order: this.stamp(), pending: true };
        flags[field] = change;
        this.remember(id, flags);
        return accepted => {
            if (this.items.get(id) !== flags || flags[field] !== change) return;
            if (accepted !== undefined) flags[field] = { value: accepted, order: this.stamp() };
            // Nothing was confirmed, so the old value keeps its age and a newer read can replace it.
            else if (previous?.value === undefined) delete flags[field];
            else flags[field] = { value: previous.value, order: previous.order };
            if (keys.some(key => flags[key])) this.remember(id, flags);
            else this.items.delete(id);
        };
    }
}

/** The selected season owns only the reads. Answers outlive the 16 playback owners and season changes. */
export function episodeBatches(session: NativeSession, flags: CardFlags, supported: () => Promise<boolean>, changed: () => void) {
    const batched = new WeakSet<readonly Episode[]>();
    let page: readonly Episode[] | undefined;
    let controller: AbortController | undefined;

    async function load(episodes: readonly Episode[], signal: AbortSignal): Promise<void> {
        const authority = session.authoritySignal;
        if (!await supported() || signal.aborted || authority.aborted) return;
        const ids = [...new Set(episodes.map(episode => episode.id.trim()).filter(Boolean))];
        for (let start = 0; start < ids.length && !signal.aborted; start += CATALOG_BATCH_LIMIT) {
            const record = flags.listing();
            const spec = operations.getCatalogItemsBatch(ids.slice(start, start + CATALOG_BATCH_LIMIT));
            const items = await session.call({ ...spec, profileScoped: true, signal }).catch(() => []);
            if (signal.aborted || authority.aborted) return;
            record(items);
            if (items.length) changed();
        }
        batched.add(episodes);
    }

    return (episodes: readonly Episode[] | undefined): void => {
        if (episodes === page) return;
        page = episodes;
        controller?.abort();
        if (!episodes?.length || (batched.has(episodes) && episodes.every(item => hasMenuFlags(flags.known(item))))) return;
        controller = new AbortController();
        void load(episodes, controller.signal);
    };
}
