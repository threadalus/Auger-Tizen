// One per-title record of Not interested for a browse session, used by the card menu, Details and Settings: the write
// still out (one at a time per title), the state the last answered write left, and how a later read is reconciled with it.
import { detailOperations } from "../api/detailOperations.ts";
import type { NativeSession } from "../session/session.ts";

export class NotInterestedStore {
    private serial = 0;
    private readonly out = new Map<string, boolean>();
    private readonly confirmed = new Map<string, { readonly state: boolean; readonly serial: number }>();
    private readonly listeners = new Set<(id: string) => void>();
    onResult: ((id: string, marked: boolean, accepted: boolean) => void) | undefined;

    /** Called with the title's id whenever a write for it is answered. A surface subscribes while it is shown and unsubscribes when it closes. */
    subscribe(listener: (id: string) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** Taken when a read starts. A write that starts or is answered after it makes the read possibly out of date. */
    stamp(): number { return this.serial; }

    /** The state the write still out for this title will leave, or undefined when none is out. */
    pending(id: string): boolean | undefined { return this.out.get(id); }

    /** A press belongs to the Profile even when another page covers the one that sent it. */
    async set(session: NativeSession, id: string, target: boolean): Promise<boolean> {
        this.start(id, target);
        try {
            await session.call({ ...detailOperations.setNotInterested(id, target), profileScoped: true });
        } catch {
            this.finish(id, !target);
            this.onResult?.(id, target, false);
            return false;
        }
        this.finish(id, target);
        this.onResult?.(id, target, true);
        return true;
    }

    /**
     * What a surface shows for the title: the write out, else the last answered write when the read it shows began before that
     * answer, else the read itself. A read begun after the answer is authoritative and replaces what was remembered.
     */
    state(id: string, read: boolean | undefined, stamp: number): boolean | undefined {
        const out = this.out.get(id);
        if (out !== undefined) return out;
        const known = this.confirmed.get(id);
        return known !== undefined && known.serial > stamp ? known.state : read;
    }

    start(id: string, target: boolean): void {
        this.serial++;
        this.out.set(id, target);
    }

    /** The write was answered and left the title in `state`, or in an unknown state (undefined) when it was cut off. */
    finish(id: string, state: boolean | undefined): void {
        this.serial++;
        this.out.delete(id);
        if (state === undefined) this.confirmed.delete(id);
        else this.confirmed.set(id, { state, serial: this.serial });
        for (const listener of [...this.listeners]) listener(id);
    }
}
