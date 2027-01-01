import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVCapabilities } from "../contracts/v2/liveTV.ts";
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
    private details: LiveTVCapabilities | undefined;
    private access = new AbortController();
    private watched: string | undefined;
    private stationCheck: AbortController | undefined;

    constructor(session: NativeSession, changed: (enabled: boolean) => void) {
        this.session = session;
        this.changed = changed;
        this.authority = session.authoritySignal;
        this.authority.addEventListener("abort", this.destroy, { once: true });
    }

    get accessSignal(): AbortSignal { return this.access.signal; }
    get capabilities(): LiveTVCapabilities | undefined { return this.allowed ? this.details : undefined; }
    get enabled(): boolean { return this.allowed; }
    get watching(): boolean { return this.watched !== undefined; }

    watch(id: string | undefined): void {
        if (this.watched === id) return;
        this.stationCheck?.abort();
        this.watched = id;
        if (this.allowed && this.access.signal.aborted) this.access = new AbortController();
    }

    /** An event invalidates earlier probes, even if the new read fails. */
    async recheck(): Promise<void> {
        this.latest = this.started;
        this.stationCheck?.abort();
        const id = this.watched;
        if (id === undefined) return this.refresh();
        const check = new AbortController();
        this.stationCheck = check;
        await this.refresh();
        if (check.signal.aborted || !this.allowed || this.access.signal.aborted) return;
        // A Profile may still have other channels. Hidden stations remain readable by ID.
        try {
            await this.session.call({ ...liveTV.watched(id), profileScoped: true, signal: check.signal });
        } catch (error) {
            if (check.signal.aborted || !(error instanceof ApiError)) return;
            if (error.problemId === "capability_disabled") this.refused();
            else if (error.status === 404 || error.status === 403) this.access.abort();
        }
    }

    async refresh(): Promise<void> {
        const signal = this.abort.signal;
        if (signal.aborted) return;
        const ordinal = ++this.started;
        const answer = await this.session.call({ ...liveTV.capabilityDetails(), profileScoped: true, signal }).catch(() => undefined);
        if (!answer || signal.aborted || ordinal <= this.latest) return;
        this.latest = ordinal;
        this.details = answer;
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
        if (value && !this.watching && this.access.signal.aborted) this.access = new AbortController();
        this.changed(value);
        // Browse removes the revoked root before the covered player gives focus back.
        if (!value) this.access.abort();
    }

    readonly destroy = (): void => {
        this.authority.removeEventListener("abort", this.destroy);
        this.abort.abort();
        this.stationCheck?.abort();
        this.set(false);
    };
}
