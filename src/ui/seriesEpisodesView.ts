import { localDateKey } from "./calendarState.ts";
import { gapRunAired, upcomingCountdown, type GapCard } from "./episodeGaps.ts";
import type { Episode, Season } from "../contracts/v2/catalog.ts";
import type { FocusItem, Zone } from "./browseFocus.ts";
import { actionButton, artwork, mediaItem, thumbnailProgress, type ViewContext, zoneNode } from "./browseViews.ts";
import { blurEpisodeStill, hidesEpisodeListStill } from "./episodeSpoilers.ts";
import { el } from "./screen.ts";
import type { SeriesEpisodes } from "./seriesEpisodes.ts";
import { episodeAirDate, episodeRuntime } from "./episodeCaption.ts";
import { defaultArtwork } from "./defaultArtwork.ts";
import { orderedEpisodeSeasons } from "./episodeRail.ts";
import { integerText } from "../i18n/numbers.ts";
import { translate } from "../i18n/translate.ts";
import { episodeCode, rangeCountText, railTitle } from "./episodeLabel.ts";
import { stateIcon } from "./libraryStates.ts";

/** "Specials" or "Season N" in the shown language, the name Apple gives a season that has no title of its own. */
export function seasonName(seasonNumber: number): string {
    return seasonNumber === 0 ? translate("detail.specials") : translate("detail.season", { number: integerText(seasonNumber) });
}

/** TVSeriesDetailView.seasonLabel: the season's title, else "Specials" or "Season N". */
export function seasonLabel(season: Season): string {
    return season.title.trim() !== "" ? season.title : seasonName(season.seasonNumber);
}

/** SeriesEpisodeWindow.orderedSeasons: by number, Specials last, one pill per number. */
function orderedSeasons(seasons: readonly Season[]): Season[] {
    return orderedEpisodeSeasons(seasons).flatMap(number => seasons.find(season => season.seasonNumber === number) ?? []);
}

/** TVEpisodeRailPlaceholder: four still-sized cards with two caption bars. */
function episodePlaceholders(): HTMLElement {
    const row = el("div", "browse-row details-episodes details-episodes-placeholder");
    row.setAttribute("aria-hidden", "true");
    for (let index = 0; index < 4; index++) {
        const card = el("div", "details-episode-placeholder");
        card.append(el("span", "details-episode-placeholder-still"), el("span", "details-episode-placeholder-title"), el("span", "details-episode-placeholder-meta"));
        row.append(card);
    }
    return row;
}

interface EpisodeView { content: HTMLElement[]; zones: Zone[] }
const visits = new WeakMap<SeriesEpisodes, { context: ViewContext; labels: string | undefined; episodes: readonly Episode[] | undefined; gaps: number; day: string; season: number | undefined; loading: boolean; failed: boolean; boundaryFailed: boolean; hidesImages: boolean; view: EpisodeView }>();

/** TVSeriesDetailView.swift:578-589: four pills hold the row; they show only while seasons load. */
function seasonPlaceholders(loading: boolean): HTMLElement {
    const row = el("div", "browse-row details-season-placeholders");
    row.setAttribute("aria-hidden", "true");
    row.classList.toggle("details-season-placeholders-hidden", !loading);
    for (let index = 0; index < 4; index++) row.append(el("span", "details-season-placeholder"));
    return row;
}

/** `labels` is the series' `episode_labels`: "air_date" names its episodes by air date (silo-apple 5495cdfc TVEpisodeRail). */
export function seriesEpisodesView(state: SeriesEpisodes, context: ViewContext, focusEpisode?: (id: string) => void, currentEpisode?: string, blurEpisode?: (id: string) => void, labels?: string, seriesPoster?: string): { content: HTMLElement[]; zones: Zone[] } {
    const previous = visits.get(state);
    // An upcoming episode is missing once its day is over, also on a page left open.
    const day = localDateKey(new Date());
    const hidesImages = context.spoilers?.().hidesImages === true;
    // A hero repaint must not detach the episode receiving a pointer press or held Select.
    if (previous !== undefined && previous.context.baseUrl === context.baseUrl && previous.labels === labels && previous.episodes === state.railEpisodes && previous.gaps === state.gaps.revision && previous.day === day && previous.season === state.seasonNumber && previous.loading === state.loading && previous.failed === state.failed && previous.boundaryFailed === state.boundaryFailed && previous.hidesImages === hidesImages) {
        for (const node of previous.view.content) { node.inert = false; node.removeAttribute("aria-hidden"); }
        for (const item of previous.view.zones[1]?.items ?? []) {
            if (item.key === currentEpisode) item.element.setAttribute("aria-current", "true"); else item.element.removeAttribute("aria-current");
        }
        const row = previous.view.zones[1]?.items[0]?.element.closest<HTMLElement>(".details-episodes");
        if (row !== null && row !== undefined) {
            if (state.windowReachesSeriesStart) row.dataset.windowOrigin = "series-start";
            else delete row.dataset.windowOrigin;
            if (state.entryEpisode !== undefined) row.dataset.scrollEntry = state.entryEpisode;
        }
        return previous.view;
    }
    const seasons = orderedSeasons(state.seasons).map(season => {
        const retained = previous?.view.zones[0]?.items.find(item => item.key === `season:${season.seasonNumber}`);
        if (retained !== undefined) {
            retained.element.setAttribute("aria-pressed", String(season.seasonNumber === state.seasonNumber));
            return retained;
        }
        const item = actionButton(`season:${season.seasonNumber}`, seasonLabel(season), () => state.select(season.seasonNumber));
        item.element.addEventListener("focus", () => state.focusSeason(season.seasonNumber));
        item.element.addEventListener("blur", () => state.blurSeason());
        item.element.setAttribute("aria-pressed", String(season.seasonNumber === state.seasonNumber));
        return mediaItem(item, { id: season.id, title: seasonLabel(season), type: "season", seasonPill: true }, context);
    });
    const content = [seasons.length === 0 ? seasonPlaceholders(state.loading) : previous?.view.content[0]?.classList.contains("details-season-chips") === true ? previous.view.content[0] : zoneNode("browse-row details-season-chips", seasons)];
    if (seasons.length > 0) content[0]!.dataset.scrollEntry = `season:${state.seasonNumber}`;
    const episodes = state.cards.map(card => {
        const { episode } = card;
        const item = card.kind === "playable" ? episodeCard(episode, context, labels) : gapCard(state, card, context, labels, seriesPoster);
        if (item.key === currentEpisode) item.element.setAttribute("aria-current", "true");
        item.element.addEventListener("focus", () => { state.entryEpisode = item.key; delete row.dataset.scrollEntry; state.focus(item.key); focusEpisode?.(item.key); });
        item.element.addEventListener("blur", () => { state.blur(); blurEpisode?.(item.key); });
        return item;
    });
    const row = zoneNode("browse-row details-episodes", episodes);
    if (state.windowReachesSeriesStart) row.dataset.windowOrigin = "series-start";
    if (state.entryEpisode !== undefined) row.dataset.scrollEntry = state.entryEpisode;
    const section = el("section", "home-section details-series-rail");
    section.setAttribute("aria-label", translate("detail.episodes.title"));
    const zones: Zone[] = [{ id: "seasons", layout: "row", items: seasons, get entry() { return `season:${state.seasonNumber}`; } }, { id: "episodes", layout: "row", items: episodes, get entry() { return state.entryEpisode; } }];
    const waiting = episodes.length === 0 && !state.failed && !state.interrupted && (state.episodes === undefined ? state.seasons.length > 0 : state.loading);
    section.appendChild(waiting ? episodePlaceholders() : row);
    const requestError = state.gaps.page(state.seasonNumber)?.error;
    if (requestError) {
        const error = el("p", "details-edge-error", requestError);
        error.setAttribute("role", "alert");
        section.appendChild(error);
    }
    if (state.failed || state.interrupted) {
        const retry = actionButton("retry-episodes", translate("common.retry"), () => state.retry());
        if (state.failed) {
            const notice = el("div", episodes.length > 0 ? "details-episode-error" : "details-episode-error details-episode-error-empty");
            notice.setAttribute("role", "alert");
            notice.append(el("span", "", translate("detail.error.loadEpisodes")), retry.element);
            section.appendChild(notice);
        } else section.append(zoneNode("browse-actions", [retry]));
        zones.push({ id: "episode-retry", layout: "row", items: [retry] });
    } else if (!waiting && episodes.length === 0) {
        // TVSeriesDetailView.swift:831-835: 22pt secondary text in the rail's reserved height.
        const empty = el("p", "details-episodes-empty", translate("detail.episodes.empty"));
        empty.setAttribute("role", "status");
        section.appendChild(empty);
    }
    // TVSeriesDetailView.swift:590-592: 18pt secondary text, no button. Reaching the rail edge again retries.
    if (state.boundaryFailed) {
        const notice = el("p", "details-edge-error", translate("detail.episodes.loadMoreFailed"));
        notice.setAttribute("role", "status");
        section.appendChild(notice);
    }
    content.push(section);
    const view: EpisodeView = { content, zones };
    visits.set(state, { context, labels, episodes: state.railEpisodes, gaps: state.gaps.revision, day, season: state.seasonNumber, loading: state.loading, failed: state.failed, boundaryFailed: state.boundaryFailed, hidesImages, view });
    return view;
}

export function gapArtwork(episode: Episode, seasons: readonly Season[], context: ViewContext, seriesPoster: string | undefined): string | undefined {
    const still = context.spoilers?.().hidesImages || episode.stillIsEpisodeStill === false ? undefined : episode.stillUrl;
    return still || seasons.find(season => season.seasonNumber === episode.seasonNumber)?.posterUrl || seriesPoster;
}

function gapCard(state: SeriesEpisodes, card: GapCard, context: ViewContext, labels: string | undefined, seriesPoster: string | undefined): FocusItem {
    const { episode, kind, id: key } = card;
    const element = el("button", "browse-card skyline-continue details-gap");
    element.type = "button";
    element.tabIndex = -1;
    element.dataset.focus = key;
    element.dataset.gap = kind;
    const date = episodeAirDate(episode.airDate) ?? "";
    const upcoming = kind === "upcoming";
    const countdown = upcoming ? upcomingCountdown(episode.airDate) : undefined;
    const run = "run" in card ? card.run : undefined;
    // Date-labeled series use the aired range even on the Fold controls, where tvOS shows synthetic codes.
    const title = !run ? railTitle(episode, labels) : labels === "air_date" ? gapRunAired(run)
        : episodeCode(episode.seasonNumber, episode.episodeNumber, "paddedTag", run[run.length - 1]!.episodeNumber);
    const caption = el("span", "browse-card-subtitle details-episode-meta details-gap-caption");
    caption.append(el("span", "details-rating-badge details-gap-tag", upcoming ? translate("detail.upcoming.tag") : translate("detail.missing.tag")));
    const note = kind === "stack" ? translate("detail.missing.showAll") : countdown;
    if (note) caption.append(el("span", "details-gap-note", note));

    const request = kind === "missing" ? state.gaps.page(episode.seasonNumber)?.request : undefined;
    let art: HTMLElement;
    if (card.kind === "fold") {
        art = el("div", "browse-art browse-still details-gap-fold-art");
        art.append(stateIcon("arrow.down.right.and.arrow.up.left", "details-gap-fold-icon"),
            el("span", "details-gap-fold-label", translate("detail.missing.fold")),
            el("span", "details-gap-fold-count", translate("detail.missing.stackCount", { count: card.run.length })));
    } else {
        art = artwork("browse-art browse-still", gapArtwork(episode, state.seasons, context, seriesPoster), context.baseUrl, defaultArtwork("tv"));
        const text = run ? translate("detail.missing.stackCount", { count: run.length })
            : !upcoming ? translate("detail.missing.aired", { date })
            : countdown ? translate("detail.upcoming.airs", { date }) : translate("detail.upcoming.airsToday");
        const center = el("span", "details-gap-center");
        const pill = el("span", "details-gap-pill");
        pill.append(stateIcon(upcoming ? "calendar" : "exclamationmark.circle", "details-gap-pill-icon"), el("span", "", text));
        center.append(pill);
        if (run) {
            center.append(el("span", "details-gap-pill-detail", gapRunAired(run)));
            art.append(el("span", "details-gap-edges"));
        }
        art.append(center);
        if (request) art.append(el("span", "details-gap-request", seasonRequestLabel(state, episode, labels)));
    }
    element.append(art, el("span", "browse-card-title", title), caption);
    element.addEventListener("mousedown", event => event.preventDefault());
    element.addEventListener("click", () => {
        element.focus({ preventScroll: true });
        if (card.kind === "stack" || card.kind === "fold") state.toggleGap(card);
        else if (typeof request === "object") void state.gaps.submit(request);
    });
    return { key, element };
}

export function seasonRequestLabel(state: SeriesEpisodes, episode: Episode, labels: string | undefined): string {
    const request = state.gaps.page(episode.seasonNumber)?.request;
    if (request === "requested") return translate("detail.missing.requested");
    if (request === "pending") return translate("detail.missing.requesting");
    if (labels === "air_date") return translate("requests.action.request");
    return translate("detail.missing.requestSeason", { season: integerText(episode.seasonNumber) });
}

function episodeCard(episode: Episode, context: ViewContext, labels: string | undefined): FocusItem {
    const element = el("button", "browse-card skyline-continue");
    element.type = "button";
    element.tabIndex = -1;
    element.setAttribute("data-focus", episode.id);
    const art = artwork("browse-art browse-still", episode.stillUrl, context.baseUrl, defaultArtwork("tv"));
    if (hidesEpisodeListStill(episode, context.spoilers?.() ?? { hidesImages: false, hidesOverviews: false })) blurEpisodeStill(art);
    element.append(art, el("span", "browse-card-title", railTitle(episode, labels)));
    // EpisodeCardCaption.railMetadata joins with two spaces each side; CSS keeps them.
    const metadata = el("span", "browse-card-subtitle details-episode-meta", [episodeAirDate(episode.airDate), episodeRuntime(episode.runtimeMinutes)].filter(Boolean).join("  ·  "));
    // TVEpisodeRail EpisodeCardLabel (silo-apple 45978a13): a multi-episode video leads the line with "2 episodes" and a stack mark.
    const count = rangeCountText(episode);
    if (count !== undefined) {
        const tag = el("span", "details-episode-range", count);
        tag.prepend(stateIcon("square.stack", "details-episode-range-icon"));
        metadata.prepend(tag);
    }
    element.appendChild(metadata);
    // TVEpisodeRail.swift:764-767: a watched still dims under black .35, beneath the badge and progress.
    if (episode.played) art.appendChild(el("span", "details-episode-dim"));
    const position = episode.positionSeconds, duration = episode.durationSeconds;
    if (position !== undefined && duration !== undefined && duration > 0 && position > 0 && position < duration) {
        element.firstElementChild?.appendChild(thumbnailProgress(position / duration));
    }
    if (episode.played) { const badge = el("span", "browse-watched"); badge.setAttribute("aria-label", translate("detail.watched")); element.firstElementChild?.appendChild(badge); }
    // Anchoring on mouse-down moves the button away before mouse-up can click it.
    element.addEventListener("mousedown", event => event.preventDefault());
    element.addEventListener("click", () => {
        element.focus({ preventScroll: true });
        if (context.playEpisode === undefined) context.open({ kind: "item", id: episode.id, title: episode.title });
        else context.playEpisode(episode.id, episode.title);
    });
    return mediaItem({ key: episode.id, element }, { id: episode.id, title: episode.title, type: "episode", played: episode.played }, context, { episodeRail: true });
}
