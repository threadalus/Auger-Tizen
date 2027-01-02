// A title page's supporting row that owns its read beside the page: the box set and the
// collections rows (silo-apple ItemDetailViewModel.refreshBoxSet and refreshItemCollections).

import { ApiError } from "../api/errors.ts";
import type { RequestSpec } from "../api/http.ts";
import type { CatalogSearchCapabilities } from "../contracts/v2/discovery.ts";
import type { ItemFlags } from "../contracts/v2/catalog.ts";
import type { CardFlags } from "./cardFlags.ts";
import type { NativeSession } from "../session/session.ts";

export type RowSupport = "on" | "off" | "unknown";

export function titlePageCapabilities(read: () => Promise<CatalogSearchCapabilities>): {
    readonly supports: (feature: "boxSets" | "itemCollections" | "itemsBatch") => Promise<RowSupport>;
    readonly seed: (capability: CatalogSearchCapabilities) => void;
} {
    let answer: Promise<CatalogSearchCapabilities | undefined> | undefined;
    const features = (): Promise<CatalogSearchCapabilities | undefined> => {
        if (answer !== undefined) return answer;
        const pending: Promise<CatalogSearchCapabilities | undefined> = read().then(capability => {
            if (answer !== pending) return answer;
            answer = Promise.resolve(capability);
            return capability;
        }, () => {
            if (answer !== pending) return answer;
            answer = undefined;
            return undefined;
        });
        answer = pending;
        return pending;
    };
    return {
        supports: async feature => {
            const capability = await features();
            if (capability === undefined) return "unknown";
            return capability[feature] === true ? "on" : "off";
        },
        seed: capability => { answer = Promise.resolve(capability); },
    };
}

/** A failed reread keeps the row; the server answering 404 removes it. */
export class TitleRowRead<T> {
    value: T | undefined;
    cards?: { flags: CardFlags; items(value: T): readonly ItemFlags[] };
    private readonly session: NativeSession;
    private readonly request: () => RequestSpec<T | undefined>;
    private readonly supported: () => Promise<RowSupport>;
    private readonly changed: () => void;
    private controller: AbortController | undefined;
    private generation = 0;

    constructor(session: NativeSession, request: () => RequestSpec<T | undefined>, supported: () => Promise<RowSupport>, changed: () => void) {
        this.session = session;
        this.request = request;
        this.supported = supported;
        this.changed = changed;
    }

    restore(previous: TitleRowRead<T> | undefined): void {
        this.value = previous?.value;
    }

    start(): void {
        // A second start while this read is out would abort it and send another.
        if (this.controller !== undefined) return;
        const controller = new AbortController();
        this.controller = controller;
        const generation = ++this.generation;
        void this.load(controller, generation);
    }

    stop(): void {
        this.generation += 1;
        this.controller?.abort();
        this.controller = undefined;
    }

    refresh(): void {
        this.stop();
        this.start();
    }

    private async load(controller: AbortController, generation: number): Promise<void> {
        const current = (): boolean => !controller.signal.aborted && generation === this.generation;
        try {
            const support = await this.supported();
            if (!current()) return;
            if (support === "off" && this.value !== undefined) {
                this.value = undefined;
                this.changed();
            }
            if (support !== "on") return;
            const record = this.cards?.flags.listing();
            const fresh = await this.session.call({ ...this.request(), profileScoped: true, signal: controller.signal });
            if (!current()) return;
            if (this.cards && fresh !== undefined) record?.(this.cards.items(fresh));
            this.value = fresh;
            this.changed();
        } catch (error) {
            if (!current()) return;
            if (error instanceof ApiError && error.status === 404) {
                this.value = undefined;
                this.changed();
            }
        } finally {
            // Only this read may release itself. A later start, including a watched refresh, can then proceed.
            if (this.controller === controller) this.controller = undefined;
        }
    }
}
