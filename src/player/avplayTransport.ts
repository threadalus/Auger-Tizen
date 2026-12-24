import type { Clock } from "../api/clock.ts";
import type { AVPlay } from "./avplay.ts";

/**
 * Shared lock for the singleton platform AVPlay instance.
 *
 * AVPlay forbids any transport call while `seekTo`, `restoreAsync`, or teardown `close` is still in flight;
 * video and audiobook controllers share this lock so switching between media kinds waits safely.
 */
export interface PendingTransport {
    seek: Promise<void> | undefined;
    restore: Promise<void> | undefined;
    closing: Promise<void> | undefined;
    streamGen: number;
    deferredCloseGen: number | undefined;
}

const pendingTransports = new WeakMap<AVPlay, PendingTransport>();

/** Returns the singleton transport lock for `avplay`. */
export function transportLock(avplay: AVPlay): PendingTransport {
    const existing = pendingTransports.get(avplay);
    if (existing !== undefined) return existing;
    const created: PendingTransport = { seek: undefined, restore: undefined, closing: undefined, streamGen: 0, deferredCloseGen: undefined };
    pendingTransports.set(avplay, created);
    return created;
}

/** One controller's use of the shared AVPlay: it opens, seeks, restores and closes under the lock every controller of that AVPlay shares. */
export class AVPlayTransport {
    private readonly avplay: AVPlay;
    private readonly clock: Clock;
    private readonly lock: PendingTransport;
    private closes = 0;

    constructor(avplay: AVPlay, clock: Clock) {
        this.avplay = avplay;
        this.clock = clock;
        this.lock = transportLock(avplay);
    }

    /** Increases on every close; a callback made for an older value is dropped, because the platform cannot cancel it. */
    get generation(): number {
        return this.closes;
    }

    get seeking(): Promise<void> | undefined {
        return this.lock.seek;
    }

    get restoring(): Promise<void> | undefined {
        return this.lock.restore;
    }

    /** AVPlay takes no call until this settles; undefined when it is free. */
    get pending(): Promise<void> | undefined {
        return this.lock.closing ?? this.lock.seek ?? this.lock.restore;
    }

    async whenFree(): Promise<void> {
        while (this.pending !== undefined) await this.pending;
    }

    open(url: string): void {
        this.avplay.open(url);
        this.lock.streamGen += 1;
        this.lock.deferredCloseGen = undefined;
    }

    /** Closes the stream once the seek or restore in flight settles, by its answer or its time limit. */
    close(): void {
        this.closes++;
        const pending = [this.lock.seek, this.lock.restore].filter((op): op is Promise<void> => op !== undefined);
        if (pending.length === 0) {
            this.closeNow();
            return;
        }
        const closing = Promise.all(pending).then(() => this.closeNow());
        this.lock.closing = closing;
        void closing.then(() => {
            if (this.lock.closing === closing) this.lock.closing = undefined;
        });
    }

    /** Returns a release for a seek AVPlay has not answered: it frees the lock and drops the answer. */
    seekTo(milliseconds: number, done: (moved: boolean) => void, timeoutMs?: number): (() => void) | undefined {
        return this.hold("seek", (success, error) => this.avplay.seekTo(milliseconds, success, error), done, timeoutMs);
    }

    /** `done` hears true only while the stream it restored is still this controller's. */
    restore(url: string, resumeMs: number, done: (restored: boolean) => void, timeoutMs?: number): void {
        const generation = this.closes;
        this.hold("restore", (success, error) => {
            if (this.avplay.restoreAsync === undefined) error();
            else this.avplay.restoreAsync(url, resumeMs, false, success, error);
        }, restored => done(restored && generation === this.closes), timeoutMs);
    }

    /** Gives up on a seek AVPlay never answered. */
    abandonSeek(): void {
        this.lock.seek = undefined;
    }

    private hold(kind: "seek" | "restore", call: (success: () => void, error: () => void) => void, done: (ok: boolean) => void, timeoutMs: number | undefined): (() => void) | undefined {
        const generation = this.closes;
        const streamGen = this.lock.streamGen;
        let unlock = (): void => undefined;
        const operation = new Promise<void>(resolve => { unlock = resolve; });
        this.lock[kind] = operation;
        let settled = false;
        let cancelTimeout: (() => void) | undefined;
        const settle = (callback?: () => void): void => {
            if (settled) return;
            settled = true;
            cancelTimeout?.();
            if (this.lock[kind] === operation) this.lock[kind] = undefined;
            unlock();
            callback?.();
        };
        const answer = (ok: boolean): void => {
            settle(() => done(ok));
            // A close AVPlay refused while this was in flight runs now, unless a newer stream has opened.
            if (this.lock.deferredCloseGen === streamGen && generation !== this.closes) this.closeNow();
        };
        if (timeoutMs !== undefined) cancelTimeout = this.clock.schedule(() => settle(() => done(false)), timeoutMs);
        try {
            call(() => answer(true), () => answer(false));
        } catch {
            settle(() => done(false));
        }
        return settled ? undefined : () => settle();
    }

    private closeNow(): void {
        try {
            this.avplay.close();
            this.lock.deferredCloseGen = undefined;
        } catch {
            this.lock.deferredCloseGen = this.lock.streamGen;
        }
    }
}
