import { decodePlayerChapters } from "./chapters.ts";
import { decodeCatalogSubtitles, decodeSubtitlePreferences } from "./preplaySubtitles.ts";
import { boolean, integer, instant, nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";

const LIVE_MODES = ["scheduled", "live"] as const;
export type LiveTVMode = (typeof LIVE_MODES)[number];

export interface LiveTVCapabilities {
    readonly revision: string;
    readonly state: string;
    readonly allowed: boolean;
    readonly supportedModes: readonly LiveTVMode[];
    readonly homeRows: boolean;
    readonly timeshiftWindowSeconds: number;
    readonly liveStallReports: boolean;
    readonly liveBufferDefaultSeconds: number | undefined;
}

export function decodeLiveCapabilities(value: unknown): LiveTVCapabilities {
    const body = object(value, "tv");
    const supported = body.supported_modes;
    if (!Array.isArray(supported)) throw new WireError("tv.supported_modes", "an array");
    const supportedModes = supported.filter((mode): mode is LiveTVMode => mode === "scheduled" || mode === "live");
    const timeshiftWindowSeconds = integer(body, "timeshift_window_seconds", "tv");
    if (timeshiftWindowSeconds < 0) throw new WireError("tv.timeshift_window_seconds", "a non-negative interval");
    return {
        revision: nonEmptyString(body, "revision", "tv"),
        state: string(body, "state", "tv"),
        allowed: body.allowed === true,
        supportedModes,
        homeRows: boolean(body, "home_rows", "tv"),
        timeshiftWindowSeconds,
        liveStallReports: body.live_stall_reports === undefined ? false : boolean(body, "live_stall_reports", "tv"),
        liveBufferDefaultSeconds: body.live_buffer_default_seconds === undefined ? undefined : integer(body, "live_buffer_default_seconds", "tv"),
    };
}

export function liveAvailable(value: unknown): boolean {
    const body = decodeLiveCapabilities(value);
    return body.state === "available" && body.allowed && body.supportedModes.includes("live");
}

export interface LiveTVChannel {
    readonly id: string;
    readonly number: string | undefined;
    readonly name: string;
    readonly mode: LiveTVMode;
    readonly listed: boolean;
    readonly favorite: boolean;
    readonly callsign: string | undefined;
    readonly contentRating: string | undefined;
    readonly color: string | undefined;
    readonly logoTone: string | undefined;
    readonly logoUrl: string | undefined;
    readonly unplayable: string | undefined;
}

function decodeChannel(value: unknown): LiveTVChannel {
    const body = object(value, "channel");
    const mode = string(body, "mode", "channel");
    if (!LIVE_MODES.includes(mode as LiveTVMode)) throw new WireError("channel.mode", "scheduled or live");
    return {
        id: nonEmptyString(body, "id", "channel"),
        number: optionalString(body, "number", "channel"),
        name: nonEmptyString(body, "name", "channel"),
        mode: mode as LiveTVMode,
        listed: boolean(body, "listed", "channel"),
        favorite: boolean(body, "favorite", "channel"),
        callsign: optionalString(body, "callsign", "channel"),
        contentRating: optionalString(body, "content_rating", "channel"),
        color: optionalString(body, "color", "channel"),
        logoTone: optionalString(body, "logo_tone", "channel"),
        logoUrl: optionalString(body, "logo_url", "channel"),
        unplayable: optionalString(body, "unplayable", "channel"),
    };
}

interface PageInfo { readonly hasMore: boolean; readonly nextCursor: string | undefined; }
function pageInfo(value: unknown): PageInfo | undefined {
    if (value === undefined) return undefined;
    const body = object(value, "page");
    const hasMore = boolean(body, "has_more", "page");
    return { hasMore, nextCursor: hasMore ? nonEmptyString(body, "next_cursor", "page") : undefined };
}

export interface LiveTVChannelPage {
    readonly items: readonly LiveTVChannel[];
    readonly lineupRevision: string;
    readonly page: PageInfo | undefined;
    readonly offset: number;
    readonly total: number;
}

export function decodeLiveTVChannelPage(value: unknown): LiveTVChannelPage {
    const body = object(value, "channels");
    if (!Array.isArray(body.items)) throw new WireError("channels.items", "an array");
    const position = body.position === undefined ? undefined : object(body.position, "position");
    return {
        items: body.items.map(decodeChannel),
        lineupRevision: nonEmptyString(body, "lineup_revision", "channels"),
        page: pageInfo(body.page),
        offset: position === undefined ? 0 : integer(position, "offset", "position"),
        total: position === undefined ? 0 : integer(position, "total", "position"),
    };
}

export interface LiveTVProgram {
    readonly id: string;
    readonly channelId: string;
    readonly startAt: number;
    readonly endAt: number;
    readonly title: string;
    readonly subtitle: string | undefined;
    readonly seasonNumber: number | undefined;
    readonly episodeNumber: number | undefined;
    readonly year: number | undefined;
    readonly rating: string | undefined;
    readonly categories: readonly string[];
    readonly mediaItemId: string | undefined;
    readonly listing: string | undefined;
    readonly imageUrl: string | undefined;
    readonly isLive: boolean;
    readonly isNew: boolean;
    readonly isPremiere: boolean;
}

function stringArray(obj: Record<string, unknown>, key: string, path: string): readonly string[] {
    const value = obj[key];
    if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new WireError(`${path}.${key}`, "an array of strings");
    return value;
}

function optionalInteger(obj: Record<string, unknown>, key: string, path: string): number | undefined {
    return obj[key] === undefined ? undefined : integer(obj, key, path);
}

function decodeProgram(value: unknown): LiveTVProgram {
    const body = object(value, "program");
    return {
        id: nonEmptyString(body, "id", "program"),
        channelId: nonEmptyString(body, "channel_id", "program"),
        startAt: instant(body, "start_at", "program"),
        endAt: instant(body, "end_at", "program"),
        title: nonEmptyString(body, "title", "program"),
        subtitle: optionalString(body, "subtitle", "program"),
        seasonNumber: optionalInteger(body, "season_number", "program"),
        episodeNumber: optionalInteger(body, "episode_number", "program"),
        year: optionalInteger(body, "year", "program"),
        rating: optionalString(body, "rating", "program"),
        categories: stringArray(body, "categories", "program"),
        mediaItemId: optionalString(body, "media_item_id", "program"),
        listing: optionalString(body, "listing", "program"),
        imageUrl: optionalString(body, "image_url", "program"),
        isLive: boolean(body, "is_live", "program"),
        isNew: boolean(body, "is_new", "program"),
        isPremiere: body.is_premiere === true,
    };
}

export interface LiveTVOnNowProgram {
    readonly program: LiveTVProgram;
    readonly summary: {
        readonly mediaItemId: string;
        readonly type: string;
        readonly title: string;
        readonly seriesTitle: string | undefined;
        readonly seasonNumber: number | undefined;
        readonly episodeNumber: number | undefined;
        readonly year: number | undefined;
        readonly genres: readonly string[];
        readonly contentRating: string | undefined;
        readonly overview: string | undefined;
        readonly posterUrl: string | undefined;
        readonly backdropUrl: string | undefined;
    } | undefined;
}

function decodeOnNowProgram(value: unknown): LiveTVOnNowProgram {
    const body = object(value, "on_now_program");
    const rawSummary = body.summary === undefined ? undefined : object(body.summary, "summary");
    return {
        program: decodeProgram(body.program),
        summary: rawSummary === undefined ? undefined : {
            mediaItemId: nonEmptyString(rawSummary, "media_item_id", "summary"),
            type: nonEmptyString(rawSummary, "type", "summary"),
            title: string(rawSummary, "title", "summary"),
            seriesTitle: optionalString(rawSummary, "series_title", "summary"),
            seasonNumber: optionalInteger(rawSummary, "season_number", "summary"),
            episodeNumber: optionalInteger(rawSummary, "episode_number", "summary"),
            year: optionalInteger(rawSummary, "year", "summary"),
            contentRating: optionalString(rawSummary, "content_rating", "summary"),
            overview: optionalString(rawSummary, "overview", "summary"),
            genres: stringArray(rawSummary, "genres", "summary"),
            posterUrl: optionalString(rawSummary, "poster_url", "summary"),
            backdropUrl: optionalString(rawSummary, "backdrop_url", "summary"),
        },
    };
}

export interface LiveTVOnNowItem {
    readonly channel: LiveTVChannel;
    readonly now: LiveTVOnNowProgram | undefined;
    readonly next: LiveTVOnNowProgram | undefined;
    readonly upcoming: readonly LiveTVOnNowProgram[] | undefined;
    readonly reason: string | undefined;
}

function decodeOnNowItem(value: unknown): LiveTVOnNowItem {
    const body = object(value, "on_now_item");
    const upcoming = body.upcoming;
    if (upcoming !== undefined && !Array.isArray(upcoming)) throw new WireError("on_now_item.upcoming", "an array");
    return {
        channel: decodeChannel(body.channel),
        now: body.now === undefined ? undefined : decodeOnNowProgram(body.now),
        next: body.next === undefined ? undefined : decodeOnNowProgram(body.next),
        upcoming: upcoming?.map(decodeOnNowProgram),
        reason: optionalString(body, "reason", "on_now_item"),
    };
}

export interface LiveTVOnNowPage {
    readonly items: readonly LiveTVOnNowItem[];
    readonly lineupRevision: string;
    readonly page: PageInfo | undefined;
    readonly serverTime: number;
    readonly timezone: string;
    readonly utcOffsetSeconds: number | undefined;
    readonly offset: number;
    readonly total: number;
}

export function decodeLiveTVOnNowPage(value: unknown): LiveTVOnNowPage {
    const body = object(value, "on_now");
    if (!Array.isArray(body.items)) throw new WireError("on_now.items", "an array");
    const position = body.position === undefined ? undefined : object(body.position, "position");
    return {
        items: body.items.map(decodeOnNowItem),
        lineupRevision: nonEmptyString(body, "lineup_revision", "on_now"),
        page: pageInfo(body.page),
        serverTime: instant(body, "server_time", "on_now"),
        timezone: nonEmptyString(body, "timezone", "on_now"),
        utcOffsetSeconds: Array.isArray(body.utc_offsets) && body.utc_offsets.length
            ? optionalInteger(object(body.utc_offsets[0], "utc_offset"), "utc_offset_seconds", "utc_offset") : undefined,
        offset: position === undefined ? 0 : integer(position, "offset", "position"),
        total: position === undefined ? 0 : integer(position, "total", "position"),
    };
}

// PlaybackSessionBridge.playerMetadata and initialProtocolV3SubtitleIntent use the
// same /watch file. The tune names a schedule slot and may lack episode details.
export function decodeChannelFile(value: unknown, contentId: string, fileId: string, audioId: string | undefined) {
    const preferences = decodeSubtitlePreferences(value, contentId, fileId, audioId);
    const body = object(value, "watch");
    const version = Array.isArray(body.versions) && body.versions.find(row => object(row, "version").file_id === fileId);
    const subtitleTracks = decodeCatalogSubtitles(version, "watch.version");
    const episode = body.type === "episode" ? {
        title: nonEmptyString(body, "title", "watch"),
        seriesTitle: optionalString(body, "series_title", "watch"),
        seasonNumber: optionalInteger(body, "season_number", "watch"),
        episodeNumber: optionalInteger(body, "episode_number", "watch"),
        episodeLabels: optionalString(body, "episode_labels", "watch"),
        airDate: optionalString(body, "air_date", "watch"),
    } : undefined;
    let chapters;
    try { chapters = decodePlayerChapters(value, fileId); }
    catch { /* A bad chapter must not discard the file's subtitle preferences. */ }
    return { fileId, preferences, subtitleTracks, episode, chapters };
}

export type ChannelFile = ReturnType<typeof decodeChannelFile>;

export type LiveTVTune =
    | { readonly status: "on_air"; readonly mode: "scheduled"; readonly serverTime: number; readonly lineupRevision: string; readonly fileId: string; readonly mediaItemId: string; readonly startPositionSeconds: number; readonly slotEndAt: number; readonly program: LiveTVProgram; }
    | { readonly status: "session_required"; readonly mode: "live"; readonly serverTime: number; readonly lineupRevision: string; readonly program: LiveTVProgram | undefined; }
    | { readonly status: "unavailable"; readonly mode: LiveTVMode; readonly serverTime: number; readonly lineupRevision: string; readonly reason: string; readonly retryAfterSeconds: number | undefined; };

export function decodeLiveTVTune(value: unknown, channel: string): LiveTVTune {
    const body = object(value, "tune");
    const status = string(body, "status", "tune");
    const mode = string(body, "mode", "tune");
    if (!LIVE_MODES.includes(mode as LiveTVMode)) throw new WireError("tune.mode", "scheduled or live");
    const common = { serverTime: instant(body, "server_time", "tune"), lineupRevision: nonEmptyString(body, "lineup_revision", "tune") };
    const program = body.program === undefined ? undefined : decodeProgram(body.program);
    if (program && program.channelId !== channel) throw new WireError("tune.program.channel_id", "the tuned channel");
    if (status === "on_air" && mode === "scheduled" && program) {
        const fileId = nonEmptyString(body, "file_id", "tune");
        if (!/^[1-9][0-9]*$/.test(fileId)) throw new WireError("tune.file_id", "a positive file id");
        const startPositionSeconds = body.start_position_seconds;
        if (typeof startPositionSeconds !== "number" || !Number.isFinite(startPositionSeconds) || startPositionSeconds < 0) throw new WireError("tune.start_position_seconds", "a non-negative number");
        return { status, mode, ...common, fileId, mediaItemId: nonEmptyString(body, "media_item_id", "tune"), startPositionSeconds, slotEndAt: instant(body, "slot_end_at", "tune"), program };
    }
    if (status === "session_required" && mode === "live") return { status, mode, ...common, program };
    if (status === "unavailable") return { status, mode: mode as LiveTVMode, ...common, reason: nonEmptyString(body, "reason", "tune"), retryAfterSeconds: body.retry_after_seconds === undefined ? undefined : integer(body, "retry_after_seconds", "tune") };
    throw new WireError("tune.status", "a valid tune result");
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
