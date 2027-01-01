// Active-session remote playback control over Silo's `/api/v2` WebSocket (`silo.playback-control.v2`).
// Checks profile-scoped control capabilities, mints single-use session-bound tickets with `installation_id`,
// sends `hello` capabilities, deduplicates incoming commands by `command_id`, replies with `ack` and `result`,
// honors close codes 4001-4004 and HTTP 410/503 Retry-After, and fences every step on active Profile Authority.

import { type Clock, sleep, systemClock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { playbackControlOperations } from "../api/playbackControlOperations.ts";
import {
    decodePlaybackControlFrame,
    encodePlaybackControlAck,
    encodePlaybackControlHello,
    encodePlaybackControlResult,
    PLAYBACK_CONTROL_CLOSE_ACCESS_CHANGED,
    PLAYBACK_CONTROL_CLOSE_CREDENTIAL_INVALID,
    PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED,
    PLAYBACK_CONTROL_SOCKET_PROTOCOL,
    playbackControlSocketHandshake,
    SUPPORTED_PLAYBACK_CONTROL_COMMANDS,
    type ChapterPictureEvent,
    type PlaybackControlCommand,
    type PlaybackControlCommandName,
    type PlaybackControlTicket,
} from "../contracts/v2/playbackControl.ts";
import { type NativeSession, SessionError } from "../session/session.ts";
import { browserSocket, type RoomSocketFactory, type RoomWebSocket } from "../ui/watchPartySocket.ts";

export type PlaybackControlSession = Pick<
    NativeSession,
    "call" | "http" | "activeProfile" | "authorityGeneration" | "onAuthorityChange"
>;

export interface PlaybackControlTarget {
    readonly sessionId: string;
    readonly installationId: string | undefined;
}

export type PlaybackControlCommandResult =
    | { readonly status: "completed"; readonly afterResult?: () => void }
    | { readonly status: "rejected"; readonly error?: string };

export interface PlaybackControlSocketOptions {
    readonly session: PlaybackControlSession;
    readonly client: { readonly name: string; readonly version: string };
    readonly onChapterPicture?: (event: ChapterPictureEvent) => void;
    readonly onCommand: (command: PlaybackControlCommand) => PlaybackControlCommandResult | Promise<PlaybackControlCommandResult>;
    readonly onSessionEnded?: (reason: "paused_timeout", error: ApiError) => void;
    readonly clock?: Clock;
    readonly socket?: RoomSocketFactory;
    readonly commands?: readonly PlaybackControlCommandName[];
}

type SocketOutcome = "aborted" | "access_changed" | "credential_invalid" | "lifetime_ended" | "terminated" | "retryable";
type CapabilityState = "unknown" | "available" | "unavailable";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_HANDSHAKE_TIMEOUT_MS = 15_000;
const STABLE_CONNECTION_MS = 30_000;
const SEEN_COMMAND_LIMIT = 256;
/** Browsers reject close codes outside 1000 and 3000..4999 with InvalidAccessError. */
const NORMAL_CLOSURE = 1000;
const CAPABILITY_UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 405, 501]);

function backoffDelayMs(failures: number): number {
    return Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** Math.min(failures - 1, 5));
}

function retryAfterDelayMs(error: unknown): number {
    const seconds = error instanceof ApiError || error instanceof SessionError
        ? error.retryAfterSeconds
        : undefined;
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
}

function isAuthorityError(error: unknown): boolean {
    if (error instanceof SessionError) return error.reason !== "unavailable";
    return error instanceof ApiError && error.status === 401;
}

function frameText(data: unknown): string {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
    return "";
}

class CancelledWait extends Error {}

export class PlaybackControlSocket {
    private readonly session: PlaybackControlSession;
    private readonly client: { readonly name: string; readonly version: string };
    private readonly onChapterPicture: PlaybackControlSocketOptions["onChapterPicture"];
    private readonly onCommand: PlaybackControlSocketOptions["onCommand"];
    private readonly onSessionEnded: PlaybackControlSocketOptions["onSessionEnded"];
    private readonly clock: Clock;
    private readonly socketFactory: RoomSocketFactory;
    private readonly commands: readonly PlaybackControlCommandName[];
    private readonly stopAuthority: () => void;

    private target: PlaybackControlTarget | undefined;
    private visible = true;
    private stopped = false;
    private sessionTerminated = false;
    private capability: CapabilityState = "unknown";
    private capabilityGeneration = -1;
    private attachEpoch = 0;
    private readonly inFlightCommands = new Set<string>();
    private readonly seenCommands = new Set<string>();

    private runController: AbortController | undefined;
    private closeActiveSocket: ((pendingError?: string) => void) | undefined;

    constructor(options: PlaybackControlSocketOptions) {
        this.session = options.session;
        this.client = options.client;
        this.onChapterPicture = options.onChapterPicture;
        this.onCommand = options.onCommand;
        this.onSessionEnded = options.onSessionEnded;
        this.clock = options.clock ?? systemClock;
        this.socketFactory = options.socket ?? browserSocket;
        this.commands = options.commands ?? SUPPORTED_PLAYBACK_CONTROL_COMMANDS;
        this.stopAuthority = this.session.onAuthorityChange(() => {
            this.capability = "unknown";
            this.capabilityGeneration = -1;
            this.target = undefined;
            this.sessionTerminated = false;
            this.resetCommandState();
            this.teardownConnection();
        });
    }

    /** Binds the control lane to an active playback session, replacing any previous session cleanly. */
    attach(target: PlaybackControlTarget): void {
        if (this.stopped) return;
        if (
            this.target !== undefined &&
            this.target.sessionId === target.sessionId &&
            this.target.installationId === target.installationId
        ) {
            this.syncConnection();
            return;
        }
        this.teardownConnection();
        this.target = target;
        this.sessionTerminated = false;
        this.resetCommandState();
        if (this.capability === "unavailable") {
            this.capability = "unknown";
            this.capabilityGeneration = -1;
        }
        this.syncConnection();
    }

    /** Detaches from the current playback session and closes any open socket or timer. */
    detach(pendingError?: string): void {
        this.target = undefined;
        this.sessionTerminated = false;
        this.teardownConnection(pendingError);
        this.resetCommandState();
    }

    /** Suspends the control socket while the app is hidden and reconnects when visible again. */
    setVisible(visible: boolean): void {
        if (this.stopped || this.visible === visible) return;
        this.visible = visible;
        if (!visible) {
            this.teardownConnection("playback_suspended");
            return;
        }
        this.syncConnection();
    }

    /** Permanent teardown when the owning PlaybackController is destroyed. */
    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        this.target = undefined;
        this.sessionTerminated = true;
        this.stopAuthority();
        this.teardownConnection();
        this.resetCommandState();
    }

    private resetCommandState(): void {
        this.attachEpoch += 1;
        this.inFlightCommands.clear();
        this.seenCommands.clear();
    }

    private shouldConnect(): boolean {
        return !this.stopped
            && this.visible
            && !this.sessionTerminated
            && this.target !== undefined
            && this.session.activeProfile !== undefined;
    }

    private syncConnection(): void {
        if (this.shouldConnect()) {
            if (this.runController === undefined) {
                const controller = new AbortController();
                this.runController = controller;
                void this.runLoop(controller);
            }
            return;
        }
        this.teardownConnection();
    }

    private teardownConnection(pendingError?: string): void {
        this.closeActiveSocket?.(pendingError);
        this.closeActiveSocket = undefined;
        this.runController?.abort();
        this.runController = undefined;
    }

    private isCurrent(generation: number, profileId: string, sessionId: string, controller: AbortController): boolean {
        return !this.stopped
            && !controller.signal.aborted
            && this.runController === controller
            && this.session.authorityGeneration === generation
            && this.session.activeProfile?.id === profileId
            && this.target?.sessionId === sessionId;
    }

    private rememberCommand(commandId: string): boolean {
        if (this.seenCommands.has(commandId)) return false;
        this.seenCommands.add(commandId);
        if (this.seenCommands.size > SEEN_COMMAND_LIMIT) {
            const oldest = this.seenCommands.values().next().value;
            if (oldest !== undefined) this.seenCommands.delete(oldest);
        }
        return true;
    }

    private async ensureCapabilities(
        generation: number,
        profileId: string,
        sessionId: string,
        controller: AbortController,
    ): Promise<
        | { readonly status: "available" | "unavailable" | "aborted" }
        | { readonly status: "retryable"; readonly retryAfterMs: number }
    > {
        if (this.capabilityGeneration === generation && this.capability !== "unknown") {
            return { status: this.capability };
        }
        try {
            const capabilities = await this.session.call({
                ...playbackControlOperations.playbackControlCapabilities(),
                profileScoped: true,
                signal: controller.signal,
            });
            if (!this.isCurrent(generation, profileId, sessionId, controller)) return { status: "aborted" };
            const supported = capabilities.available
                && capabilities.allowed
                && (capabilities.protocol === undefined || capabilities.protocol === "" || capabilities.protocol === PLAYBACK_CONTROL_SOCKET_PROTOCOL);
            this.capabilityGeneration = generation;
            this.capability = supported ? "available" : "unavailable";
            return { status: this.capability };
        } catch (error) {
            if (!this.isCurrent(generation, profileId, sessionId, controller)) return { status: "aborted" };
            if (
                error instanceof SessionError && error.reason !== "unavailable"
                || (error instanceof ApiError && error.status !== undefined && CAPABILITY_UNSUPPORTED_STATUSES.has(error.status))
            ) {
                this.capabilityGeneration = generation;
                this.capability = "unavailable";
                return { status: "unavailable" };
            }
            return { status: "retryable", retryAfterMs: retryAfterDelayMs(error) };
        }
    }

    private async runLoop(controller: AbortController): Promise<void> {
        const signal = controller.signal;
        let failures = 0;

        while (!signal.aborted && this.runController === controller && this.shouldConnect()) {
            const target = this.target;
            const profileId = this.session.activeProfile?.id;
            if (target === undefined || profileId === undefined) break;
            const generation = this.session.authorityGeneration;

            const cap = await this.ensureCapabilities(generation, profileId, target.sessionId, controller);
            if (cap.status === "aborted" || cap.status === "unavailable") break;
            if (cap.status === "retryable") {
                failures++;
                const waitMs = Math.max(backoffDelayMs(failures), cap.retryAfterMs);
                if (!await this.waitBackoff(waitMs, signal, controller)) break;
                continue;
            }

            let ticket: PlaybackControlTicket;
            try {
                ticket = await this.session.call({
                    ...playbackControlOperations.playbackControlTicket(target.sessionId, target.installationId),
                    profileScoped: true,
                    signal,
                });
            } catch (error) {
                if (!this.isCurrent(generation, profileId, target.sessionId, controller)) break;
                if (error instanceof ApiError && error.status === 410) {
                    this.sessionTerminated = true;
                    if (error.problemId === "playback_session_paused_timeout") {
                        this.onSessionEnded?.("paused_timeout", error);
                    }
                    break;
                }
                if (isAuthorityError(error)) {
                    this.sessionTerminated = true;
                    break;
                }
                failures++;
                const waitMs = Math.max(backoffDelayMs(failures), retryAfterDelayMs(error));
                if (!await this.waitBackoff(waitMs, signal, controller)) break;
                continue;
            }

            if (!this.isCurrent(generation, profileId, target.sessionId, controller)) break;

            const outcome = await this.attachSocket(target.sessionId, ticket, generation, profileId, controller, () => {
                failures = 0;
            });
            if (signal.aborted || this.runController !== controller || outcome === "aborted") break;
            if (outcome === "credential_invalid" || outcome === "terminated" || this.sessionTerminated) {
                this.sessionTerminated = true;
                break;
            }
            if (outcome === "access_changed" || outcome === "lifetime_ended") {
                if (outcome === "access_changed") {
                    this.capability = "unknown";
                    this.capabilityGeneration = -1;
                }
                failures = 0;
                continue;
            }
            failures++;
            if (!await this.waitBackoff(backoffDelayMs(failures), signal, controller)) break;
        }

        if (this.runController === controller) {
            this.runController = undefined;
        }
    }

    private async waitBackoff(ms: number, signal: AbortSignal, controller: AbortController): Promise<boolean> {
        try {
            await sleep(this.clock, ms, signal, () => new CancelledWait());
            return !signal.aborted && this.runController === controller && this.shouldConnect();
        } catch {
            return false;
        }
    }

    private attachSocket(
        sessionId: string,
        ticket: PlaybackControlTicket,
        generation: number,
        profileId: string,
        controller: AbortController,
        onConnected: () => void,
    ): Promise<SocketOutcome> {
        let handshake: { readonly url: string; readonly protocols: readonly [string, string] };
        try {
            handshake = playbackControlSocketHandshake(this.session.http.base.apiRoot, sessionId, ticket);
        } catch {
            return Promise.resolve("retryable");
        }

        return new Promise<SocketOutcome>((resolve) => {
            let ws: RoomWebSocket;
            try {
                ws = this.socketFactory(handshake.url, [...handshake.protocols]);
            } catch {
                resolve("retryable");
                return;
            }
            ws.binaryType = "arraybuffer";

            let settled = false;
            let lifetimeClosed = false;
            let cancelHandshake: (() => void) | undefined;
            let cancelLifetime: (() => void) | undefined;
            let cancelStable: (() => void) | undefined;
            const pendingCommands = new Set<string>();
            const attachEpoch = this.attachEpoch;

            const cleanup = (): void => {
                ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
                cancelHandshake?.();
                cancelHandshake = undefined;
                cancelLifetime?.();
                cancelLifetime = undefined;
                cancelStable?.();
                cancelStable = undefined;
                if (this.closeActiveSocket === abortClose) {
                    this.closeActiveSocket = undefined;
                }
                controller.signal.removeEventListener("abort", onSignalAbort);
            };

            const finish = (outcome: SocketOutcome): void => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(outcome);
            };

            const safeClose = (reason?: string): void => {
                try {
                    ws.close(NORMAL_CLOSURE, reason);
                } catch {
                    // Best-effort close on torn or closing socket state.
                }
            };

            const safeSend = (payload: string): boolean => {
                if (settled) return false;
                try {
                    ws.send(payload);
                    return true;
                } catch {
                    return false;
                }
            };

            const abortClose = (pendingError?: string): void => {
                if (pendingError !== undefined && pendingCommands.size > 0) {
                    for (const commandId of pendingCommands) {
                        safeSend(encodePlaybackControlResult(sessionId, commandId, "rejected", pendingError));
                        if (this.attachEpoch === attachEpoch) {
                            this.inFlightCommands.delete(commandId);
                            this.rememberCommand(commandId);
                        }
                    }
                    pendingCommands.clear();
                }
                finish("aborted");
                safeClose();
            };

            const onSignalAbort = (): void => abortClose();
            this.closeActiveSocket = abortClose;
            controller.signal.addEventListener("abort", onSignalAbort, { once: true });

            const handshakeTimeoutMs = Math.min(ticket.expiresIn * 1000, MAX_HANDSHAKE_TIMEOUT_MS);
            cancelHandshake = this.clock.schedule(() => {
                cancelHandshake = undefined;
                finish("retryable");
                safeClose("handshake_timeout");
            }, handshakeTimeoutMs);

            ws.onopen = () => {
                cancelHandshake?.();
                cancelHandshake = undefined;
                if (settled || !this.isCurrent(generation, profileId, sessionId, controller)) {
                    abortClose();
                    return;
                }
                if (ws.protocol !== PLAYBACK_CONTROL_SOCKET_PROTOCOL) {
                    finish("retryable");
                    safeClose("protocol_error");
                    return;
                }
                cancelStable = this.clock.schedule(() => {
                    cancelStable = undefined;
                    onConnected();
                }, STABLE_CONNECTION_MS);
                cancelLifetime = this.clock.schedule(() => {
                    lifetimeClosed = true;
                    finish("lifetime_ended");
                    safeClose("lifetime_ended");
                }, ticket.maxConnectionSeconds * 1000);
                if (!safeSend(encodePlaybackControlHello(sessionId, this.client.name, this.client.version, this.commands))) {
                    finish("retryable");
                    safeClose();
                }
            };

            ws.onmessage = (event) => {
                if (settled || !this.isCurrent(generation, profileId, sessionId, controller)) {
                    abortClose();
                    return;
                }
                const frame = decodePlaybackControlFrame(frameText(event.data));
                if (frame.type === "ignored" || frame.sessionId !== sessionId) return;
                if (frame.type === "chapter_thumbnail_ready") {
                    this.onChapterPicture?.(frame);
                    return;
                }
                if (this.inFlightCommands.has(frame.commandId) || this.seenCommands.has(frame.commandId)) return;

                if (frame.name === "terminate" && frame.issuedByKind === "admin") {
                    this.sessionTerminated = true;
                }
                this.inFlightCommands.add(frame.commandId);
                pendingCommands.add(frame.commandId);
                safeSend(encodePlaybackControlAck(sessionId, frame.commandId));

                let dispatched = false;
                void Promise.resolve()
                    .then(() => {
                        if (settled || !this.isCurrent(generation, profileId, sessionId, controller)) {
                            return { status: "rejected" as const, error: "command_aborted" };
                        }
                        dispatched = true;
                        return this.onCommand(frame);
                    })
                    .then(
                        (result) => {
                            const activePending = pendingCommands.delete(frame.commandId);
                            if (this.attachEpoch === attachEpoch) {
                                this.inFlightCommands.delete(frame.commandId);
                                if (dispatched) this.rememberCommand(frame.commandId);
                            }
                            if (!activePending) return;
                            if (result.status === "completed") {
                                safeSend(encodePlaybackControlResult(sessionId, frame.commandId, "completed"));
                                if (this.isCurrent(generation, profileId, sessionId, controller)) {
                                    result.afterResult?.();
                                }
                                return;
                            }
                            safeSend(encodePlaybackControlResult(sessionId, frame.commandId, "rejected", result.error));
                        },
                        () => {
                            const activePending = pendingCommands.delete(frame.commandId);
                            if (this.attachEpoch === attachEpoch) {
                                this.inFlightCommands.delete(frame.commandId);
                                if (dispatched) this.rememberCommand(frame.commandId);
                            }
                            if (!activePending) return;
                            safeSend(encodePlaybackControlResult(sessionId, frame.commandId, "rejected", "command_failed"));
                        },
                    );
            };

            ws.onclose = (event) => {
                if (settled) return;
                if (!this.isCurrent(generation, profileId, sessionId, controller)) {
                    finish("aborted");
                    return;
                }
                if (this.sessionTerminated) {
                    finish("terminated");
                    return;
                }
                if (lifetimeClosed || event.code === PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED) {
                    finish("lifetime_ended");
                    return;
                }
                if (event.code === PLAYBACK_CONTROL_CLOSE_ACCESS_CHANGED) {
                    finish("access_changed");
                    return;
                }
                if (event.code === PLAYBACK_CONTROL_CLOSE_CREDENTIAL_INVALID) {
                    finish("credential_invalid");
                    return;
                }
                finish("retryable");
            };
        });
    }
}
