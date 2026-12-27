import type { Episode, ItemDetail } from "../contracts/v2/catalog.ts";
import { isolated } from "../i18n/direction.ts";
import { durationText } from "../i18n/duration.ts";
import { integerText } from "../i18n/numbers.ts";
import { translate } from "../i18n/translate.ts";
import type { View } from "./browseFocus.ts";
import { playChoices } from "./browseModel.ts";
import { artwork, type ViewContext } from "./browseViews.ts";
import { artworkSymbol, defaultArtwork } from "./defaultArtwork.ts";
import { descriptionTranslationStatus, type DescriptionTranslationStatus } from "./descriptionTranslation.ts";
import type { DetailsState } from "./detailsState.ts";
import { detailDate, episodeAirDate } from "./episodeDate.ts";
import { gapRunAired } from "./episodeGaps.ts";
import { airDateLabel, episodeText, type EpisodePart } from "./episodeLabel.ts";
import { blurEpisodeStill, episodeDetailPresentation, episodeWatch, hidesEpisodeOverview, type EpisodeSpoilerSettings } from "./episodeSpoilers.ts";
import { remoteKey } from "./keys.ts";
import { SkylineScroll } from "./skylineScroll.ts";
import { el } from "./screen.ts";

/** TVDescriptionView and TVAudiobookDescriptionView keep the cover and title beside a scrolling column. */
export function descriptionReader(kind: "audiobook" | "details", ...background: HTMLElement[]) {
    const name = `${kind}-description`;
    const about = translate("detail.audiobook.about");
    const root = el("div", name);
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", about);
    const layout = el("div", `${name}-layout`);
    const identity = el("div", `${name}-identity`);
    const body = el("div", `${name}-body`);
    layout.append(identity, body);
    root.append(...background, layout);
    return { root, identity, body, about };
}

export function translationStatus(status: DescriptionTranslationStatus): HTMLElement {
    const line = el("p", "description-translation-status");
    line.dataset.translationStatus = status.kind;
    // SF Symbol "translate", drawn as the More menu's Translate Description icon.
    line.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2 5H14M8 2V5M5 5C5 11 10 14 14 15M12 5C12 11 7 14 3 15M13 22 18 10 23 22M15 18H21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    line.append(el("span", "", status.text));
    return line;
}

/** TVDescriptionEpisode: a refreshed season takes priority over cached playback. A later part has its own text. */
function episodeDescription(row: Episode, part: EpisodePart | undefined, state: DetailsState, spoilers: EpisodeSpoilerSettings) {
    const playback = state.nextEpisodeState?.detail;
    const later = part?.id !== row.id ? part : undefined;
    const number = part?.episodeNumber ?? row.episodeNumber;
    const fallback = later ? undefined : playback?.title.trim() || row.title.trim();
    const title = part?.title.trim() || fallback || airDateLabel(state.detail.episodeLabels, row.airDate) || translate("detail.episode", { number: integerText(number) });
    // Apple TV also shows the text when the playback detail says started. That detail can outlive a season marked unwatched, so the row decides here.
    const hidden = hidesEpisodeOverview(spoilers, episodeWatch(row));
    const overview = hidden ? undefined : later ? later.overview : row.overview || playback?.overview;
    const status = !overview ? undefined : later
        ? descriptionTranslationStatus(later.pendingTranslationLanguage !== undefined, later.machineTranslatedFields)
        : state.descriptions?.status(row, playback);
    return { row, number, title, overview, status, airDate: later ? undefined : row.airDate, crew: later ? undefined : playback?.extra?.crew };
}

export function descriptionFor(detail: ItemDetail, context: ViewContext, state: DetailsState | undefined, part: EpisodePart | undefined) {
    const spoilers = context.spoilers?.() ?? { hidesImages: false, hidesOverviews: false };
    const { overview, hideBackdrop } = episodeDetailPresentation(detail, spoilers, state?.values.get("watched"));
    const gap = state?.series?.focusedGap;
    // A folded run of missing episodes says how many there are and when they aired. It has no description to open.
    if (gap?.kind === "stack" || gap?.kind === "fold") {
        const summary = [
            translate("detail.missing.stackCount", { count: gap.run.length }),
            gapRunAired(gap.run),
        ].join(" · ");
        return { page: { overview: summary, status: undefined }, episode: undefined, hideBackdrop };
    }
    const page = { overview, status: overview ? state?.descriptions?.status(undefined, undefined) : undefined };
    const row = gap?.episode ?? state?.series?.episodes?.find(item => item.id === state.heroEpisodeId);
    const episode = state && row ? episodeDescription(row, part, state, spoilers) : undefined;
    return { page, episode, hideBackdrop };
}

export function selectedMinutes(detail: ItemDetail | undefined, state: DetailsState | undefined): number | undefined {
    if (!detail) return undefined;
    const fileId = playChoices(detail, state?.selectedFileId, state?.preferredQuality)?.fromStart.fileId;
    const seconds = detail.versions.find(file => file.fileId === fileId)?.durationSeconds;
    return seconds ? Math.round(seconds / 60) : undefined;
}

const readerScroll = new SkylineScroll();

/** TVDescriptionView keeps the poster still and scrolls half the 840pt reading area per press. */
export function titleDescription(detail: ItemDetail, context: ViewContext, state: DetailsState, description: ReturnType<typeof descriptionFor>): View {
    const { root, identity, body, about } = descriptionReader("details");
    const poster = artwork("browse-art", detail.posterUrl, context.baseUrl, defaultArtwork(artworkSymbol(detail.type)));
    poster.setAttribute("aria-hidden", "true");
    const standalone = detail.type === "episode";
    const spoilers = context.spoilers?.();
    if (standalone && spoilers && episodeDetailPresentation({ ...detail, backdropUrl: undefined }, spoilers, state.values.get("watched")).hideBackdrop) blurEpisodeStill(poster);
    identity.append(poster, el("h1", "details-description-title", standalone ? detail.seriesTitle ?? detail.title : detail.title));
    const { episode, page } = description;
    const season = episode?.row.seasonNumber ?? detail.seasonNumber;
    const number = episode?.number ?? detail.episodeNumber;
    if ((episode || standalone) && season !== undefined && number !== undefined) {
        const code = episodeText(season, number, "caption", { labels: detail.episodeLabels, airDate: episode ? episode.airDate : detail.airDate });
        identity.append(el("p", "description-episode", `${code} · ${isolated(episode?.title ?? detail.title)}`));
    }

    const fact = (label: string, value: string | undefined): void => {
        if (!value) return;
        identity.append(el("strong", "description-label", label), el("span", "description-value", value));
    };
    const facts = detail.extra?.facts ?? [];
    if (episode) {
        const date = episode.airDate;
        if (date) fact(translate("detail.aired"), /^\d{4}-\d\d-\d\d$/.test(date) ? detailDate(date) : episodeAirDate(date));
    } else {
        const aired = facts.find(item => item.label === "detail.aired" || item.label === "detail.firstAired");
        const date = aired ?? facts.find(item => item.label === "detail.released");
        fact(translate(aired ? "detail.aired" : "detail.released"), date && "date" in date ? detailDate(date.date) : detail.year ? integerText(detail.year) : undefined);
    }
    const minutes = episode ? selectedMinutes(state.nextEpisodeState?.detail, state.nextEpisodeState) ?? episode.row.runtimeMinutes
        : detail.type === "series" ? undefined : selectedMinutes(detail, state) ?? detail.runtimeMinutes;
    if (minutes) fact(translate("catalog.sort.runtime"), durationText(minutes, true));
    fact(translate("catalog.sort.contentRating"), detail.contentRating);
    const network = detail.extra?.network;
    if (network) fact(translate("detail.network"), network);
    else fact(translate("home.section.discoverGenres"), detail.genres.join(", "));
    const crew = episode ? episode.crew : detail.extra?.crew;
    const names = (...jobs: string[]) => crew?.filter(credit => jobs.includes(credit.role.toLowerCase())).map(credit => credit.name).join(", ");
    fact(translate("detail.director"), names("director"));
    fact(translate("detail.writtenBy"), names("writer", "screenplay", "story"));

    if (episode?.overview) {
        body.append(el("h2", "description-heading", episode.title));
        if (episode.status) body.append(translationStatus(episode.status));
        body.append(el("p", "description-text", episode.overview));
    }
    if (page.overview && page.overview !== episode?.overview) {
        body.append(el("h2", "description-heading", episode || standalone ? detail.title : about));
        const tagline = detail.tagline?.trim();
        if (tagline) {
            body.append(el("p", "description-tagline", tagline));
            if (detail.machineTranslatedFields?.includes("tagline")) body.append(el("p", "description-translation-status", translate("detail.translation.translated")));
        }
        if (page.status) body.append(translationStatus(page.status));
        body.append(el("p", "description-text", page.overview));
    }
    body.tabIndex = -1;
    body.dataset.focus = "description";
    body.addEventListener("keydown", event => {
        const key = remoteKey(event);
        if (key !== "up" && key !== "down") return;
        event.preventDefault();
        const top = (readerScroll.motion(body)?.top ?? body.scrollTop) + (key === "down" ? 420 : -420);
        readerScroll.move(body, 0, Math.min(body.scrollHeight - body.clientHeight, Math.max(0, top)), 220);
    });
    // A late Details reply replaces the focused body, even partway through a step.
    const name = `item:${detail.id}:synopsis`;
    const focused = document.activeElement?.closest<HTMLElement>(".details-description-body");
    const previous = focused?.closest<HTMLElement>("[data-view]")?.dataset.view === name ? focused : undefined;
    const position = previous?.scrollTop ?? 0;
    const motion = previous && readerScroll.motion(previous);
    return {
        name, content: [root],
        afterPlace: () => {
            body.scrollTop = position;
            if (motion) readerScroll.resume(body, motion);
        },
        zones: [{ id: "description", layout: "column", items: [{ key: "description", element: body }] }],
        focus: { zone: "description", key: "description" }, back: () => state.closePanel(),
    };
}
