// Silo /api/v2 realtime events socket contract (`silo.events.v2`): single-use ticket minting,
// WebSocket handshake construction, and defensive server frame decoding for Home and Live.
// Contract source: silo-server `866af59946dee43e8f793e206049f7a622ea8056` (`internal/apiv2/events_socket.go`,
// `internal/api/handlers/events_socket_v2.go`, `internal/events/types.go`).

import { integer, nonEmptyString, object, string, WireError } from "./wire.ts";

export const EVENTS_SOCKET_PROTOCOL = "silo.events.v2";
export const EVENTS_TICKET_PREFIX = "silo.ticket.";
export const HOME_EVENTS_CHANNELS = ["user_state", "catalog"] as const;

export const EVENTS_CLOSE_ACCESS_CHANGED = 4001;
export const EVENTS_CLOSE_CREDENTIAL_INVALID = 4002;
export const EVENTS_CLOSE_LIFETIME_ENDED = 4003;
export const EVENTS_CLOSE_AUTHORITY_UNAVAILABLE = 4004;

const BROWSE_EVENTS_CHANNELS = [...HOME_EVENTS_CHANNELS, "tv"] as const;
export type EventsChannel = (typeof BROWSE_EVENTS_CHANNELS)[number];

/** The socket acknowledges the subset this Profile may actually subscribe to. */
export function decodeEventsChannels(value: unknown): readonly EventsChannel[] {
    const path = "events_capabilities";
    const body = object(value, path);
    if (string(body, "state", path) !== "available" || body.allowed === false) return [];
    const channels = body.channels;
    if (!Array.isArray(channels)) throw new WireError(path + ".channels", "an array");
    const limit = integer(body, "max_requested_channels", path);
    return BROWSE_EVENTS_CHANNELS.filter(channel => channels.includes(channel)).slice(0, Math.max(0, limit));
}

export interface EventsSocketTicket {
    readonly ticket: string;
    readonly expiresIn: number;
    readonly maxConnectionSeconds: number;
    readonly protocol: typeof EVENTS_SOCKET_PROTOCOL;
}

export type EventsServerMessage =
    | { readonly type: "hello"; readonly requiredAction: string | undefined }
    | { readonly type: "subscribed"; readonly channels: readonly string[] }
    | {
        readonly type: "user_state_changed";
        readonly profileId: string;
        readonly contentId?: string;
        readonly seriesId?: string;
        readonly change?: string;
        readonly playbackStopped?: boolean;
    }
    | {
        readonly type: "catalog_changed";
        readonly event: string;
        readonly contentId?: string;
        readonly seriesId?: string;
    }
    | { readonly type: "access_changed" }
    | { readonly type: "tv_session_ended"; readonly sessionId: string; readonly reason: string; readonly profileId?: string }
    | { readonly type: "tv_snapshot" | "tv_changed"; readonly profileId?: string }
    | { readonly type: "ignored" };

const TICKET_CHARACTERS = /^[A-Za-z0-9_-]+$/;
const MIN_TICKET_TTL_SECONDS = 1;
const MAX_TICKET_TTL_SECONDS = 30;
const MIN_CONNECTION_SECONDS = 1;
const MAX_CONNECTION_SECONDS = 300;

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

/** Decodes a single-use `POST /api/v2/events/ws-ticket` response. */
export function decodeEventsSocketTicket(value: unknown): EventsSocketTicket {
    const path = "events_socket_ticket";
    const body = object(value, path);
    if (string(body, "protocol", path) !== EVENTS_SOCKET_PROTOCOL) {
        throw new WireError(`${path}.protocol`, EVENTS_SOCKET_PROTOCOL);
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
    return { ticket, expiresIn, maxConnectionSeconds, protocol: EVENTS_SOCKET_PROTOCOL };
}

/**
 * Builds the `ws:`/`wss:` endpoint and `[silo.events.v2, silo.ticket.<ticket>]` subprotocol tuple
 * from the session's `apiRoot` (`<base>/api/v2`). Tickets are never placed in the URL.
 */
export function eventsSocketHandshake(
    apiRoot: string,
    ticket: EventsSocketTicket,
    channels: readonly EventsChannel[] = HOME_EVENTS_CHANNELS,
): { readonly url: string; readonly protocols: readonly [string, string] } {
    const root = new URL(apiRoot);
    if (root.protocol !== "https:" && root.protocol !== "http:") {
        throw new RangeError("Events sockets require an http(s) server");
    }
    if (root.host === "" || root.username !== "" || root.password !== "" || root.search !== "" || root.hash !== "") {
        throw new RangeError("Invalid API root for events socket");
    }
    if (ticket.protocol !== EVENTS_SOCKET_PROTOCOL || !TICKET_CHARACTERS.test(ticket.ticket)) {
        throw new RangeError("Invalid events socket ticket");
    }
    if (channels.length === 0) {
        throw new RangeError("At least one events channel is required");
    }
    const scheme = root.protocol === "https:" ? "wss:" : "ws:";
    const basePath = root.pathname.replace(/\/+$/, "");
    return {
        url: `${scheme}//${root.host}${basePath}/events/ws?channels=${channels.join(",")}`,
        protocols: [EVENTS_SOCKET_PROTOCOL, `${EVENTS_TICKET_PREFIX}${ticket.ticket}`],
    };
}

/** Encodes a `subscribe` frame for the requested events channels. */
export function encodeEventsSubscribe(channels: readonly EventsChannel[] = HOME_EVENTS_CHANNELS): string {
    return JSON.stringify({ type: "subscribe", channels: [...channels] });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Defensively parses and decodes one `silo.events.v2` text frame.
 * Never throws on malformed JSON, missing fields, or unknown frame/event types.
 */
export function decodeEventsServerFrame(raw: string): EventsServerMessage {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { type: "ignored" };
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
        return { type: "ignored" };
    }
    if (parsed.type === "event" && parsed.event === "tv.session_ended") {
        if (parsed.channel !== "tv" || !isRecord(parsed.data)) return { type: "ignored" };
        const { session_id: sessionId, reason, profile_id: profileId = parsed.profile_id } = parsed.data;
        if (parsed.profile_id !== undefined && parsed.profile_id !== profileId) return { type: "ignored" };
        if (typeof sessionId !== "string" || !sessionId.trim() || typeof reason !== "string" || !reason.trim()
            || (profileId !== undefined && (typeof profileId !== "string" || !profileId.trim()))) return { type: "ignored" };
        return { type: "tv_session_ended", sessionId, reason, ...(profileId === undefined ? {} : { profileId }) };
    }
    if (parsed.channel === "tv" && (parsed.type === "snapshot" ||
        (parsed.type === "event" && (parsed.event === "tv.guide_changed" || parsed.event === "tv.collections_changed")))) {
        // silo-server/docs/realtime-api.md at 44e2fde2 treats a null lineup as a change.
        const data = parsed.data;
        if (data !== null && (!isRecord(data) || typeof data.lineup_revision !== "string" || !data.lineup_revision)) {
            return { type: "ignored" };
        }
        const profileId = data?.profile_id;
        if (profileId !== undefined && (typeof profileId !== "string" || !profileId)) return { type: "ignored" };
        return {
            type: parsed.type === "snapshot" ? "tv_snapshot" : "tv_changed",
            ...(profileId === undefined ? {} : { profileId }),
        };
    }
    switch (parsed.type) {
        case "hello":
            return {
                type: "hello",
                requiredAction: typeof parsed.required_action === "string" ? parsed.required_action : undefined,
            };
        case "subscribed":
            return {
                type: "subscribed",
                channels: Array.isArray(parsed.channels)
                    ? parsed.channels.filter((channel): channel is string => typeof channel === "string")
                    : [],
            };
        case "access_changed":
            return { type: "access_changed" };
        case "event":
            return decodeChannelEvent(parsed);
        default:
            return { type: "ignored" };
    }
}

function decodeChannelEvent(frame: Record<string, unknown>): EventsServerMessage {
    if (frame.channel === "user_state") {
        if (frame.event !== "user_state.changed" || !isRecord(frame.data)) {
            return { type: "ignored" };
        }
        const profileId = frame.data.profile_id;
        if (typeof profileId !== "string" || profileId === "") {
            return { type: "ignored" };
        }
        return {
            type: "user_state_changed",
            profileId,
            ...(typeof frame.data.content_id === "string" && frame.data.content_id !== "" ? { contentId: frame.data.content_id } : {}),
            ...(typeof frame.data.series_id === "string" && frame.data.series_id !== "" ? { seriesId: frame.data.series_id } : {}),
            ...(typeof frame.data.change === "string" ? { change: frame.data.change } : {}),
            ...(typeof frame.data.playback_stopped === "boolean" ? { playbackStopped: frame.data.playback_stopped } : {}),
        };
    }
    if (frame.channel === "catalog") {
        const data = isRecord(frame.data) ? frame.data : undefined;
        const contentId = typeof data?.content_id === "string" && data.content_id !== "" ? data.content_id : undefined;
        const seriesId = typeof data?.series_id === "string" && data.series_id !== "" ? data.series_id : undefined;
        return {
            type: "catalog_changed",
            event: typeof frame.event === "string" ? frame.event : "",
            ...(contentId === undefined ? {} : { contentId }),
            ...(seriesId === undefined ? {} : { seriesId }),
        };
    }
    return { type: "ignored" };
}
