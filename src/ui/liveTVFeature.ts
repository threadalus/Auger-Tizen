import { liveTV } from "../api/liveTVOperations.ts";
import type { NativeSession } from "../session/session.ts";

/** One Browse lifetime is one Authority. An older success cannot undo a newer answer. */
export class LiveTVFeature {
    private readonly session: NativeSession;
    private readonly changed: (enabled: boolean) => void;
    private readonly abort = new AbortController();
    private readonly authority: AbortSignal;
    private started = 0;
    private latest = 0;
    private allowed = false;

    constructor(session: NativeSession, changed: (enabled: boolean) => void) {
        this.session = session;
        this.changed = changed;
        this.authority = session.authoritySignal;
        this.authority.addEventListener("abort", this.destroy, { once: true });
    }

    get enabled(): boolean { return this.allowed; }

    async refresh(): Promise<void> {
        const signal = this.abort.signal;
        if (signal.aborted) return;
        const ordinal = ++this.started;
        const answer = await this.session.call({ ...liveTV.capabilityDetails(), profileScoped: true, signal }).catch(() => undefined);
        if (!answer || signal.aborted || ordinal <= this.latest) return;
        this.latest = ordinal;
        this.set(answer.state === "available" && answer.allowed);
    }

    refused(): void {
        this.latest = this.started;
        this.set(false);
        void this.refresh();
    }

    private set(value: boolean): void {
        if (value === this.allowed) return;
        this.allowed = value;
        this.changed(value);
    }

    readonly destroy = (): void => {
        this.authority.removeEventListener("abort", this.destroy);
        this.abort.abort();
        this.set(false);
    };
}
