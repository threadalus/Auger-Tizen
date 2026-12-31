import { type Clock, sleep, systemClock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import { remotePlaybackOperations } from "../api/remotePlaybackOperations.ts";
import { type NativeSession, SessionError } from "../session/session.ts";
import {
    REMOTE_PLATFORM,
    type RemoteCommand,
    type RemoteResponseRequest,
    type RemoteSnapshot,
    type RemoteSyncRequest,
} from "../contracts/v2/remotePlayback.ts";
import type { PlaybackCapabilities } from "../contracts/v2/playback.ts";
import type { RemoteControlName, RemotePlaybackPort, RemotePlaybackState } from "./controller.ts";

export interface RemoteDevicesSession extends Pick<NativeSession, "call" | "activeProfile" | "authoritySignal" | "onAuthorityChange"> {}

export interface RemoteDevicesOptions {
    readonly session: RemoteDevicesSession;
    readonly name: string;
    readonly clock?: Clock;
    readonly isBusy?: () => boolean;
    readonly open: (command: RemoteCommand) => void | Promise<void>;
}

type CommandPhase = "seen" | "offered" | "starting" | "started" | "stopping" | "ended" | "ignored";
interface CommandState {
    readonly command: RemoteCommand;
    phase: CommandPhase;
    running: boolean;
    response?: RemoteResponseRequest;
    responseSent: boolean;
    responseInFlight: boolean;
}

export interface RemoteDevicesState {
    readonly snapshot: RemoteSnapshot | undefined;
    readonly polling: boolean;
}

const WAIT_MS = 15_000;
const START_WAIT_MS = 90_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const COMMAND_LIMIT = 128;
const RESPONSE_LIMIT = 128;
const UNSUPPORTED_STATUSES = new Set([401, 403, 404]);

function isTransient(error: unknown): boolean {
    if (error instanceof ApiError) return error.transient || error.status === 408 || error.status === 429 || (error.status !== undefined && error.status >= 500);
    return error instanceof SessionError && error.reason === "unavailable";
}

function retryAfterMs(error: unknown): number {
    const seconds = error instanceof ApiError || error instanceof SessionError ? error.retryAfterSeconds : undefined;
    return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_BACKOFF_MS, Math.ceil(seconds * 1000)) : 0;
}

function commandDeadline(command: RemoteCommand, serverMs: number): number {
    return Math.max(0, command.expiresAtMs - serverMs);
}

export class RemoteDevices {
    private readonly session: RemoteDevicesSession;
    private readonly name: string;
    private readonly clock: Clock;
    private readonly isBusy: () => boolean;
    private readonly open: RemoteDevicesOptions["open"];
    private readonly lifetime = new AbortController();
    private commandAbort = new AbortController();
    private readonly stopAuthority: () => void;
    private readonly commands = new Map<string, CommandState>();
    private readonly responses = new Map<string, CommandState>();
    private readonly stateListeners = new Set<(state: RemoteDevicesState) => void>();
    private readonly playerListeners = new Set<() => void>();
    private player: RemotePlaybackPort | undefined;
    private stopPlayerSubscription: (() => void) | undefined;
    private visible = false;
    private destroyed = false;
    private capability: PlaybackCapabilities | undefined;
    private capabilityGeneration = -1;
    private disabledGeneration = -1;
    private snapshot: RemoteSnapshot | undefined;
    private serverOffsetMs = 0;
    private pollAbort: AbortController | undefined;
    private pollTask: Promise<void> | undefined;
    private wakeQueued = false;
    private backoffMs = INITIAL_BACKOFF_MS;
    private authorityGeneration: number;

    constructor(options: RemoteDevicesOptions) {
        this.session = options.session;
        this.name = options.name.trim() || "Samsung TV";
        this.clock = options.clock ?? systemClock;
        this.isBusy = options.isBusy ?? (() => false);
        this.open = options.open;
        this.authorityGeneration = this.session.authoritySignal.aborted ? -1 : 0;
        this.stopAuthority = this.session.onAuthorityChange(() => this.resetForAuthority());
    }

    get state(): RemoteDevicesState { return { snapshot: this.snapshot, polling: this.pollTask !== undefined }; }

    subscribe(listener: (state: RemoteDevicesState) => void): () => void {
        this.stateListeners.add(listener);
        listener(this.state);
        return () => { this.stateListeners.delete(listener); };
    }

    attachPlayer(player: RemotePlaybackPort | undefined): void {
        if (this.player === player) return;
        this.stopPlayerSubscription?.();
        this.stopPlayerSubscription = undefined;
        this.player = player;
        if (player !== undefined) this.stopPlayerSubscription = player.subscribeRemote(() => this.playerChanged());
        this.playerChanged();
    }

    setVisible(visible: boolean): void {
        if (this.destroyed || this.visible === visible) return;
        this.visible = visible;
        if (!visible) {
            this.abortCommands();
            for (const [id, state] of this.commands) if (state.response === undefined) this.commands.delete(id);
            this.abortPoll();
            return;
        }
        this.ensurePoll();
    }

    start(): void {
        if (!this.destroyed) this.ensurePoll();
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.visible = false;
        this.lifetime.abort();
        this.commandAbort.abort();
        this.abortPoll();
        this.stopPlayerSubscription?.();
        this.stopPlayerSubscription = undefined;
        this.stopAuthority();
        this.stateListeners.clear();
        this.playerListeners.clear();
    }

    private resetForAuthority(): void {
        this.abortCommands();
        this.authorityGeneration++;
        this.capability = undefined;
        this.capabilityGeneration = -1;
        this.disabledGeneration = -1;
        this.snapshot = undefined;
        this.serverOffsetMs = 0;
        this.commands.clear();
        this.responses.clear();
        this.backoffMs = INITIAL_BACKOFF_MS;
        this.abortPoll();
        this.pollTask = undefined;
        this.emit();
        if (this.visible) this.ensurePoll();
    }

    private abortCommands(): void {
        this.commandAbort.abort();
        this.commandAbort = new AbortController();
    }

    private playerChanged(): void {
        for (const listener of [...this.playerListeners]) listener();
        this.wakePoll();
        this.emit();
    }

    private emit(): void {
        const state = this.state;
        for (const listener of [...this.stateListeners]) listener(state);
    }

    private ensurePoll(): void {
        if (this.destroyed || !this.visible || this.session.activeProfile === undefined || this.pollTask !== undefined || this.disabledGeneration === this.authorityGeneration) return;
        const generation = this.authorityGeneration;
        this.pollTask = this.poll(generation).finally(() => {
            if (this.pollTask !== undefined && generation === this.authorityGeneration) this.pollTask = undefined;
            this.emit();
            if (!this.destroyed && this.visible && generation === this.authorityGeneration) this.ensurePoll();
        });
        this.emit();
    }

    private abortPoll(): void {
        this.pollAbort?.abort();
        this.pollAbort = undefined;
    }

    private wakePoll(): void {
        if (this.destroyed || !this.visible) return;
        this.wakeQueued = true;
        this.abortPoll();
        this.ensurePoll();
    }

    private async poll(generation: number): Promise<void> {
        const signal = this.lifetime.signal;
        while (!this.destroyed && this.visible && generation === this.authorityGeneration && !signal.aborted) {
            const profile = this.session.activeProfile;
            if (profile === undefined) return;
            try {
                const capabilities = await this.readCapabilities(generation);
                if (capabilities === undefined) return;
                this.capability = capabilities;
                const request = this.syncRequest(capabilities);
                const requestAbort = new AbortController();
                this.pollAbort = requestAbort;
                const linkedAbort = (): void => requestAbort.abort();
                signal.addEventListener("abort", linkedAbort, { once: true });
                this.session.authoritySignal.addEventListener("abort", linkedAbort, { once: true });
                try {
                    const result = await this.session.call({ ...remotePlaybackOperations.sync(request), profileScoped: true, signal: requestAbort.signal });
                    if (generation !== this.authorityGeneration || this.destroyed || !this.visible) return;
                    this.accept(result);
                    this.backoffMs = INITIAL_BACKOFF_MS;
                } finally {
                    signal.removeEventListener("abort", linkedAbort);
                    this.session.authoritySignal.removeEventListener("abort", linkedAbort);
                    if (this.pollAbort === requestAbort) this.pollAbort = undefined;
                }
                if (this.wakeQueued) {
                    this.wakeQueued = false;
                    continue;
                }
            } catch (error) {
                if (this.destroyed || generation !== this.authorityGeneration || !this.visible || signal.aborted) return;
                if (error instanceof ApiError && UNSUPPORTED_STATUSES.has(error.status ?? 0)) {
                    this.disabledGeneration = generation;
                    return;
                }
                if (!isTransient(error)) return;
                const delay = retryAfterMs(error) || this.backoffMs;
                this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
                try { await sleep(this.clock, delay, signal, () => new Error("remote poll aborted")); }
                catch { return; }
            }
        }
    }

    private async readCapabilities(generation: number): Promise<PlaybackCapabilities | undefined> {
        if (this.capability !== undefined && this.capabilityGeneration === generation) return this.capability;
        try {
            const capabilities = await this.session.call({ ...operations.playbackCapabilities(), profileScoped: true, signal: this.session.authoritySignal });
            if (generation !== this.authorityGeneration || this.destroyed) return undefined;
            this.capabilityGeneration = generation;
            if (!capabilities.allowed || !capabilities.features.includes("remote_devices_v1")) {
                this.disabledGeneration = generation;
                return undefined;
            }
            return capabilities;
        } catch (error) {
            if (error instanceof ApiError && UNSUPPORTED_STATUSES.has(error.status ?? 0)) {
                this.disabledGeneration = generation;
                return undefined;
            }
            if (error instanceof SessionError && error.reason !== "unavailable") return undefined;
            throw error;
        }
    }

    private syncRequest(capabilities: PlaybackCapabilities): RemoteSyncRequest {
        const state = this.reportableState();
        const request: RemoteSyncRequest = {
            name: this.name,
            platform: REMOTE_PLATFORM,
            revision: this.snapshot?.revision ?? 0,
            wait_ms: this.snapshot === undefined || this.wakeQueued ? 0 : WAIT_MS,
            features: [],
        };
        if (state !== undefined) {
            const sampled = capabilities.features.includes("remote_sample_time_v1") ? Math.round(this.clock.now() + this.serverOffsetMs) : undefined;
            return {
                ...request,
                session_id: state.sessionId!,
                content_id: state.contentId,
                position: state.positionSeconds,
                paused: state.paused,
                ...(sampled === undefined ? {} : { sampled_at_ms: sampled }),
                ...(state.audioTrackId === undefined ? {} : { audio_track_id: state.audioTrackId }),
                ...(state.subtitleTrackId === undefined ? (state.subtitlesOff ? { subtitles_off: true } : {}) : { subtitle_track_id: state.subtitleTrackId }),
            };
        }
        return request;
    }

    private reportableState(): RemotePlaybackState | undefined {
        const state = this.player?.remoteState();
        if (state === undefined || state.sessionId === undefined || !state.presented || state.hidden || state.busy || state.watchParty || state.live || state.extra || state.multipart) return undefined;
        return state;
    }

    private accept(snapshot: RemoteSnapshot): void {
        const current = this.snapshot;
        if (current !== undefined && (snapshot.revision < current.revision || (snapshot.revision === current.revision && snapshot.serverMs < current.serverMs))) return;
        this.snapshot = snapshot;
        this.serverOffsetMs = snapshot.serverMs - this.clock.now();
        this.emit();
        for (const command of snapshot.commands) this.receive(command, snapshot.serverMs);
        for (const [id, state] of this.commands) {
            if (!snapshot.commands.some(command => command.id === id) && state.phase === "ended") this.commands.delete(id);
        }
        this.retryPendingResponses();
    }

    private receive(command: RemoteCommand, serverMs: number): void {
        let state = this.commands.get(command.id);
        if (state === undefined) {
            state = { command, phase: "seen", running: true, responseSent: false, responseInFlight: false };
            this.commands.set(command.id, state);
            while (this.commands.size > COMMAND_LIMIT) this.commands.delete(this.commands.keys().next().value!);
            void this.runCommand(state, serverMs).finally(() => { state!.running = false; });
        } else if (state.response !== undefined && !state.responseSent) {
            void this.sendResponse(state);
        } else if (!state.running && state.phase === "stopping") {
            state.running = true;
            void this.retryStop(state).finally(() => { state!.running = false; });
        }
    }

    private async runCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (commandDeadline(command, serverMs) <= 0) { state.phase = "ignored"; return; }
        if (command.action === "offer") {
            if (command.operationAction === "add") return this.respond(state, "declined");
            if (command.operationAction === "next") return this.respond(state, "failed");
            if (command.operationAction === "unknown") { state.phase = "ignored"; return; }
            const requiredFeature = command.operationAction === "launch" ? "playback_launch_v1" : command.operationAction === "move" ? "playback_move_v1" : undefined;
            if (requiredFeature !== undefined && !this.capability?.features.includes(requiredFeature)) return this.respond(state, "failed");
            if (!this.canAcceptPlayback()) return this.respond(state, "failed");
            state.phase = "offered";
            return this.respond(state, "ready");
        }
        if (command.action === "start" || command.action === "restore") return this.startCommand(state, serverMs);
        if (command.action === "yield" || command.action === "stop") return this.stopCommand(state, serverMs);
        if (command.action === "play" || command.action === "pause" || command.action === "seek") return this.transportCommand(state, serverMs);
        state.phase = "ignored";
    }

    private canAcceptPlayback(): boolean {
        if (!this.visible || this.isBusy()) return false;
        const state = this.player?.remoteState();
        return state === undefined || (!state.presented && state.sessionId === undefined && !state.busy);
    }

    private async startCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (command.operationAction === "next") {
            this.respond(state, "failed");
            return;
        }
        if (command.operationAction === "add") {
            this.respond(state, "declined");
            return;
        }
        if (command.operationAction === "unknown" || command.contentId === undefined || command.fileId === undefined || command.playbackAttemptId === undefined || command.position === undefined || command.paused === undefined) {
            if (command.operationAction === "unknown") state.phase = "ignored";
            else this.respond(state, "failed");
            return;
        }
        const requiredFeature = command.operationAction === "launch" ? "playback_launch_v1" : command.operationAction === "move" ? "playback_move_v1" : undefined;
        if (requiredFeature !== undefined && !this.capability?.features.includes(requiredFeature)) return this.respond(state, "failed");
        const existing = this.player?.remoteState();
        if (existing?.presented && existing.playbackAttemptId === command.playbackAttemptId && existing.contentId === command.contentId && existing.fileId === command.fileId) {
            state.phase = "started";
            return this.respond(state, "started", existing.positionSeconds, existing.sessionId);
        }
        if (!this.canAcceptPlayback()) return this.respond(state, "failed");
        state.phase = "starting";
        const deadline = this.clock.now() + Math.min(START_WAIT_MS, commandDeadline(command, serverMs));
        try { await this.open(command); }
        catch { return this.failStart(state, deadline); }
        if (signal.aborted || this.destroyed || !this.visible) return;
        // The normal app handoff creates the player synchronously. If it was
        // created and torn down during that handoff, there is no presentation
        // left to wait for and a second launch would be unsafe.
        if (this.player?.remoteState() === undefined) return this.failStart(state, deadline);
        const ready = await this.waitForState(
            deadline,
            current => current !== undefined && current.presented && !current.hidden && current.sessionId !== undefined && current.playbackAttemptId === command.playbackAttemptId && current.contentId === command.contentId && current.fileId === command.fileId,
            current => current === undefined || current.hidden || current.playbackAttemptId !== command.playbackAttemptId || current.contentId !== command.contentId || current.fileId !== command.fileId,
            signal,
        );
        if (ready !== undefined) {
            state.phase = "started";
            return this.respond(state, "started", ready.positionSeconds, ready.sessionId);
        }
        await this.failStart(state, deadline);
    }

    private async failStart(state: CommandState, _deadline: number): Promise<void> {
        const stateNow = this.player?.remoteState();
        if (stateNow === undefined || stateNow.playbackAttemptId !== state.command.playbackAttemptId) {
            this.respond(state, "failed");
            return;
        }
        if (stateNow.sessionId === undefined) {
            this.respond(state, "failed");
            return;
        }
        const stop = await this.player?.remoteStop();
        state.phase = "stopping";
        if (stop?.accepted === true) this.respond(state, "failed", stop.positionSeconds, stop.sessionId);
        // A failed stop leaves the answer withheld so a retry cannot start a second copy.
    }

    private async retryStop(state: CommandState): Promise<void> {
        const command = state.command;
        const current = this.player?.remoteState();
        if (command.action === "start" || command.action === "restore") {
            if (current === undefined || current.playbackAttemptId !== command.playbackAttemptId) {
                this.respond(state, "failed");
                return;
            }
        } else if (command.sessionId === undefined || current?.sessionId !== command.sessionId) {
            this.respond(state, "failed");
            return;
        }
        const stop = await this.player?.remoteStop();
        if (stop?.accepted !== true) return;
        this.respond(state, command.action === "start" || command.action === "restore" ? "failed" : "ended", stop.positionSeconds, stop.sessionId);
    }

    private async stopCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (command.sessionId === undefined || this.player?.remoteState()?.sessionId !== command.sessionId) return this.respond(state, "failed");
        if (commandDeadline(command, serverMs) <= 0) { state.phase = "ignored"; return; }
        if (command.executeAtMs !== undefined) {
            const wait = command.executeAtMs - (this.clock.now() + this.serverOffsetMs);
            if (wait > 0) {
                try { await sleep(this.clock, wait, signal, () => new Error("remote command aborted")); }
                catch { return; }
            }
        }
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (this.clock.now() + this.serverOffsetMs >= command.expiresAtMs) { state.phase = "ignored"; return; }
        const current = this.player?.remoteState();
        if (command.sessionId === undefined || current?.sessionId !== command.sessionId) return this.respond(state, "failed");
        state.phase = "stopping";
        const result = await this.player?.remoteStop();
        if (signal.aborted || this.destroyed || !this.visible || result?.accepted !== true) return;
        state.phase = "ended";
        this.respond(state, "ended", result.positionSeconds, result.sessionId);
    }

    private async transportCommand(state: CommandState, serverMs: number): Promise<void> {
        const command = state.command;
        const signal = this.commandAbort.signal;
        if (signal.aborted || this.destroyed || !this.visible) return;
        const current = this.player?.remoteState();
        if (command.sessionId === undefined || current?.sessionId !== command.sessionId || current.busy || current.hidden || current.watchParty || current.extra || current.multipart) return this.respond(state, "failed");
        if (command.action === "seek" && command.position === undefined) return this.respond(state, "failed");
        if (command.executeAtMs !== undefined) {
            const wait = command.executeAtMs - (this.clock.now() + this.serverOffsetMs);
            if (wait > 0) {
                try { await sleep(this.clock, wait, signal, () => new Error("remote command aborted")); }
                catch { return; }
            }
        }
        if (signal.aborted || this.destroyed || !this.visible) return;
        if (this.clock.now() + this.serverOffsetMs >= command.expiresAtMs) { state.phase = "ignored"; return; }
        const name: RemoteControlName = command.action === "play" ? "unpause" : command.action === "pause" ? "pause" : "seek";
        const outcome = await this.player!.remoteControl(name, command.position);
        if (outcome.status !== "completed") return this.respond(state, "failed");
        const after = this.player?.remoteState();
        state.phase = "ended";
        this.respond(state, "applied", after?.positionSeconds ?? command.position, after?.sessionId ?? command.sessionId);
    }

    private async waitForState(deadline: number, predicate: (state: RemotePlaybackState | undefined) => boolean, abortOnChange: (state: RemotePlaybackState | undefined) => boolean = state => state === undefined, signal = this.commandAbort.signal): Promise<RemotePlaybackState | undefined> {
        const current = this.player?.remoteState();
        if (predicate(current)) return current;
        return new Promise(resolve => {
            let done = false;
            let observed = current !== undefined;
            let cancelTimer: (() => void) | undefined;
            const finish = (state: RemotePlaybackState | undefined): void => {
                if (done) return;
                done = true;
                cancelTimer?.();
                this.playerListeners.delete(onChange);
                this.lifetime.signal.removeEventListener("abort", abort);
                signal.removeEventListener("abort", abort);
                resolve(state);
            };
            const onChange = (): void => {
                const next = this.player?.remoteState();
                if (next !== undefined) observed = true;
                if (predicate(next)) finish(next);
                else if (observed && abortOnChange(next)) finish(undefined);
            };
            const abort = (): void => finish(undefined);
            this.playerListeners.add(onChange);
            this.lifetime.signal.addEventListener("abort", abort, { once: true });
            signal.addEventListener("abort", abort, { once: true });
            cancelTimer = this.clock.schedule(() => finish(undefined), Math.max(0, deadline - this.clock.now()));
            onChange();
        });
    }

    private respond(state: CommandState, result: RemoteResponseRequest["result"], position?: number, sessionId?: string): void {
        if (this.destroyed || !this.visible || this.commandAbort.signal.aborted) return;
        const capabilities = this.capability;
        const sampled = capabilities?.features.includes("remote_sample_time_v1") === true ? Math.round(this.clock.now() + this.serverOffsetMs) : undefined;
        const body: RemoteResponseRequest = {
            command_id: state.command.id,
            result,
            ...(position === undefined ? {} : { position }),
            ...(sessionId === undefined ? {} : { session_id: sessionId }),
            ...(sampled === undefined ? {} : { sampled_at_ms: sampled }),
        };
        state.response ??= body;
        this.responses.set(state.command.id, state);
        while (this.responses.size > RESPONSE_LIMIT) this.responses.delete(this.responses.keys().next().value!);
        void this.sendResponse(state);
    }

    private retryPendingResponses(): void {
        for (const state of this.responses.values()) if (!state.responseSent && state.response !== undefined) void this.sendResponse(state);
    }

    private async sendResponse(state: CommandState): Promise<void> {
        if (state.response === undefined || state.responseSent || state.responseInFlight || this.destroyed || !this.visible) return;
        const signal = this.commandAbort.signal;
        if (signal.aborted) return;
        state.responseInFlight = true;
        try {
            await this.session.call({ ...remotePlaybackOperations.response(state.response), profileScoped: true, signal });
            if (signal.aborted || this.destroyed || !this.visible) return;
            state.responseSent = true;
            this.wakePoll();
        } catch (error) {
            if (error instanceof ApiError && UNSUPPORTED_STATUSES.has(error.status ?? 0)) {
                this.disabledGeneration = this.authorityGeneration;
                this.abortPoll();
                return;
            }
            if (!isTransient(error)) return;
        } finally {
            state.responseInFlight = false;
        }
    }
}
