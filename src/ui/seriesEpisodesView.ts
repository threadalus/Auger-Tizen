import { localDateKey } from "./calendarState.ts";
import type { EpisodeCard } from "./episodeGaps.ts";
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
        if (episode.id === currentEpisode) item.element.setAttribute("aria-current", "true");
        item.element.addEventListener("focus", () => { state.entryEpisode = episode.id; delete row.dataset.scrollEntry; state.focus(episode.id); focusEpisode?.(episode.id); });
        item.element.addEventListener("blur", () => { state.blur(); blurEpisode?.(episode.id); });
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

function gapCard(state: SeriesEpisodes, card: EpisodeCard, context: ViewContext, labels: string | undefined, seriesPoster: string | undefined): FocusItem {
    const { episode, kind } = card;
    const element = el("button", "browse-card skyline-continue details-gap");
    element.type = "button";
    element.tabIndex = -1;
    element.dataset.focus = episode.id;
    element.dataset.gap = kind;
    const art = artwork("browse-art browse-still", gapArtwork(episode, state.seasons, context, seriesPoster), context.baseUrl, defaultArtwork("tv"));
    const date = episodeAirDate(episode.airDate) ?? "";
    const upcoming = kind === "upcoming";
    const stack = card.kind === "stack" ? card.run : undefined;
    const pill = stack ? translate("detail.missing.stackCount", { count: stack.length })
        : upcoming ? translate("detail.upcoming.airs", { date }) : translate("detail.missing.aired", { date });
    art.append(el("span", "details-gap-pill", pill));
    const request = upcoming || stack ? undefined : state.gaps.page(episode.seasonNumber)?.request;
    if (request) art.append(el("span", "details-gap-request", seasonRequestLabel(state, episode)));
    const tag = upcoming ? translate("detail.upcoming.tag") : translate("detail.missing.tag");
    const title = stack && labels === "air_date"
        // Apple TV shows the synthetic numbers here (EpisodeGapStack.rangeCode at 39fedb94); a dated series names nothing else by them.
        ? translate("detail.missing.stackAired", { first: date, last: episodeAirDate(stack[stack.length - 1]!.airDate) ?? "" })
        : stack ? episodeCode(episode.seasonNumber, episode.episodeNumber, "paddedTag", stack[stack.length - 1]!.episodeNumber) : railTitle(episode, labels);
    const caption = stack ? [tag, translate("detail.missing.showAll")].join("  ·  ") : tag;
    element.append(art, el("span", "browse-card-title", title), el("span", "browse-card-subtitle details-episode-meta", caption));
    element.addEventListener("mousedown", event => event.preventDefault());
    element.addEventListener("click", () => {
        element.focus({ preventScroll: true });
        if (stack) state.gaps.expand(episode.id);
        else if (typeof request === "object") void state.gaps.submit(request);
    });
    return { key: episode.id, element };
}

export function seasonRequestLabel(state: SeriesEpisodes, episode: Episode): string {
    const request = state.gaps.page(episode.seasonNumber)?.request;
    if (request === "requested") return translate("detail.missing.requested");
    if (request === "pending") return translate("detail.missing.requesting");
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
