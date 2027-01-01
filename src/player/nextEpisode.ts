import { operations } from "../api/operations.ts";
import { ApiError } from "../api/errors.ts";
import type { RequestSpec } from "../api/http.ts";
import type { Episode, WatchDetail } from "../contracts/v2/catalog.ts";
import { startVersion } from "../contracts/v2/versions.ts";
import { resumeSeconds } from "../ui/browseModel.ts";
import type { PlayRequest } from "./controller.ts";
import { foldsEpisode, labelsByAirDate } from "../ui/episodeLabel.ts";

/** Home rows Apple treats as On Deck (`PlayerViewModel.resolveOnDeckItems`). */
const ON_DECK_SECTIONS = new Set(["continue_watching", "in_progress", "next_up"]);

type Read = <T>(spec: RequestSpec<T>) => Promise<T>;

function invalid(): never {
    throw new ApiError({ kind: "invalid_response", path: "next_episode.identity" });
}

function presentationWatch(watch: { readonly played: boolean; readonly isInProgress?: boolean; readonly positionSeconds?: number | undefined } | undefined): PlayRequest["watch"] {
    if (watch === undefined) return undefined;
    return {
        played: watch.played,
        ...(watch.isInProgress === undefined ? {} : { isInProgress: watch.isInProgress }),
        ...(watch.positionSeconds === undefined ? {} : { positionSeconds: watch.positionSeconds }),
    };
}

function episode(detail: WatchDetail): { series: string; season: number; number: number } {
    const { seriesId, seasonNumber, episodeNumber } = detail;
    if (detail.type !== "episode" || !seriesId || seasonNumber === undefined || seasonNumber < 0 || episodeNumber === undefined || episodeNumber < 1) invalid();
    return { series: seriesId, season: seasonNumber, number: episodeNumber };
}

/** Fresh authorized data only. A failed read is never mistaken for an exhausted season. */
export async function nextEpisode(read: Read, contentId: string, effectiveFileId: string, seriesTitle?: string, quality?: string): Promise<PlayRequest | undefined> {
    const first = await laterEpisodes(read, contentId, effectiveFileId, seriesTitle, quality).next();
    return first.done ? undefined : first.value;
}

/** Pause after the first item for Up Next. Only a viewer opening the row needs more reads. */
export async function* laterEpisodes(read: Read, contentId: string, effectiveFileId: string, seriesTitle?: string, quality?: string): AsyncGenerator<PlayRequest, void> {
    let count = 0;
    const current = await read(operations.watchDetail(contentId));
    if (current.id !== contentId) invalid();
    const context = episode(current);
    const file = current.versions.find(version => version.fileId === effectiveFileId);
    if (file === undefined) invalid();
    if (file.multiEpisodeStart !== undefined && (file.multiEpisodeStart > context.number || (file.multiEpisodeEnd ?? 0) < context.number)) invalid();
    let lastCovered = file.multiEpisodeEnd ?? context.number;
    const seasons = await read(operations.listSeriesSeasons(context.series));
    const origin = seasons.find(season => season.seasonNumber === context.season);
    if (origin === undefined || new Set(seasons.map(season => season.seasonNumber)).size !== seasons.length || seasons.some(season => season.seasonNumber < 0)) invalid();
    const specials = origin.isSpecials === true || origin.seasonNumber === 0;
    const ordered = seasons.filter(season => season.seasonNumber === context.season || (!specials && !season.isSpecials && season.seasonNumber > context.season)).sort((a, b) => a.seasonNumber - b.seasonNumber);
    for (const season of ordered) {
        const rows = await read(operations.listSeasonEpisodes(context.series, season.seasonNumber));
        if (rows.some(row => row.seasonNumber !== season.seasonNumber || row.episodeNumber < 1) || new Set(rows.map(row => row.episodeNumber)).size !== rows.length) invalid();
        if (season.seasonNumber === context.season) {
            // A multi-episode video's later episode (E5 of E4–E5) has no row of its own: the row that plays it is current (silo-apple 45978a13).
            const own = rows.find(row => row.id === current.id && row.episodeNumber === context.number) ?? rows.find(row => foldsEpisode(row, current.id));
            if (own === undefined) invalid();
            lastCovered = Math.max(lastCovered, own.episodeNumberEnd ?? own.episodeNumber);
        } else lastCovered = 0;
        for (const row of [...rows].sort((a, b) => a.episodeNumber - b.episodeNumber)) {
            if (row.episodeNumber <= lastCovered) continue;
            const readable = (row.files ?? []).filter(file => !file.unreadable);
            if (readable.length === 0) continue;
            const detail = await read(operations.watchDetail(row.id));
            const next = episode(detail);
            if (detail.id !== row.id || next.series !== context.series || next.season !== season.seasonNumber || next.number !== row.episodeNumber) invalid();
            const allowed = detail.versions.filter(version => readable.some(file => file.fileId === version.fileId));
            const version = startVersion(allowed, detail.watch?.lastFileId, quality);
            if (version === undefined) continue;
            const resume = detail.watch?.played === false ? resumeSeconds(detail.watch.positionSeconds, version.durationSeconds || undefined) : undefined;
            const watch = presentationWatch(detail.watch);
            // The season row already has the synopsis and still (Apple's PlayerNextUpEpisode reads them there), so the card needs no second read.
            const airDate = row.airDate ?? detail.airDate;
            const episodeLabels = detail.episodeLabels ?? current.episodeLabels;
            lastCovered = Math.max(row.episodeNumberEnd ?? row.episodeNumber, version.multiEpisodeEnd ?? 0);
            yield {
                contentId: detail.id, fileId: version.fileId, title: detail.title, startSeconds: resume ?? 0, episode: true, seriesId: next.series, ...(seriesTitle === undefined ? {} : { seriesTitle }), seasonNumber: detail.seasonNumber, episodeNumber: detail.episodeNumber, ...(watch === undefined ? {} : { watch }),
                ...(row.overview === undefined ? {} : { overview: row.overview }),
                ...(airDate === undefined ? {} : { airDate }),
                ...(row.episodeNumberEnd === undefined ? {} : { episodeNumberEnd: row.episodeNumberEnd }),
                ...(episodeLabels === undefined ? {} : { episodeLabels }),
                runtimeMinutes: row.runtimeMinutes,
                ...(row.stillThumbhash === undefined ? {} : { backdropThumbhash: row.stillThumbhash }),
                ...(row.stillUrl === undefined ? {} : { backdropUrl: row.stillUrl }),
                ...(row.stillIsEpisodeStill === undefined ? {} : { backdropIsEpisodeStill: row.stillIsEpisodeStill }),
            };
            if (++count === 10) return;
        }
    }
}

/**
 * The first On Deck title when the series has no next episode. It is another
 * title, so it plays only from Play next. A failed read offers nothing.
 */
export async function onDeckPlay(read: Read, contentId: string, quality?: string): Promise<PlayRequest | undefined> {
    return (await onDeckPlays(read, contentId, undefined, quality))[0];
}

/** Existing callers treat a failed read as no offer. The episodes panel does not. */
export async function onDeckPlays(read: Read, contentId: string, publish?: (items: readonly PlayRequest[]) => void, quality?: string): Promise<PlayRequest[]> {
    try {
        return await readOnDeck(read, contentId, publish, quality);
    } catch {
        return [];
    }
}

/** PlayerViewModel.swift:5095-5124. An episode shows its own still before the series' picture. */
async function episodeArtwork(readSeason: (seriesId: string, season: number) => Promise<readonly Episode[]>, { id, seriesId, seasonNumber, episodeNumber }: WatchDetail): Promise<Pick<PlayRequest, "backdropUrl" | "backdropThumbhash" | "backdropIsEpisodeStill"> | undefined> {
    if (!seriesId || seasonNumber === undefined) return;
    try {
        const rows = await readSeason(seriesId, seasonNumber);
        const row = rows.find(row => row.id === id || foldsEpisode(row, id) || row.episodeNumber === episodeNumber);
        if (!row?.stillUrl) return;
        return {
            backdropUrl: row.stillUrl,
            ...(row.stillThumbhash === undefined ? {} : { backdropThumbhash: row.stillThumbhash }),
            ...(row.stillIsEpisodeStill === undefined ? {} : { backdropIsEpisodeStill: row.stillIsEpisodeStill }),
        };
    } catch { /* The series' picture stays. */ }
}

/** Throws when the current title or the On Deck rows cannot be read. An empty row resolves to []. */
export async function readOnDeck(read: Read, contentId: string, publish?: (items: readonly PlayRequest[]) => void, quality?: string): Promise<PlayRequest[]> {
    let seriesId: string | undefined;
    const current = await read(operations.watchDetail(contentId));
    if (current.id !== contentId) return [];
    seriesId = current.seriesId;
    const sections = await read(operations.listHomeSections());
    const result: PlayRequest[] = [];
    const seasons = new Map<string, Promise<readonly Episode[]>>();
    const season = (series: string, number: number) => {
        const key = JSON.stringify([series, number]);
        const rows = seasons.get(key) ?? read(operations.listSeasonEpisodes(series, number));
        seasons.set(key, rows);
        return rows;
    };
    const seen = new Set<string>();
    for (const section of sections) {
        if (!ON_DECK_SECTIONS.has(section.sectionType)) continue;
        for (const card of section.items) {
            if (card.id === contentId || card.type !== "movie" && card.type !== "episode") continue;
            if (seriesId !== undefined && card.seriesId === seriesId) continue;
            if (seen.has(card.id)) continue;
            seen.add(card.id);
            if (seen.size > 12) return result;
            try {
                const detail = await read(operations.watchDetail(card.id));
                if (detail.id !== card.id || detail.type !== "movie" && detail.type !== "episode") continue;
                const file = startVersion(detail.versions, detail.watch?.lastFileId, quality);
                if (file === undefined) continue;
                const durationSeconds = file.durationSeconds > 0 ? file.durationSeconds : card.durationSeconds;
                const start = resumeSeconds(detail.watch?.positionSeconds, file.durationSeconds > 0 ? file.durationSeconds : undefined);
                const watch = presentationWatch(detail.watch);
                const thumbnailPositionSeconds = detail.watch?.positionSeconds ?? (detail.watch === undefined ? card.positionSeconds : undefined);
                const seriesTitle = card.seriesTitle?.trim();
                const episodeLabels = card.episodeLabels ?? detail.episodeLabels;
                const airDate = card.airDate ?? detail.airDate;
                const artwork = detail.type === "episode" && !card.backdropIsEpisodeStill && await episodeArtwork(season, detail) || {
                    backdropUrl: card.backdropUrl,
                    ...(card.backdropThumbhash === undefined ? {} : { backdropThumbhash: card.backdropThumbhash }),
                    ...(card.backdropIsEpisodeStill === undefined ? {} : { backdropIsEpisodeStill: card.backdropIsEpisodeStill }),
                };
                result.push({
                    contentId: detail.id,
                    fileId: file.fileId,
                    title: detail.title,
                    ...(card.year === undefined ? {} : { year: card.year }),
                    overview: card.overview,
                    ...artwork,
                    startSeconds: start ?? 0,
                    ...(thumbnailPositionSeconds === undefined ? {} : { thumbnailPositionSeconds }),
                    ...(durationSeconds === undefined ? {} : { durationSeconds }),
                    ...(detail.type === "episode" ? {
                        episode: true as const,
                        ...(detail.seriesId === undefined ? {} : { seriesId: detail.seriesId }),
                        ...(seriesTitle === undefined || seriesTitle === "" ? {} : { seriesTitle }),
                        ...(detail.seasonNumber === undefined ? {} : { seasonNumber: detail.seasonNumber }),
                        ...(detail.episodeNumber === undefined ? {} : { episodeNumber: detail.episodeNumber }),
                        // A Home card carries its series' episode labels and, for a date-labeled series, the air date that names it.
                        ...(labelsByAirDate(episodeLabels) ? { episodeLabels, ...(airDate === undefined ? {} : { airDate }) } : {}),
                    } : {}),
                    ...(watch === undefined ? {} : { watch }),
                });
                publish?.(result.slice());
            } catch {
                continue;
            }
        }
    }
    return result;
}
