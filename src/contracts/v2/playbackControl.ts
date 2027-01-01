// Silo /api/v2 playback control socket contract (`silo.playback-control.v2`): capabilities,
// single-use session-bound ticket minting, WebSocket handshake construction, client frames
// (`hello`, `ack`, `result`), and defensive server command decoding.
// Contract source: silo-server `internal/apiv2/playback_control_socket.go`,
// `internal/api/handlers/playback_control_socket_v2.go`, `internal/api/handlers/socket_close.go`,
// `internal/playback/realtime.go`.

import { chapterPicture } from "./chapters.ts";
import { boolean, integer, nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";

export const PLAYBACK_CONTROL_SOCKET_PROTOCOL = "silo.playback-control.v2";
export const PLAYBACK_CONTROL_TICKET_PREFIX = "silo.ticket.";

export const PLAYBACK_CONTROL_CLOSE_ACCESS_CHANGED = 4001;
export const PLAYBACK_CONTROL_CLOSE_CREDENTIAL_INVALID = 4002;
export const PLAYBACK_CONTROL_CLOSE_LIFETIME_ENDED = 4003;
export const PLAYBACK_CONTROL_CLOSE_AUTHORITY_UNAVAILABLE = 4004;

export const SUPPORTED_PLAYBACK_CONTROL_COMMANDS = [
    "pause",
    "unpause",
    "play_pause",
    "seek",
    "stop",
    "terminate",
    "display_message",
    "server_restarting",
    "server_shutting_down",
] as const;

export type PlaybackControlCommandName = (typeof SUPPORTED_PLAYBACK_CONTROL_COMMANDS)[number];

export interface PlaybackControlCapabilities {
    readonly available: boolean;
    readonly allowed: boolean;
    readonly protocol: string | undefined;
    readonly state: string | undefined;
}

export interface PlaybackControlTicket {
    readonly ticket: string;
    readonly expiresIn: number;
    readonly maxConnectionSeconds: number;
    readonly protocol: typeof PLAYBACK_CONTROL_SOCKET_PROTOCOL;
}

export interface PlaybackControlCommand {
    readonly type: "command";
    readonly commandId: string;
    readonly sessionId: string;
    readonly name: string;
    readonly reason: string | undefined;
    readonly issuedByKind: string | undefined;
    readonly deadlineMs: number | undefined;
    readonly payload: Readonly<Record<string, unknown>>;
}

// silo-server 6df18e8a, internal/playback/realtime.go:132-146,258-276.
export interface ChapterPictureEvent {
    readonly type: "chapter_thumbnail_ready";
    readonly sessionId: string;
    readonly fileId: string;
    readonly index: number;
    readonly thumbnailUrl: string;
    readonly thumbnailThumbhash: string | undefined;
}

export type PlaybackControlServerFrame = PlaybackControlCommand | ChapterPictureEvent | { readonly type: "ignored" };

const TICKET_CHARACTERS = /^[A-Za-z0-9_-]+$/;
const MIN_TICKET_TTL_SECONDS = 1;
const MAX_TICKET_TTL_SECONDS = 30;
const MIN_CONNECTION_SECONDS = 1;
const MAX_CONNECTION_SECONDS = 86_400;

function boundedInteger(
    obj: ReturnType<typeof object>,
    key: string,
    path: string,
    min: number,
    max: number,
): number {
    const value = integer(obj, key, path);
    if (value < min || value > max) {
        throw new WireError(`${path}.${key}`, `an integer between ${min} and ${max}`);
    }
    return value;
}

/** Decodes `GET /api/v2/playback/sessions/control/capabilities`. */
export function decodePlaybackControlCapabilities(value: unknown): PlaybackControlCapabilities {
    const path = "playback_control_capabilities";
    const body = object(value, path);
    const available = boolean(body, "available", path);
    const allowed = body.allowed === undefined ? available : boolean(body, "allowed", path);
    const protocol = optionalString(body, "protocol", path);
    const state = optionalString(body, "state", path);
    return { available, allowed, protocol, state };
}

/** Decodes a single-use `POST /api/v2/playback/sessions/{session_id}/control/ws-ticket` response. */
export function decodePlaybackControlTicket(value: unknown): PlaybackControlTicket {
    const path = "playback_control_ticket";
    const body = object(value, path);
    if (string(body, "protocol", path) !== PLAYBACK_CONTROL_SOCKET_PROTOCOL) {
        throw new WireError(`${path}.protocol`, PLAYBACK_CONTROL_SOCKET_PROTOCOL);
    }
    const ticket = nonEmptyString(body, "ticket", path);
    if (!TICKET_CHARACTERS.test(ticket)) {
        throw new WireError(`${path}.ticket`, "a subprotocol-safe ticket");
    }
    const expiresIn = boundedInteger(body, "expires_in", path, MIN_TICKET_TTL_SECONDS, MAX_TICKET_TTL_SECONDS);
    const maxConnectionSeconds = boundedInteger(
        body,
        "max_connection_seconds",
        path,
        MIN_CONNECTION_SECONDS,
        MAX_CONNECTION_SECONDS,
    );
    return { ticket, expiresIn, maxConnectionSeconds, protocol: PLAYBACK_CONTROL_SOCKET_PROTOCOL };
}

/**
 * Builds the `ws:`/`wss:` endpoint and `[silo.playback-control.v2, silo.ticket.<ticket>]` subprotocol
 * tuple from the session's `apiRoot` (`<base>/api/v2`). Credentials never appear in the URL.
 */
export function playbackControlSocketHandshake(
    apiRoot: string,
    sessionId: string,
    ticket: PlaybackControlTicket,
): { readonly url: string; readonly protocols: readonly [string, string] } {
    const root = new URL(apiRoot);
    if (root.protocol !== "https:" && root.protocol !== "http:") {
        throw new RangeError("Playback control sockets require an http(s) server");
    }
    if (root.host === "" || root.username !== "" || root.password !== "" || root.search !== "" || root.hash !== "") {
        throw new RangeError("Invalid API root for playback control socket");
    }
    if (sessionId.trim() === "") {
        throw new RangeError("Playback session id is required");
    }
    if (ticket.protocol !== PLAYBACK_CONTROL_SOCKET_PROTOCOL || !TICKET_CHARACTERS.test(ticket.ticket)) {
        throw new RangeError("Invalid playback control ticket");
    }
    const scheme = root.protocol === "https:" ? "wss:" : "ws:";
    const basePath = root.pathname.replace(/\/+$/, "");
    return {
        url: `${scheme}//${root.host}${basePath}/playback/sessions/${encodeURIComponent(sessionId)}/control/ws`,
        protocols: [PLAYBACK_CONTROL_SOCKET_PROTOCOL, `${PLAYBACK_CONTROL_TICKET_PREFIX}${ticket.ticket}`],
    };
}

/** Encodes the client `hello` envelope advertising supported commands. */
export function encodePlaybackControlHello(
    sessionId: string,
    clientName: string,
    clientVersion: string,
    commands: readonly PlaybackControlCommandName[] = SUPPORTED_PLAYBACK_CONTROL_COMMANDS,
): string {
    return JSON.stringify({
        type: "hello",
        session_id: sessionId,
        client: { name: clientName, version: clientVersion },
        capabilities: { commands: [...commands] },
    });
}

/** Encodes a client `ack` frame confirming receipt of one command. */
export function encodePlaybackControlAck(sessionId: string, commandId: string): string {
    return JSON.stringify({
        type: "ack",
        command_id: commandId,
        session_id: sessionId,
        status: "accepted",
    });
}

/** Encodes a client `result` frame reporting command completion or rejection. */
export function encodePlaybackControlResult(
    sessionId: string,
    commandId: string,
    status: "completed" | "rejected",
    error?: string,
): string {
    return JSON.stringify({
        type: "result",
        command_id: commandId,
        session_id: sessionId,
        status,
        ...(error === undefined || error === "" ? {} : { error }),
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Defensively parses one `silo.playback-control.v2` server text frame.
 * Never throws on malformed JSON, unknown message types, or missing fields.
 */
export function decodePlaybackControlFrame(raw: string): PlaybackControlServerFrame {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { type: "ignored" };
    }
    if (isRecord(parsed) && parsed.type === "event" && parsed.name === "chapter_thumbnail_ready" && isRecord(parsed.payload)) {
        const { session_id, file_id, chapter_index, thumbnail_url, thumbnail_thumbhash } = parsed.payload;
        const thumbnailUrl = chapterPicture(thumbnail_url);
        if (typeof session_id === "string" && session_id && session_id === parsed.session_id && thumbnailUrl
            && typeof file_id === "number" && Number.isSafeInteger(file_id) && file_id > 0
            && typeof chapter_index === "number" && Number.isSafeInteger(chapter_index) && chapter_index >= 0
            && (thumbnail_thumbhash === undefined || typeof thumbnail_thumbhash === "string")) {
            return { type: "chapter_thumbnail_ready", sessionId: session_id, fileId: String(file_id), index: chapter_index, thumbnailUrl, thumbnailThumbhash: thumbnail_thumbhash };
        }
    }
    if (!isRecord(parsed) || parsed.type !== "command") {
        return { type: "ignored" };
    }
    if (
        typeof parsed.command_id !== "string" || parsed.command_id === "" ||
        typeof parsed.session_id !== "string" || parsed.session_id === "" ||
        typeof parsed.name !== "string" || parsed.name === ""
    ) {
        return { type: "ignored" };
    }
    const payload = isRecord(parsed.payload) ? parsed.payload : {};
    const issuedBy = isRecord(parsed.issued_by) && typeof parsed.issued_by.kind === "string" && parsed.issued_by.kind !== ""
        ? parsed.issued_by.kind
        : undefined;
    const reason = typeof parsed.reason === "string" && parsed.reason.trim() !== ""
        ? parsed.reason
        : undefined;
    const deadlineMs = typeof parsed.deadline_ms === "number" && Number.isFinite(parsed.deadline_ms) && parsed.deadline_ms > 0
        ? parsed.deadline_ms
        : undefined;
    return {
        type: "command",
        commandId: parsed.command_id,
        sessionId: parsed.session_id,
        name: parsed.name,
        reason,
        issuedByKind: issuedBy,
        deadlineMs,
        payload,
    };
}

/** Reads a finite non-negative seek target from `position`, `position_seconds`, or `seconds`. */
export function readSeekPosition(payload: Readonly<Record<string, unknown>>): number | undefined {
    for (const key of ["position", "position_seconds", "seconds"] as const) {
        const value = payload[key];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
            return value;
        }
    }
    return undefined;
}

/** Reads optional non-empty `title` and `message` strings from a command payload. */
export function readNoticePayload(
    payload: Readonly<Record<string, unknown>>,
): { readonly title: string | undefined; readonly message: string | undefined } {
    const read = (key: "title" | "message"): string | undefined => {
        const value = payload[key];
        if (typeof value !== "string") return undefined;
        return value.trim() === "" ? undefined : value;
    };
    return { title: read("title"), message: read("message") };
}
