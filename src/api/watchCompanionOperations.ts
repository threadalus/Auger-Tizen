// Watch Companion for a video that is playing: what the server offers, the recaps as stored, the lines just said, and the
// one request that can spend its AI budget. silo-server docs/playback-api.md at 8bce1d63, as silo-apple ba1fe4df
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

export type RecapRequest = PlayingFile & { readonly playbackAttemptId: string; readonly appLanguage: string } & (
    | { readonly kind: "previously" | "last_season" }
    /** So far names the position the server accepted, in whole seconds. */
    | { readonly kind: "so_far"; readonly atSeconds: number }
);

const POSITIVE_ID = /^[1-9][0-9]*$/;

function path({ contentId, fileId }: PlayingFile, suffix: string, query: readonly (readonly [string, string | number | undefined])[] = []): `/${string}` {
    if (contentId.trim() === "" || contentId === "." || contentId === ".." || /[\u0000-\u001f\u007f\\]/.test(contentId)) throw new RangeError("Content id is not a valid path segment");
    if (!POSITIVE_ID.test(fileId)) throw new RangeError("File id must be a canonical positive integer");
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
    companion: (request: PlayingFile & { readonly appLanguage: string; readonly atSeconds?: number; readonly open?: "last_season" }): AuthorizedSpec<WatchCompanionRead> => ({
        method: "GET", retry: "safe", profileScoped: true, decode: decodeWatchCompanion,
        path: path(request, "companion", [
            ["file_id", request.fileId], ["open", request.open], ["at", request.atSeconds === undefined ? undefined : position(request.atSeconds, 120)], ["app_language", request.appLanguage],
        ]),
    }),

    /** The episodes before the ones Previously on covers, newest first, a page at a time. */
    earlier: (request: PlayingFile & { readonly cursor?: string }): AuthorizedSpec<WatchEarlierPage> => ({
        method: "GET", retry: "safe", profileScoped: true, decode: decodeWatchCompanionEarlier,
        path: path(request, "companion/earlier", [["file_id", request.fileId], ["cursor", request.cursor]]),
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
            kind: request.kind, file_id: request.fileId, playback_attempt_id: request.playbackAttemptId,
            ...(request.kind === "so_far" ? { at_seconds: position(request.atSeconds, 120) } : {}), app_language: request.appLanguage,
        },
        decode: decodeWatchRecapReceipt,
        decodeResponse: decodeWatchRecapReceipt,
    }),
};
