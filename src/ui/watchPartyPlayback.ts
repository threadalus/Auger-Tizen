import type { Clock } from "../api/clock.ts";
import {
    isSourceFallbackReason,
    type Room,
    type RoomAccess,
    type RoomClientMessage,
    type SourceFallbackInput,
    type TransportCommand,
} from "../contracts/v2/watchTogether.ts";
import type { WatchPartyPlaybackAdapter } from "../player/watchPartyAdapter.ts";
import {
    ATTACH_RETRY_MS,
    COMMAND_REPORT_QUIET_MS,
    HELD_CLOCK_ADVANCE_SECONDS,
    HELD_CLOCK_INTERVAL_MS,
    playbackContextFor,
    READY_RETRY_MS,
    samePlaybackContext,
    seekBand,
    STATE_REPORT_INTERVAL_MS,
    WatchPartyCommandState,
    type WatchPartyPlaybackAction,
    type WatchPartyPlaybackContext,
    WatchPartyPlaybackError,
    type WatchPartyPlaybackSnapshot,
} from "../player/watchPartySync.ts";
import { WatchPartyStallTimer } from "../player/watchPartyCatchup.ts";
import type { ConnectionStatus } from "./watchPartySocket.ts";
import type { MessageArgs } from "../i18n/icu.ts";
import type { MessageKey } from "../i18n/translate.ts";

export type WatchPartySyncStatus = "syncing" | "reconnecting";

export type CoordinatorNotice = string | { readonly key: MessageKey; readonly args?: MessageArgs };

export interface WatchPartySyncDeps {
    readonly clock: Clock;
    readonly getRoom: () => Room | undefined;
    readonly getConnection: () => ConnectionStatus | "idle";
    readonly getServerOffsetMs: () => number;
    readonly getSupportsFallback: () => boolean;
    readonly isSelectedUnavailable: () => boolean;
    readonly send: (message: RoomClientMessage) => boolean;
    readonly onContextChange: (context: WatchPartyPlaybackContext | undefined) => void;
    readonly onError: (error: CoordinatorNotice | undefined) => void;
    readonly onLeaveRequested: () => void;
    readonly onSyncStateChange: () => void;
    readonly onFallbackAccess: (answer: RoomAccess) => void;
    readonly sourceFallback: ((roomId: string, input: SourceFallbackInput) => Promise<RoomAccess>) | undefined;
}

/**
 * WatchPartySyncCoordinator owns room-level synchronized playback state cleanly mirroring
 * Apple's WatchPartySession playback extension: early attach_session, scheduled transport
 * execution, waiting-barrier acknowledgements, 500 ms drift/stall reports, and fallback once per pick.
 */
export class WatchPartySyncCoordinator {
    private readonly deps: WatchPartySyncDeps;
    private readonly commands = new WatchPartyCommandState();
    private readonly stall = new WatchPartyStallTimer();
    private adapter: WatchPartyPlaybackAdapter | undefined;
    private context: WatchPartyPlaybackContext | undefined;
    private epoch = 0;
    private attachmentConfirmed = false;
    private issuedAttachSession: string | undefined;
    private playableSession: string | undefined;
    private lastAttachAtMs = Number.NEGATIVE_INFINITY;
    private lastReadyAtMs = Number.NEGATIVE_INFINITY;
    private lastReportAtMs = Number.NEGATIVE_INFINITY;
    private lastCommandCompletedAtMs = Number.NEGATIVE_INFINITY;
    private roomReceivedAtMs = 0;
    private lastLoopSample: { readonly atMs: number; readonly sourceTime: number } | undefined;
    private cancelCommandTimer: (() => void) | undefined;
    private scheduledCommandId: string | undefined;
    private scheduledCommandDueAtMs: number | undefined;
    private applyingCommandId: string | undefined;
    private readonly attemptedFallbacks = new Set<string>();

    constructor(deps: WatchPartySyncDeps) {
        this.deps = deps;
    }

    get playbackContext(): WatchPartyPlaybackContext | undefined {
        return this.context;
    }

    currentStartPosition(context: WatchPartyPlaybackContext): number {
        const room = this.deps.getRoom();
        if (room === undefined) return context.startPosition;
        const current = playbackContextFor(room, 0);
        return current !== undefined && samePlaybackContext(current, context)
            ? current.startPosition
            : context.startPosition;
    }

    get syncStatus(): WatchPartySyncStatus | undefined {
        const room = this.deps.getRoom();
        const context = this.context;
        if (context === undefined || room === undefined || room.phase !== "playing") return undefined;
        if (room.roomId !== context.roomId || room.selectionRevision !== context.selectionRevision) return undefined;
        if (this.deps.getConnection() === "reconnecting") return "reconnecting";
        const snapshot = this.adapter?.snapshot;
        if (
            room.playbackState === "waiting"
            || snapshot?.isBuffering === true
            || snapshot?.isSeeking === true
            || room.members.some(member => member.isSelf && member.isSyncing)
        ) {
            return "syncing";
        }
        return undefined;
    }

    shouldShowBadRequest(): boolean {
        return this.adapter !== undefined && !this.attachmentConfirmed;
    }

    onRoomAccepted(previous: Room | undefined, incoming: Room): void {
        this.roomReceivedAtMs = this.deps.clock.now();
        if (previous !== undefined && previous.roomId !== incoming.roomId) {
            this.attemptedFallbacks.clear();
        }
        const newEpoch = previous === undefined
            || previous.roomId !== incoming.roomId
            || previous.selectionRevision !== incoming.selectionRevision
            || previous.phase !== incoming.phase
            || previous.selectedContentId !== incoming.selectedContentId
            || previous.selectedFileId !== incoming.selectedFileId;

        if (newEpoch) {
            const previousContext = this.context;
            this.resetEpoch();
            const nextContext = playbackContextFor(incoming, 0);
            const changed = !samePlaybackContext(previousContext, nextContext);
            this.context = nextContext;
            this.detachAdapter(true);
            if (changed) this.deps.onContextChange(nextContext);
        }

        if (this.adapter !== undefined && this.context !== undefined) {
            this.adapter.canPlayPause = incoming.selfCanControlTransport;
            this.adapter.canSeek = incoming.selfRole === "host";
            const sessionId = this.adapter.snapshot.sessionId;
            this.attachmentConfirmed = sessionId !== undefined
                && incoming.attachedSessionId === sessionId
                && this.issuedAttachSession === sessionId;
            this.applyPendingCommand();
        }
    }

    onSocketStatus(status: ConnectionStatus): void {
        if (status === "connected") {
            this.lastAttachAtMs = Number.NEGATIVE_INFINITY;
            this.lastReadyAtMs = Number.NEGATIVE_INFINITY;
            this.report();
            return;
        }
        this.resetCommandState();
        this.stall.reset();
        this.adapter?.cancelCorrection();
    }

    onSocketTick(): void {
        this.report();
    }

    onClockUpdated(): void {
        this.applyPendingCommand();
    }

    onTransportCommand(command: TransportCommand): void {
        const room = this.deps.getRoom();
        if (room === undefined) return;
        if (!this.commands.receive(command, room, this.adapter?.snapshot.sessionId)) return;
        if (command.action === "seek") {
            this.adapter?.roomSeekArrived(command.positionSeconds);
        }
        this.cancelScheduledCommand();
        this.applyPendingCommand();
        this.deps.onSyncStateChange();
    }

    bind(adapter: WatchPartyPlaybackAdapter): () => void {
        if (this.adapter !== undefined && this.adapter !== adapter) {
            this.detachAdapter(true);
        }
        const context = this.context;
        if (context === undefined) {
            adapter.stop();
            return () => undefined;
        }
        this.adapter = adapter;
        const room = this.deps.getRoom();
        adapter.canPlayPause = room?.selfCanControlTransport ?? false;
        adapter.canSeek = room?.selfRole === "host";
        adapter.onSnapshot = () => {
            if (this.adapter !== adapter) return;
            this.applyPendingCommand();
            this.deps.onSyncStateChange();
        };
        adapter.onSessionCommitted = () => {
            if (this.adapter !== adapter) return;
            const sessionId = adapter.snapshot.sessionId;
            if (this.applyingCommandId === undefined && this.commands.pending?.sessionId !== undefined && this.commands.pending.sessionId !== sessionId) {
                this.cancelScheduledCommand();
                this.commands.pending = undefined;
            }
            if (this.commands.completed?.sessionId !== undefined && this.commands.completed.sessionId !== sessionId) {
                this.commands.completed = undefined;
            }
            this.attachmentConfirmed = false;
            this.issuedAttachSession = undefined;
            this.stall.reset();
            this.lastAttachAtMs = Number.NEGATIVE_INFINITY;
            adapter.cancelCorrection();
            this.report();
            this.deps.onSyncStateChange();
        };
        adapter.onResyncRequired = () => {
            if (this.adapter !== adapter) return;
            this.resetCommandState();
            this.lastAttachAtMs = Number.NEGATIVE_INFINITY;
            const currentRoom = this.deps.getRoom();
            if (currentRoom !== undefined) {
                const elapsedMs = Math.max(0, this.deps.clock.now() - this.roomReceivedAtMs);
                const position = playbackContextFor(currentRoom, elapsedMs)?.startPosition ?? currentRoom.anchorPositionSeconds;
                adapter.restoreIfNeeded(position);
            }
            this.report();
        };
        adapter.onUserTransport = (action, sourceTime, isPaused) => {
            if (this.adapter !== adapter) return false;
            return this.requestTransport(action, sourceTime, isPaused);
        };
        adapter.onLocalExit = () => {
            if (this.adapter !== adapter) return;
            this.detachAdapter(false);
            this.deps.onLeaveRequested();
        };
        adapter.onFailure = (reason, message) => {
            if (this.adapter !== adapter) return;
            void this.handleFailure(reason, message, context);
        };
        adapter.prepare(context);
        this.report();
        this.deps.onSyncStateChange();

        return () => {
            if (this.adapter === adapter) {
                this.detachAdapter(true);
                this.deps.onSyncStateChange();
            }
        };
    }

    reset(): void {
        const hadContext = this.context !== undefined;
        this.resetEpoch();
        this.attemptedFallbacks.clear();
        this.context = undefined;
        this.detachAdapter(true);
        if (hadContext) this.deps.onContextChange(undefined);
    }

    private resetEpoch(): void {
        this.epoch += 1;
        this.resetCommandState();
        this.stall.reset();
        this.playableSession = undefined;
        this.lastAttachAtMs = Number.NEGATIVE_INFINITY;
        this.lastReadyAtMs = Number.NEGATIVE_INFINITY;
        this.lastReportAtMs = Number.NEGATIVE_INFINITY;
        this.lastLoopSample = undefined;
    }

    private resetCommandState(): void {
        this.cancelScheduledCommand();
        this.applyingCommandId = undefined;
        this.attachmentConfirmed = false;
        this.issuedAttachSession = undefined;
        this.adapter?.releaseHeldSeek();
        this.commands.reset();
        this.lastCommandCompletedAtMs = Number.NEGATIVE_INFINITY;
        this.lastLoopSample = undefined;
    }

    private cancelScheduledCommand(): void {
        this.cancelCommandTimer?.();
        this.cancelCommandTimer = undefined;
        this.scheduledCommandId = undefined;
        this.scheduledCommandDueAtMs = undefined;
    }

    private detachAdapter(stopAdapter: boolean): void {
        const adapter = this.adapter;
        if (adapter === undefined) return;
        this.adapter = undefined;
        delete adapter.onSnapshot;
        delete adapter.onSessionCommitted;
        delete adapter.onResyncRequired;
        delete adapter.onUserTransport;
        delete adapter.onLocalExit;
        delete adapter.onFailure;
        if (stopAdapter) adapter.stop();
    }

    private serverNowMs(): number {
        return this.deps.clock.now() + this.deps.getServerOffsetMs();
    }

    private requestTransport(action: WatchPartyPlaybackAction, sourceTime: number, isPaused: boolean): boolean {
        const room = this.deps.getRoom();
        const adapter = this.adapter;
        if (room === undefined || adapter === undefined || this.deps.getConnection() !== "connected" || !this.attachmentConfirmed) {
            return false;
        }
        const canSeek = room.selfRole === "host";
        if (action.kind === "seek" ? !canSeek : !room.selfCanControlTransport) return false;
        const snapshot = adapter.snapshot;
        if (action.kind !== "seek") {
            const sessionId = snapshot.sessionId;
            if (sessionId === undefined || (!snapshot.isReady && this.playableSession !== sessionId)) {
                return false;
            }
        }
        return this.deps.send({
            type: "transport_request",
            action: action.kind,
            positionSeconds: action.kind === "seek" ? action.positionSeconds : sourceTime,
            isPaused,
        });
    }

    private applyPendingCommand(): void {
        const adapter = this.adapter;
        const room = this.deps.getRoom();
        const context = this.context;
        const pending = this.commands.pending;
        if (
            this.applyingCommandId !== undefined
            || this.deps.getConnection() !== "connected"
            || !this.attachmentConfirmed
            || adapter === undefined
            || !adapter.snapshot.isReady
            || room === undefined
            || context === undefined
            || pending === undefined
            || pending.selectionRevision !== context.selectionRevision
        ) {
            return;
        }
        if (pending.sessionId !== undefined && pending.sessionId !== adapter.snapshot.sessionId) {
            this.cancelScheduledCommand();
            this.commands.pending = undefined;
            return;
        }

        const delayMs = pending.executeAt - this.serverNowMs();
        const desiredDueAtMs = this.deps.clock.now() + Math.max(0, delayMs);
        if (this.cancelCommandTimer !== undefined) {
            if (
                this.scheduledCommandId === pending.commandId
                && this.scheduledCommandDueAtMs !== undefined
                && Math.abs(desiredDueAtMs - this.scheduledCommandDueAtMs) <= 50
            ) {
                return;
            }
            this.cancelScheduledCommand();
        }
        if (delayMs > 0) {
            const epoch = this.epoch;
            this.scheduledCommandId = pending.commandId;
            this.scheduledCommandDueAtMs = desiredDueAtMs;
            this.cancelCommandTimer = this.deps.clock.schedule(() => {
                this.cancelCommandTimer = undefined;
                this.scheduledCommandId = undefined;
                this.scheduledCommandDueAtMs = undefined;
                if (this.epoch === epoch) this.applyPendingCommand();
            }, delayMs);
            return;
        }

        const sessionId = adapter.snapshot.sessionId;
        const epoch = this.epoch;
        this.applyingCommandId = pending.commandId;
        void this.executeCommand(pending, adapter, context, sessionId, epoch);
    }

    private async executeCommand(
        command: TransportCommand,
        adapter: WatchPartyPlaybackAdapter,
        context: WatchPartyPlaybackContext,
        sessionId: string | undefined,
        epoch: number,
    ): Promise<void> {
        const stillActive = (allowReplacedSession: boolean): boolean =>
            this.epoch === epoch
            && this.deps.getConnection() === "connected"
            && this.commands.pending?.commandId === command.commandId
            && samePlaybackContext(this.context, context)
            && this.adapter === adapter
            && adapter.snapshot.sessionId !== undefined
            && (allowReplacedSession || adapter.snapshot.sessionId === sessionId);

        try {
            if (!stillActive(false)) return;
            adapter.roomCommandStarts(command.action === "seek" ? command.positionSeconds : undefined);
            const target = WatchPartyCommandState.projectedPosition(command, this.serverNowMs());
            if (command.playbackState !== "playing") {
                await adapter.apply({ kind: "pause" }, "room");
                if (!stillActive(false)) return;
            }
            const room = this.deps.getRoom();
            const band = seekBand(room?.selfRole === "host");
            const snapshot = adapter.snapshot;
            const step = WatchPartyCommandState.positionStep(
                command,
                snapshot.isPlaying,
                target - snapshot.sourceTime,
                adapter.canReachInPlace(target),
                band,
            );
            const allowSessionReplacement = snapshot.isEnded && step === "room_seek";
            switch (step) {
                case "room_seek":
                    await adapter.apply({ kind: "seek", positionSeconds: target }, "room");
                    break;
                case "correct":
                    await adapter.correct(target, band);
                    break;
                case "realign": {
                    const seekStarted = this.deps.clock.now();
                    const landed = await adapter.apply({ kind: "seek", positionSeconds: target }, "realign");
                    if (!stillActive(false)) return;
                    const ahead = WatchPartyCommandState.realignFollowUp(
                        command,
                        this.serverNowMs(),
                        landed.sourceTime,
                        this.deps.clock.now() - seekStarted,
                    );
                    if (ahead !== undefined && adapter.canReachInPlace(ahead)) {
                        await adapter.apply({ kind: "seek", positionSeconds: ahead }, "realign");
                    }
                    break;
                }
                case "none":
                    break;
            }
            if (!stillActive(allowSessionReplacement)) return;
            await adapter.apply({ kind: command.playbackState === "playing" ? "play" : "pause" }, "room");
            if (!stillActive(allowSessionReplacement)) return;
            this.commands.complete(command.commandId);
            this.lastCommandCompletedAtMs = this.deps.clock.now();
        } catch (error) {
            if (error instanceof WatchPartyPlaybackError && error.reason === "invalidated") return;
            if (this.epoch === epoch && this.adapter === adapter) {
                this.deps.onError({ key: "watchParty.error.waitingForPlayer" });
            }
        } finally {
            if (this.applyingCommandId === command.commandId) {
                this.applyingCommandId = undefined;
            }
            if (this.epoch === epoch && this.adapter === adapter) {
                this.deps.onSyncStateChange();
            }
            if (this.epoch === epoch && this.commands.pending !== undefined && this.commands.pending.commandId !== command.commandId) {
                this.applyPendingCommand();
            }
        }
    }

    private report(): void {
        if (this.deps.getConnection() !== "connected") return;
        const room = this.deps.getRoom();
        const context = this.context;
        const adapter = this.adapter;
        const snapshot = adapter?.snapshot;
        const sessionId = snapshot?.sessionId;
        if (
            room === undefined
            || context === undefined
            || adapter === undefined
            || snapshot === undefined
            || sessionId === undefined
            || !samePlaybackContext(adapter.context, context)
        ) {
            return;
        }

        const nowMs = this.deps.clock.now();
        if (snapshot.isReady) this.playableSession = sessionId;

        if (!this.attachmentConfirmed) {
            if (nowMs - this.lastAttachAtMs >= ATTACH_RETRY_MS) {
                this.lastAttachAtMs = nowMs;
                this.issuedAttachSession = sessionId;
                this.deps.send({ type: "attach_session", sessionId });
            }
            return;
        }

        this.applyPendingCommand();

        if (
            snapshot.isSeeking
            || this.commands.pending !== undefined
            || nowMs - this.lastCommandCompletedAtMs < COMMAND_REPORT_QUIET_MS
            || snapshot.fileId !== context.fileId
        ) {
            this.stall.interrupt(snapshot.isBuffering);
            if (snapshot.isBuffering) adapter.cancelCorrection();
            return;
        }

        if (room.playbackState === "playing" && this.stall.observe(snapshot.isBuffering, nowMs)) {
            this.deps.send({
                type: "buffering",
                sessionId,
                positionSeconds: snapshot.sourceTime,
                isPaused: !snapshot.isPlaying,
            });
        }

        if (snapshot.isBuffering || !snapshot.isReady) {
            adapter.cancelCorrection();
            return;
        }

        this.nudgeTowardRoom(room, snapshot, adapter, nowMs);

        const completed = this.commands.completed;
        const ready = WatchPartyCommandState.canAcknowledge(
            completed,
            room.playbackState,
            snapshot.sourceTime,
            room.selfRole === "host",
        );
        if (ready && WatchPartyCommandState.awaitsReadiness(room) && nowMs - this.lastReadyAtMs >= READY_RETRY_MS) {
            this.lastReadyAtMs = nowMs;
            this.deps.send({
                type: "ready",
                sessionId,
                positionSeconds: snapshot.sourceTime,
                isPaused: !snapshot.isPlaying,
                ...(completed === undefined ? {} : { commandId: completed.commandId }),
            });
        }

        if (ready && nowMs - this.lastReportAtMs >= STATE_REPORT_INTERVAL_MS) {
            this.lastReportAtMs = nowMs;
            this.deps.send({
                type: "state_report",
                sessionId,
                positionSeconds: snapshot.sourceTime,
                isPaused: !snapshot.isPlaying,
                ...(completed === undefined ? {} : { commandId: completed.commandId }),
                isReady: true,
            });
        }
    }

    private nudgeTowardRoom(
        room: Room,
        snapshot: WatchPartyPlaybackSnapshot,
        adapter: WatchPartyPlaybackAdapter,
        nowMs: number,
    ): void {
        const previous = this.lastLoopSample;
        const advancing = previous === undefined
            || (nowMs - previous.atMs) < HELD_CLOCK_INTERVAL_MS
            || (snapshot.sourceTime - previous.sourceTime) >= HELD_CLOCK_ADVANCE_SECONDS;
        if (
            previous === undefined
            || (nowMs - previous.atMs) >= HELD_CLOCK_INTERVAL_MS
            || Math.abs(snapshot.sourceTime - previous.sourceTime) >= HELD_CLOCK_ADVANCE_SECONDS
        ) {
            this.lastLoopSample = { atMs: nowMs, sourceTime: snapshot.sourceTime };
        }

        const step = WatchPartyCommandState.loopStep(
            this.commands.completed,
            room,
            snapshot.isPlaying,
            snapshot.sourceTime,
            this.serverNowMs(),
            nowMs - this.lastCommandCompletedAtMs,
            advancing,
        );
        switch (step.kind) {
            case "reset":
                adapter.cancelCorrection();
                break;
            case "wait":
                break;
            case "nudge":
                adapter.nudge(step.drift);
                break;
        }
    }

    private async handleFailure(reason: string | undefined, message: string, context: WatchPartyPlaybackContext): Promise<void> {
        const room = this.deps.getRoom();
        this.deps.onError(this.deps.isSelectedUnavailable() ? { key: "watchParty.error.titleUnavailable" } : message);
        const key = `${context.selectionRevision}:${context.fileId}`;
        if (
            !this.deps.getSupportsFallback()
            || this.deps.sourceFallback === undefined
            || !isSourceFallbackReason(reason)
            || room === undefined
            || room.roomId !== context.roomId
            || room.selectionRevision !== context.selectionRevision
            || this.attemptedFallbacks.has(key)
        ) {
            return;
        }
        this.attemptedFallbacks.add(key);
        const epoch = this.epoch;
        try {
            const access = await this.deps.sourceFallback(room.roomId, {
                selectionRevision: context.selectionRevision,
                failedFileId: context.fileId,
                reason,
            });
            if (this.epoch !== epoch || !samePlaybackContext(this.context, context)) return;
            this.deps.onFallbackAccess(access);
        } catch {
            // Keep the original playback failure notice when no fallback version exists.
        }
    }
}
