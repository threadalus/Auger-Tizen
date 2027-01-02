import type { RequestSpec } from "./http.ts";
import { decodePlayerChapters, type PlayerChapter } from "../contracts/v2/chapters.ts";
import { hasTrickplay } from "../contracts/v2/trickplay.ts";

/** One watch read answers both what the file's chapters are and whether it has seek previews. */
export function watchChapters(contentId: string, fileId: string): RequestSpec<{ readonly chapters: readonly PlayerChapter[]; readonly trickplay: boolean }> {
    return {
        method: "GET", path: `/watch/${encodeURIComponent(contentId)}?file_id=${encodeURIComponent(fileId)}`, retry: "safe",
        decode: value => ({ chapters: decodePlayerChapters(value, fileId), trickplay: hasTrickplay(value, fileId) }),
    };
}
