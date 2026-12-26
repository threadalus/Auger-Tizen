// Pure Watch Party playback sync state machine and constants ported from silo-apple
// WatchPartyState.swift and WatchPartyPlaybackAdapter.swift (tvOS mode: correctsByRate = false).
// No DOM, AVPlay, or UI coupling. All timestamps in this module are epoch milliseconds unless named `Seconds`.

import type { Room, RoomPlaybackState, TransportCommand } from "../contracts/v2/watchTogether.ts";

import {
    DEADBAND_SECONDS,
    HELD_SEEK_MATCH_SECONDS,
    HOST_SEEK_SECONDS,
    IN_PLACE_MAX_INTERVAL_MS,
    IN_PLACE_MAX_LEAD_SECONDS,
    IN_PLACE_MIN_INTERVAL_MS,
    IN_PLACE_SEEK_SECONDS,
    RELOAD_LANDING_WINDOW_SECONDS,
    RELOAD_MAX_INTERVAL_MS,
    RELOAD_MAX_LEAD_SECONDS,
    RELOAD_MIN_INTERVAL_MS,
    RELOAD_STALE_AFTER_MS,
    STALL_GRACE_MS,
    STOPPED_SEEK_SECONDS,
} from "./watchPartyTiming.ts";

export {
    DEADBAND_SECONDS,
    HELD_SEEK_MATCH_SECONDS,
    HOST_SEEK_SECONDS,
    IN_PLACE_MAX_INTERVAL_MS,
    IN_PLACE_MAX_LEAD_SECONDS,
    IN_PLACE_MIN_INTERVAL_MS,
    IN_PLACE_SEEK_SECONDS,
    RELOAD_LANDING_WINDOW_SECONDS,
    RELOAD_MAX_INTERVAL_MS,
    RELOAD_MAX_LEAD_SECONDS,
    RELOAD_MIN_INTERVAL_MS,
    RELOAD_STALE_AFTER_MS,
    STALL_GRACE_MS,
    STOPPED_SEEK_SECONDS,
} from "./watchPartyTiming.ts";

export const CORRECTS_BY_RATE = false;
export const SETTLE_SECONDS = 0.1;
export const HARD_SEEK_SECONDS = 5;

export const NUDGE_SETTLE_MS = 1000;
export const HELD_CLOCK_INTERVAL_MS = 400;
export const HELD_CLOCK_ADVANCE_SECONDS = 0.1;

export const GUEST_SEEK_ACK_TOLERANCE_SECONDS = 5;
export const HOST_SEEK_ACK_TOLERANCE_SECONDS = 15;
export const HELD_SEEK_TIMEOUT_MS = 5000;

export const ATTACH_RETRY_MS = 1500;
export const COMMAND_REPORT_QUIET_MS = 250;
export const READY_RETRY_MS = 500;
export const STATE_REPORT_INTERVAL_MS = 1500;
export const SEEN_COMMAND_LIMIT = 64;

export const NATURAL_END_SECONDS = 8;
export const NATURAL_END_FRACTION = 0.985;
export const ROOM_SEEK_SETTLE_TIMEOUT_MS = 30000;
export const ROOM_SEEK_POLL_MS = 50;

const POSITIVE_FILE_ID = /^[1-9][0-9]*$/;

export interface WatchPartyPlaybackContext {
    readonly roomId: string;
    readonly selectionRevision: number;
    readonly contentId: string;
    readonly fileId: string;
    readonly libraryId?: string;
    readonly startPosition: number;
}

export function samePlaybackContext(
    left: WatchPartyPlaybackContext | undefined,
    right: WatchPartyPlaybackContext | undefined,
): boolean {
    if (left === right) return true;
    if (left === undefined || right === undefined) return false;
    return left.roomId === right.roomId
        && left.selectionRevision === right.selectionRevision
        && left.contentId === right.contentId
        && left.fileId === right.fileId
        && left.libraryId === right.libraryId;
}

/** Derives the active playback context when the room is playing a known content & positive integer file selection. */
export function playbackContextFor(room: Room, elapsedSinceSnapshotMs = 0): WatchPartyPlaybackContext | undefined {
    if (room.phase !== "playing" || room.selectedContentId === undefined || room.selectedFileId === undefined
        || !POSITIVE_FILE_ID.test(room.selectedFileId)) {
        return undefined;
    }
    const elapsedSeconds = !room.isPaused && room.playbackState === "playing" && Number.isFinite(elapsedSinceSnapshotMs)
        ? Math.max(0, elapsedSinceSnapshotMs / 1000)
        : 0;
    return {
        roomId: room.roomId,
        selectionRevision: room.selectionRevision,
        contentId: room.selectedContentId,
        fileId: room.selectedFileId,
        ...(room.selectedLibraryId === undefined ? {} : { libraryId: room.selectedLibraryId }),
        startPosition: Math.max(0, room.anchorPositionSeconds + elapsedSeconds),
    };
}

export type WatchPartyPlaybackAction =
    | { readonly kind: "play" }
    | { readonly kind: "pause" }
    | { readonly kind: "seek"; readonly positionSeconds: number };

export function isActionPermitted(action: WatchPartyPlaybackAction, canPlayPause: boolean, canSeek: boolean): boolean {
    return action.kind === "seek" ? canSeek : canPlayPause;
}

export type WatchPartyRequestOutcome = "solo" | "sent" | "dropped";

export type WatchPartySeekOrigin = "room" | "realign" | "correction_load";

export interface WatchPartyPlaybackSnapshot {
    readonly sessionId: string | undefined;
    readonly fileId: string | undefined;
    readonly sourceTime: number;
    readonly duration: number;
    readonly isPlaying: boolean;
    readonly isBuffering: boolean;
    readonly isReady: boolean;
    readonly isSeeking: boolean;
    readonly isEnded: boolean;
}

export const EMPTY_WATCH_PARTY_SNAPSHOT: WatchPartyPlaybackSnapshot = {
    sessionId: undefined,
    fileId: undefined,
    sourceTime: 0,
    duration: 0,
    isPlaying: false,
    isBuffering: false,
    isReady: false,
    isSeeking: false,
    isEnded: false,
};

export type WatchPartyPlaybackErrorReason = "invalidated" | "not_ready";

export class WatchPartyPlaybackError extends Error {
    readonly reason: WatchPartyPlaybackErrorReason;

    constructor(reason: WatchPartyPlaybackErrorReason) {
        super(`Watch Party playback error: ${reason}`);
        this.name = "WatchPartyPlaybackError";
        this.reason = reason;
    }
}

export function seekBand(isHost: boolean): number {
    return isHost ? HOST_SEEK_SECONDS : HARD_SEEK_SECONDS;
}

export function seeksForDrift(drift: number, band = HARD_SEEK_SECONDS): boolean {
    return Number.isFinite(drift) && Math.abs(drift) > band;
}

export function seeksWhileStopped(drift: number, reachableInPlace: boolean, band = HARD_SEEK_SECONDS): boolean {
    if (!Number.isFinite(drift)) return false;
    return Math.abs(drift) > band || (reachableInPlace && Math.abs(drift) > STOPPED_SEEK_SECONDS);
}

export function targetBuffered(
    target: number,
    local: number,
    locallySeekable: boolean,
    forwardBuffer: number | undefined,
): boolean {
    if (!locallySeekable) return false;
    if (target <= local || forwardBuffer === undefined || !Number.isFinite(forwardBuffer)) return true;
    return target <= local + Math.max(0, forwardBuffer);
}

/** True when playback stopped significantly before the end of the stream and should remount paused rather than park as EOF. */
export function isBeforeNaturalEnd(position: number, duration: number): boolean {
    if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return false;
    return position < duration * NATURAL_END_FRACTION && duration - position > NATURAL_END_SECONDS;
}

export type LoopStep =
    | { readonly kind: "reset" }
    | { readonly kind: "wait" }
    | { readonly kind: "nudge"; readonly drift: number };

export type PositionStep = "room_seek" | "correct" | "realign" | "none";

export class WatchPartyCommandState {
    pending: TransportCommand | undefined;
    completed: TransportCommand | undefined;
    private newestIssuedAtMs = Number.NEGATIVE_INFINITY;
    private seen: string[] = [];

    receive(command: TransportCommand, room: Room, sessionId: string | undefined): boolean {
        if (room.phase !== "playing" || command.selectionRevision !== room.selectionRevision) return false;
        if (command.sessionId !== undefined && command.sessionId !== sessionId) return false;
        if (command.commandId === "" || this.seen.includes(command.commandId)) return false;
        if (!Number.isFinite(command.positionSeconds) || command.positionSeconds < 0) return false;
        if (command.issuedAt < this.newestIssuedAtMs) return false;
        if (command.action !== "play" && command.action !== "pause" && command.action !== "seek") return false;
        if (command.playbackState !== "waiting" && command.playbackState !== "paused" && command.playbackState !== "playing") return false;

        this.newestIssuedAtMs = command.issuedAt;
        this.seen.push(command.commandId);
        if (this.seen.length > SEEN_COMMAND_LIMIT) this.seen.shift();
        this.pending = command;
        return true;
    }

    complete(commandId: string): void {
        if (this.pending?.commandId !== commandId) return;
        this.completed = this.pending;
        this.pending = undefined;
    }

    reset(): void {
        this.pending = undefined;
        this.completed = undefined;
        this.newestIssuedAtMs = Number.NEGATIVE_INFINITY;
        this.seen = [];
    }

    static projectedPosition(command: TransportCommand, serverNowMs: number): number {
        return command.positionSeconds + (command.playbackState === "playing" ? Math.max(0, (serverNowMs - command.executeAt) / 1000) : 0);
    }

    static positionStep(
        command: TransportCommand,
        memberPlaying: boolean,
        drift: number,
        reachableInPlace: boolean,
        band: number,
    ): PositionStep {
        if (command.action === "seek") return "room_seek";
        if (command.playbackState === "playing" && memberPlaying) return "correct";
        return seeksWhileStopped(drift, reachableInPlace, band) ? "realign" : "none";
    }

    static realignFollowUp(
        command: TransportCommand,
        serverNowMs: number,
        sourceTime: number,
        seekTookMs: number,
    ): number | undefined {
        if (command.playbackState !== "playing" || !Number.isFinite(sourceTime) || !Number.isFinite(seekTookMs)) return undefined;
        const roomPos = WatchPartyCommandState.projectedPosition(command, serverNowMs);
        if (Math.abs(roomPos - sourceTime) <= DEADBAND_SECONDS) return undefined;
        return roomPos + Math.min(IN_PLACE_MAX_LEAD_SECONDS, Math.max(0, seekTookMs / 1000));
    }

    static loopStep(
        reference: TransportCommand | undefined,
        room: Room,
        memberPlaying: boolean,
        sourceTime: number,
        serverNowMs: number,
        sinceCompletedMs: number,
        playheadAdvancing = true,
    ): LoopStep {
        if (reference === undefined || reference.playbackState !== "playing"
            || reference.selectionRevision !== room.selectionRevision
            || room.phase !== "playing" || room.playbackState !== "playing" || room.isPaused || !memberPlaying) {
            return { kind: "reset" };
        }
        if (sinceCompletedMs < NUDGE_SETTLE_MS || !playheadAdvancing) return { kind: "wait" };
        return { kind: "nudge", drift: WatchPartyCommandState.projectedPosition(reference, serverNowMs) - sourceTime };
    }

    static canAcknowledge(
        completed: TransportCommand | undefined,
        roomPlaybackState: RoomPlaybackState,
        sourceTime: number,
        isHost: boolean,
    ): boolean {
        if (completed === undefined || !Number.isFinite(sourceTime) || sourceTime < 0) return false;
        if (roomPlaybackState !== "waiting" || completed.action !== "seek") return true;
        const tolerance = isHost ? HOST_SEEK_ACK_TOLERANCE_SECONDS : GUEST_SEEK_ACK_TOLERANCE_SECONDS;
        return Math.abs(sourceTime - completed.positionSeconds) <= tolerance;
    }

    static awaitsReadiness(room: Room): boolean {
        const self = room.members.find(member => member.isSelf);
        if (self?.isReady === true) return false;
        if (room.playbackState === "waiting") return true;
        return room.phase === "playing" && (room.playbackState === "playing" || room.playbackState === "paused")
            && (room.selfIgnoreWait || self?.isBuffering === true);
    }
}
