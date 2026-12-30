// What an Up Next item says about itself: its synopsis and still, what a finished one is called, and when its credits finish it.
import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import type { ItemDetail } from "../contracts/v2/catalog.ts";
import type { TimelineMarker } from "../contracts/v2/markers.ts";
import type { NativeSession } from "../session/session.ts";
import { episodeDetailPresentation, type EpisodeSpoilerSettings, present } from "../ui/episodeSpoilers.ts";
import type { PlayRequest } from "./controller.ts";

/** Apple tvOS `nextUpHUDCountdownThresholdSeconds`: a manual panel counts down only inside this. */
export const MANUAL_COUNTDOWN_THRESHOLD_SECONDS = 100;
/** The countdown after a video ends before the next one starts (Apple's `nextUpCountdownDefaultSeconds`). */
export const AUTOPLAY_COUNTDOWN_SECONDS = 10;
/** PlayerViewModel.updateNextUpCountdownForActivePlayback: this little of the plan left plays the next item. */
export const NEXT_UP_END_SECONDS = 0.35;

/** The server refused for good: asking again, or starting a successor, is no use. */
export function refused(error: unknown): boolean {
    return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 410 || error.problemId === "installation_changed");
}

/**
 * PlayerMarkerTimeline.endCreditsStart: credits that start in the file's tail finish it, as the server judges a streamed stop. The tail is
 * the last 450 s or 40% of an episode, and the last 900 s or 25% of anything else.
 */
export function endCreditsStart(markers: readonly TimelineMarker[], duration: number | undefined, episode: boolean): number | undefined {
    if (duration === undefined || !Number.isFinite(duration) || duration <= 0) return undefined;
    const windowStart = duration - (episode ? Math.min(450, duration * 0.4) : Math.min(900, duration * 0.25));
    const starts = markers.filter(marker => marker.kind === "credits" && marker.startSeconds >= windowStart && marker.startSeconds < duration).map(marker => marker.startSeconds);
    return starts.length === 0 ? undefined : Math.max(...starts);
}

/** PlayerViewModel.nextUpFinishedTitle's name: the series for an episode (falling back to episode title), else the item's own title. */
export function finishedTitle(request: PlayRequest): string | undefined {
    const primary = (request.episode === true ? request.seriesTitle : request.title)?.trim();
    if (primary !== undefined && primary !== "") return primary;
    const fallback = request.title?.trim();
    return fallback === undefined || fallback === "" ? undefined : fallback;
}

function playbackWatch(watch: { readonly played: boolean; readonly isInProgress?: boolean; readonly positionSeconds?: number | undefined } | undefined): PlayRequest["watch"] {
    if (watch === undefined) return undefined;
    return {
        played: watch.played,
        ...(watch.isInProgress === undefined ? {} : { isInProgress: watch.isInProgress }),
        ...(watch.positionSeconds === undefined ? {} : { positionSeconds: watch.positionSeconds }),
    };
}

/** Fills in what only the item's own page carries: its synopsis, still and watch state. The server keeps an episode's logo on its series' page. */
export function loadPresentation(session: NativeSession, request: PlayRequest, signal: AbortSignal, accept: (request: PlayRequest) => void): void {
    const read = (contentId: string): Promise<ItemDetail> => session.call({ ...operations.getCatalogItem(contentId), profileScoped: true, signal });
    void read(request.contentId).then(async detail => {
        if (!signal.aborted && detail.id === request.contentId) {
            const watch = playbackWatch(detail.watch);
            // Apple's backgroundArtwork (PlayerView.swift) takes the episode still first. On the S95C a next season's first episode's item
            // carried no backdrop, or the series backdrop, where its season row had the still, so the item's backdrop wins only when it is a still or the row has none.
            const rowStill = request.episode === true && present(request.backdropUrl) && request.backdropIsEpisodeStill !== false;
            const itemWins = present(detail.backdropUrl) && (detail.backdropIsEpisodeStill === true || !rowStill);
            const still = itemWins ? { backdropUrl: detail.backdropUrl, backdropIsEpisodeStill: detail.backdropIsEpisodeStill } : { backdropUrl: request.backdropUrl, backdropIsEpisodeStill: request.backdropIsEpisodeStill };
            const logoUrl = detail.extra?.logoUrl ?? request.logoUrl;
            const enriched: PlayRequest = {
                ...request, overview: detail.overview ?? request.overview, ...still,
                ...(detail.seriesBackdropUrl === undefined ? {} : { seriesBackdropUrl: detail.seriesBackdropUrl }),
                ...(request.seriesTitle !== undefined || detail.seriesTitle === undefined ? {} : { seriesTitle: detail.seriesTitle }),
                ...(logoUrl === undefined ? {} : { logoUrl }),
                ...(watch === undefined ? {} : { watch }),
            };
            accept(enriched);
            const seriesId = request.seriesId ?? detail.seriesId;
            if (request.episode !== true || logoUrl !== undefined || seriesId === undefined) return;
            const series = await read(seriesId).catch(() => undefined);
            if (!signal.aborted && series?.id === seriesId && series.extra?.logoUrl !== undefined) accept({ ...enriched, logoUrl: series.extra.logoUrl });
        }
    }, () => undefined);
}

/** Apple TV hides an unstarted episode synopsis when the profile asks (`PlayerView.swift` metadata). */
export function hideSpoilers(request: PlayRequest | undefined, settings: EpisodeSpoilerSettings): PlayRequest | undefined {
    if (request?.episode !== true) return request;
    const presentation = episodeDetailPresentation({
        type: "episode",
        overview: request.overview,
        watch: request.watch,
        played: request.watch?.played,
        backdropUrl: request.backdropUrl,
        backdropIsEpisodeStill: request.backdropIsEpisodeStill,
    }, settings);
    const overview = presentation.overview;
    const hideBackdrop = presentation.hideBackdrop ? true as const : undefined;
    if (overview === request.overview && hideBackdrop === undefined) return request;
    return { ...request, ...(overview === request.overview ? {} : { overview }), ...(hideBackdrop === undefined ? {} : { hideBackdrop }) };
}
