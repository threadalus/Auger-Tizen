// Watch Companion for a video that is playing or that a title page would play: what the server offers, the recaps as stored,
// the lines just said, and the one request that can spend its AI budget. silo-server/docs/playback-api.md at 51e73a17, as silo-apple ba1fe4df
// APIv2Client+WatchCompanion.swift calls it.
import {
    decodeWatchCompanion,
    decodeWatchCompanionCapability,
    decodeWatchCompanionEarlier,
    decodeWatchDialogueLines,
    decodeWatchRecapReceipt,
    type WatchCompanionCapability,
    type WatchCompanionRead,
    type WatchDialogueLines,
    type WatchEarlierPage,
    type WatchRecapReceipt,
} from "../contracts/v2/watchCompanion.ts";
import type { AuthorizedSpec } from "../session/session.ts";

interface PlayingFile { readonly contentId: string; readonly fileId: string }

export type RecapRequest = PlayingFile & { readonly appLanguage: string } & (
    | { readonly playbackAttemptId: string; readonly kind: "previously" | "last_season" }
    /** So far names the position the server accepted, in whole seconds. */
    | { readonly playbackAttemptId: string; readonly kind: "so_far"; readonly atSeconds: number }
    /** A title page has no playback, so the server takes the profile's resume point and refuses any other. */
    | { readonly playbackAttemptId?: undefined; readonly kind: "previously" | "last_season" | "so_far" }
);

/** `original` leaves a translated recap in the language it was written in. */
export type CompanionRequest = PlayingFile & { readonly appLanguage: string; readonly open?: "last_season"; readonly original?: boolean } & (
    | { readonly titlePage?: undefined; readonly atSeconds?: number }
    | { readonly titlePage: true; readonly atSeconds?: undefined }
);

function path({ contentId, fileId }: PlayingFile, suffix: string, query: readonly (readonly [string, string | number | undefined])[] = []): `/${string}` {
    if (contentId.trim() === "" || contentId === "." || contentId === ".." || /[\u0000-\u001f\u007f\\]/.test(contentId)) throw new RangeError("Content id is not a valid path segment");
    if (fileId.trim() === "") throw new RangeError("File id is blank");
    const values = query.flatMap(([key, value]) => value === undefined ? [] : [`${key}=${encodeURIComponent(value)}`]);
    return `/watch/${encodeURIComponent(contentId)}/${suffix}${values.length === 0 ? "" : `?${values.join("&")}`}`;
}

function position(seconds: number, least = 0): number {
    if (!Number.isInteger(seconds) || seconds < least || seconds > 1_000_000) throw new RangeError("Seconds are outside contract bounds");
    return seconds;
}

export const watchCompanionOperations = {
    capability: (): AuthorizedSpec<WatchCompanionCapability> => ({ method: "GET", path: "/capabilities/watch-companion", retry: "safe", profileScoped: true, decode: decodeWatchCompanionCapability }),

    /** Where the recaps of a file stand. It starts and spends nothing. `atSeconds` adds So far, and `open` Last season's text. */
    companion: (request: CompanionRequest): AuthorizedSpec<WatchCompanionRead> => ({
        method: "GET", retry: "safe", profileScoped: true, decode: decodeWatchCompanion,
        path: path(request, "companion", [
            ["file_id", request.fileId], ["title_page", request.titlePage && "true"], ["open", request.open],
            ["at", request.atSeconds === undefined ? undefined : position(request.atSeconds, 120)], ["app_language", request.appLanguage], ["original", request.original ? "true" : undefined],
        ]),
    }),

    /** The episodes before the ones Previously on covers, newest first, a page at a time, or with `recapped` the ones it covers. */
    earlier: (request: PlayingFile & { readonly cursor?: string; readonly recapped?: { readonly appLanguage: string; readonly original?: boolean } }): AuthorizedSpec<WatchEarlierPage> => ({
        method: "GET", retry: "safe", profileScoped: true, decode: decodeWatchCompanionEarlier,
        path: path(request, "companion/earlier", [
            ["file_id", request.fileId], ["cursor", request.cursor], ["recapped", request.recapped && "true"], ["app_language", request.recapped?.appLanguage], ["original", request.recapped?.original ? "true" : undefined],
        ]),
    }),

    /** The lines that ended in the 30 seconds before `atSeconds`. */
    dialogueLines: (request: PlayingFile & { readonly atSeconds: number; readonly language?: string }): AuthorizedSpec<WatchDialogueLines> => ({
        method: "GET", retry: "safe", profileScoped: true, decode: decodeWatchDialogueLines,
        path: path(request, "dialogue/lines", [["file_id", request.fileId], ["at", position(request.atSeconds)], ["language", request.language]]),
    }),

    /** The only call that spends. The server returns a stored recap, joins one being written, or starts it. */
    requestRecap: (request: RecapRequest): AuthorizedSpec<WatchRecapReceipt> => ({
        method: "POST", path: path(request, "companion/recaps"), retry: "never", replayAfterRefresh: false, profileScoped: true,
        body: {
            kind: request.kind, file_id: request.fileId,
            ...(request.playbackAttemptId === undefined ? {} : { playback_attempt_id: request.playbackAttemptId, ...(request.kind === "so_far" ? { at_seconds: position(request.atSeconds, 120) } : {}) }),
            app_language: request.appLanguage,
        },
        decode: decodeWatchRecapReceipt,
        decodeResponse: decodeWatchRecapReceipt,
    }),
};
