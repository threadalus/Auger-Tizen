import { isPermittedUrl, type ServerBase } from "../api/serverUrl.ts";
import type { PlaybackPlan } from "../contracts/v2/playback.ts";

/** A transcode playlist whose path carries the signed stream reference, below the server's own path prefix. */
const PATH_REFERENCED_HLS = /^(?:\/api\/v2)?\/playback\/transcode\/[^/]+\/st\/[^/]+\/master\.m3u8$/;

export interface StreamUrl {
    /** The plan's URL, byte for byte, made absolute. */
    readonly published: string;
    /** Whether the account token must be added to its query. */
    readonly needsToken: boolean;
}

/** Where the plan's stream is, or undefined when its URL is malformed or not permitted. */
export function streamUrl(plan: PlaybackPlan, base: ServerBase): StreamUrl | undefined {
    // Root-relative URLs are on the API origin, below any path prefix the server sits behind.
    const published = plan.streamUrl.charAt(0) === "/" ? base.baseUrl + plan.streamUrl : plan.streamUrl;
    let media: URL;
    try {
        media = new URL(published);
    } catch {
        return undefined;
    }
    if (!isPermittedUrl(media, base.baseUrl)) return undefined;
    return { published, needsToken: media.origin === base.origin && !isPathReferencedHls(plan, media, base) };
}

/** The server copies a playlist request's query onto every segment, and a long title then needs `#EXT-X-DEFINE`, which AVPlay cannot read (#314). */
function isPathReferencedHls(plan: PlaybackPlan, media: URL, base: ServerBase): boolean {
    if (plan.delivery !== "server_remux_hls" && plan.delivery !== "server_transcode_hls" && plan.streamProtocol !== "hls") return false;
    const prefix = new URL(base.baseUrl).pathname.replace(/\/$/, "");
    return media.pathname.startsWith(prefix) && PATH_REFERENCED_HLS.test(media.pathname.slice(prefix.length));
}

/**
 * Adds the media credential to the query, before any fragment, so the HTTP request carries it.
 * The published URL stays byte-for-byte otherwise: reserializing would re-encode the signed `st`.
 */
export function withMediaToken(published: string, token: string): string {
    const hash = published.indexOf("#");
    const head = hash === -1 ? published : published.slice(0, hash);
    const fragment = hash === -1 ? "" : published.slice(hash);
    return `${head}${head.indexOf("?") === -1 ? "?" : "&"}token=${encodeURIComponent(token)}${fragment}`;
}

/** Whether the plan's timeline lets AVPlay seek to `seconds` locally, without the server reanchoring. */
export function seekableAt(plan: PlaybackPlan, seconds: number): boolean {
    const timeline = plan.timeline;
    return timeline.canSeekAnywhere &&
        seconds >= timeline.timelineOffsetSeconds &&
        (timeline.seekWindowStartSeconds === undefined || seconds >= timeline.seekWindowStartSeconds) &&
        (timeline.seekWindowEndSeconds === undefined || seconds <= timeline.seekWindowEndSeconds);
}
