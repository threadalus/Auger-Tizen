import type { NativeSession } from "./session.ts";

class TrackPreferenceQueue {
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

const queues = new WeakMap<NativeSession, { signal: AbortSignal; paths: Map<string, TrackPreferenceQueue> }>();

export function trackPreferenceQueue(session: NativeSession, path: string): TrackPreferenceQueue {
    let owner = queues.get(session);
    if (owner === undefined || owner.signal !== session.authoritySignal) {
        owner = { signal: session.authoritySignal, paths: new Map() };
        queues.set(session, owner);
    }
    let queue = owner.paths.get(path);
    if (queue === undefined) {
        queue = new TrackPreferenceQueue();
        owner.paths.set(path, queue);
    }
    return queue;
}
