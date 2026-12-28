import type { NativeSession } from "./session.ts";

/** Details and the player write the same Profile's series preference in selection order. */
class TrackPreferenceDelivery {
    writing = Promise.resolve();
    count = 0;

    enqueue(write: () => Promise<void>): Promise<void> {
        this.count++;
        const result = this.writing.then(write);
        const finish = (): void => { this.count--; };
        this.writing = result.then(finish, finish);
        return result;
    }
}

const deliveries = new WeakMap<NativeSession, { signal: AbortSignal; paths: Map<string, TrackPreferenceDelivery> }>();

export function trackPreferenceDelivery(session: NativeSession, path: string): TrackPreferenceDelivery {
    let owner = deliveries.get(session);
    if (owner === undefined || owner.signal !== session.authoritySignal) {
        owner = { signal: session.authoritySignal, paths: new Map() };
        deliveries.set(session, owner);
    }
    let delivery = owner.paths.get(path);
    if (delivery === undefined) {
        delivery = new TrackPreferenceDelivery();
        owner.paths.set(path, delivery);
    }
    return delivery;
}
