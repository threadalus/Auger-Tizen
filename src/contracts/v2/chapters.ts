import { integer, object, optionalString, WireError } from "./wire.ts";

export interface PlayerChapter {
    readonly index?: number;
    readonly thumbnailUrl?: string;
    readonly thumbnailThumbhash?: string | undefined;
    readonly title: string | undefined;
    readonly seconds: number;
}

/** WatchChapter and ChapterThumbnailReadyPayload use the same signed URLs. */
export function chapterPicture(value: unknown): string | undefined {
    if (typeof value !== "string" || !/^(?:\/(?!\/)|https?:\/\/)/i.test(value) || /[\s\\#]/.test(value)) return undefined;
    try {
        const url = new URL(value, "https://chapter.invalid");
        if (!url.username && !url.password) return value;
    } catch { /* Invalid artwork leaves the chapter playable. */ }
    return undefined;
}

export function decodePlayerChapters(value: unknown, fileId: string): readonly PlayerChapter[] {
    const watch = object(value, "watch");
    if (!Array.isArray(watch.versions)) throw new WireError("watch.versions", "an array");
    const version = watch.versions.map(value => object(value, "watch.version")).find(value => value.file_id === fileId);
    if (version === undefined) throw new WireError("watch.version", "the effective file");
    if (version.chapters === undefined) return [];
    if (!Array.isArray(version.chapters)) throw new WireError("watch.chapters", "an array");
    return version.chapters.map(value => {
        const chapter = object(value, "watch.chapter");
        const index = integer(chapter, "index", "watch.chapter");
        const seconds = chapter.start_seconds;
        const end = chapter.end_seconds;
        if (index < 0 || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || typeof end !== "number" || !Number.isFinite(end) || end < seconds) throw new WireError("watch.chapter", "a valid source-time interval");
        const title = optionalString(chapter, "title", "watch.chapter")?.trim();
        const thumbnailUrl = chapterPicture(chapter.thumbnail_url);
        return {
            index, title: title || undefined, seconds,
            ...(thumbnailUrl ? { thumbnailUrl } : {}),
            ...(typeof chapter.thumbnail_thumbhash === "string" ? { thumbnailThumbhash: chapter.thumbnail_thumbhash } : {}),
        };
    }).sort((a, b) => a.seconds - b.seconds);
}
