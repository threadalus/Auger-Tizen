import { type Clock, sleep } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { remotePlaybackOperations } from "../api/remotePlaybackOperations.ts";
import type { RemoteSnapshot, RemoteTransportRequest } from "../contracts/v2/remotePlayback.ts";
import type { NativeSession } from "../session/session.ts";

interface GroupSource {
    readonly id: string;
    readonly sessionId: string;
    readonly groupId: string;
}

interface PendingTransport {
    readonly request: RemoteTransportRequest;
    acknowledged: boolean;
    applied: boolean;
}

interface GroupHost {
    readonly clock: Clock;
    readonly session: Pick<NativeSession, "call">;
    readonly accept: (snapshot: RemoteSnapshot) => void;
    readonly refresh: () => void;
    readonly changed: (failed: boolean) => void;
    readonly disableIfRefused: (error: unknown) => boolean;
}

const COMMAND_LIFETIME_MS = 15_000;

/** One queue for the current roster entry. AVPlay only acts on the server's commands. */
export class GroupTransport {
    readonly source: GroupSource;
    private readonly host: GroupHost;
    private current: PendingTransport | undefined;
    private completed: string | undefined;
    private leader = false;
    private queued: RemoteTransportRequest[] = [];
    private readonly lifetime = new AbortController();

    constructor(source: GroupSource, host: GroupHost) {
        this.source = source;
        this.host = host;
    }

    get pending(): boolean { return this.current !== undefined; }
    get follows(): boolean { return !this.leader; }

    get pendingSeek(): number | undefined {
        const seek = this.queued.find(request => request.action === "seek") ?? (this.current?.applied ? undefined : this.current?.request);
        return seek?.action === "seek" ? seek.position : undefined;
    }

    get pendingPaused(): boolean | undefined {
        const toggle = this.queued.find(request => request.action !== "seek") ?? this.current?.request;
        return toggle === undefined || toggle.action === "seek" ? undefined : toggle.action === "pause";
    }

    seekState(id: string): "pending" | "applied" | undefined {
        if (this.completed === id) return "applied";
        if (this.current?.request.id === id) return this.current.applied ? "applied" : "pending";
        return this.queued.some(request => request.id === id) ? "pending" : undefined;
    }

    requestPause(id: string, paused: boolean): void {
        this.enqueue({ id, action: paused ? "pause" : "play", source_id: this.source.id, session_id: this.source.sessionId });
    }

    requestSeek(id: string, position: number): void {
        this.enqueue({ id, action: "seek", position, source_id: this.source.id, session_id: this.source.sessionId });
    }

    destroy(): void {
        this.lifetime.abort();
        this.queued = [];
        this.current = undefined;
    }

    seekApplied(id: string): void {
        if (this.current?.request.id === id) {
            this.current.applied = true;
            this.host.changed(false);
        }
    }

    accept(snapshot: RemoteSnapshot, leader: boolean): void {
        this.leader = leader;
        const current = this.current;
        if (!current) return;
        const result = snapshot.operations.find(op => op.id === current.request.id);
        if (result?.status === "pending") {
            current.acknowledged = true;
            return;
        }
        // A poll sent before the operation cannot know about it. Once seen, a vanished operation was cancelled.
        if (!result && !current.acknowledged) return;
        // The server can finish a seek before AVPlay answers it here.
        if (result?.status === "completed") this.completed = current.request.id;
        this.current = undefined;
        this.drain();
        this.host.changed(result?.status === "failed" && result.reason !== "cancelled");
    }

    private enqueue(request: RemoteTransportRequest): void {
        // Keep the newest absolute seek and the newest play/pause in input order.
        this.queued = this.queued.filter(other => (other.action === "seek") !== (request.action === "seek"));
        this.queued.push(request);
        this.drain();
        this.host.changed(false);
    }

    private drain(): void {
        if (this.current) return;
        const request = this.queued.shift();
        if (!request) return;
        this.current = { request, acknowledged: false, applied: false };
        void this.submit(this.current);
    }

    private async submit(current: PendingTransport): Promise<void> {
        const signal = this.lifetime.signal;
        const deadline = this.host.clock.now() + COMMAND_LIFETIME_MS;
        const spec = { ...remotePlaybackOperations.operate(current.request), profileScoped: true, signal };
        for (let attempt = 0; this.host.clock.now() < deadline; attempt++) {
            if (this.current !== current || current.acknowledged) return;
            let snapshot: RemoteSnapshot;
            try {
                snapshot = await this.host.session.call(spec);
            } catch (error) {
                if (this.current !== current || current.acknowledged || this.host.disableIfRefused(error)) return;
                if (attempt >= 2 || !(error instanceof ApiError)) break;
                if (error.failure.kind !== "network" && error.failure.kind !== "timeout" && (error.status ?? 0) < 500) break;
                const delay = Math.max(250 << attempt, (error.retryAfterSeconds ?? 0) * 1000);
                if (this.host.clock.now() + delay >= deadline) break;
                await sleep(this.host.clock, delay, signal, () => error).catch(() => undefined);
                continue;
            }
            if (this.current !== current) return;
            this.host.accept(snapshot);
            this.host.refresh();
            return;
        }
        if (this.current !== current || current.acknowledged) return;
        this.current = undefined;
        this.queued = [];
        this.host.changed(true);
        this.host.refresh();
    }
}
