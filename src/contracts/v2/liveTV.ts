import { boolean, integer, nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";

export function liveAvailable(value: unknown): boolean {
    const body = object(value, "tv");
    if (!Array.isArray(body.supported_modes)) throw new WireError("tv.supported_modes", "an array");
    return string(body, "state", "tv") === "available" && boolean(body, "allowed", "tv") && body.supported_modes.includes("live");
}

export interface LivePage {
    readonly channelId: string | undefined;
    readonly nextCursor: string | undefined;
}

export function decodeLivePage(value: unknown): LivePage {
    const body = object(value, "channels");
    if (!Array.isArray(body.items)) throw new WireError("channels.items", "an array");
    const page = body.page === undefined ? undefined : object(body.page, "page");
    const nextCursor = page && boolean(page, "has_more", "page") ? nonEmptyString(page, "next_cursor", "page") : undefined;
    for (const item of body.items) {
        const channel = object(item, "channel");
        if (channel.mode === "live" && channel.listed === true && channel.unplayable === undefined) {
            return { channelId: nonEmptyString(channel, "id", "channel"), nextCursor };
        }
    }
    return { channelId: undefined, nextCursor };
}

export interface LiveRefusal {
    readonly type: string;
    readonly code?: string | undefined;
    readonly retryAfterSeconds?: number | undefined;
}

function codec(value: string | undefined): string | undefined {
    return value && /^[a-z0-9_.-]{1,32}$/i.test(value) ? value : undefined;
}

function outputFormat(value: unknown) {
    const playback = object(value, "playback");
    const video = object(playback.video, "video");
    const audio = object(playback.audio, "audio");
    return {
        video: codec(string(video, "codec", "video")),
        width: video.width === undefined ? undefined : integer(video, "width", "video"),
        height: video.height === undefined ? undefined : integer(video, "height", "video"),
        audio: codec(optionalString(audio, "codec", "audio")),
    };
}

export interface LiveSession {
    readonly id: string;
    readonly channelId: string;
    readonly state: "starting" | "ready" | "reconnecting" | "ended";
    readonly heartbeatSeconds: number;
    readonly pauseLimitMs: number;
    readonly format: ReturnType<typeof outputFormat> | undefined;
    readonly endReason: string | undefined;
    readonly refusal: LiveRefusal | undefined;
    readonly playlist: (baseUrl: string) => string | undefined;
}

export function decodeLiveSession(value: unknown): LiveSession {
    const body = object(value, "session");
    const state = string(body, "state", "session");
    if (body.mode !== "live" || (state !== "starting" && state !== "ready" && state !== "reconnecting" && state !== "ended")) throw new WireError("session.state", "a live session");
    const heartbeatSeconds = integer(body, "heartbeat_interval_seconds", "session");
    if (heartbeatSeconds < 1) throw new WireError("session.heartbeat_interval_seconds", "a positive interval");
    const windowSeconds = integer(body, "timeshift_window_seconds", "session");
    const refusal = body.refusal === undefined ? undefined : object(body.refusal, "refusal");
    // Keep the grant out of serialized state. Only a single opaque path segment belongs to delivery.
    const path = string(body, "master_url", "session");
    return {
        id: nonEmptyString(body, "id", "session"),
        channelId: nonEmptyString(body, "channel_id", "session"),
        state,
        heartbeatSeconds,
        pauseLimitMs: (windowSeconds > 0 ? windowSeconds : 1800) * 1000,
        format: body.playback === undefined ? undefined : outputFormat(body.playback),
        endReason: optionalString(body, "end_reason", "session"),
        refusal: refusal && {
            type: nonEmptyString(refusal, "type", "refusal"),
            code: optionalString(refusal, "code", "refusal"),
            retryAfterSeconds: refusal.retry_after_seconds === undefined ? undefined : integer(refusal, "retry_after_seconds", "refusal"),
        },
        playlist: base => state === "ready" && /^\/api\/v2\/tv\/live\/s\/[\w.~-]+\/master\.m3u8$/.test(path) && !path.includes("/./") && !path.includes("..") ? base + path : undefined,
    };
}
