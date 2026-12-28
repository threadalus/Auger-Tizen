import type { CatalogPage } from "../contracts/v2/catalog.ts";
import { boxSetNextMovie } from "../contracts/v2/boxSets.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { audiobookView } from "./audiobookView.ts";
import { audiobookLoadingView } from "./audiobookLoading.ts";
import { actionButton, errorView, failureError, heading, homeView, lines, pagedGrid, sectionTitle, statusView, zoneNode } from "./browseViews.ts";
import { itemView, seasonView, withDetailsAlert } from "./browseDetails.ts";
import { detailsLoadingView } from "./detailsLoading.ts";
import { discoveryState } from "./libraryDiscovery.ts";
import { collectionRowCards } from "./collectionCards.ts";
import { discoveryView, resultsView } from "./libraryDiscoveryViews.ts";
import { feedGrid, stopFeed } from "./catalogFeed.ts";
import { personalView } from "./personalLists.ts";
import { recommendationsView } from "./recommendationsView.ts";
import { watchPartyView } from "./watchParty.ts";
import { liveTVView } from "./liveTVScreen.ts";
import { calendarView } from "./calendarView.ts";
import { boxSetView } from "./boxSetView.ts";
import { el, loadingSpinner, loadingWordmark } from "./screen.ts";
import { translate } from "../i18n/translate.ts";
import { hasData } from "./browseNavigation.ts";
import {
    isPersonalCollection,
    newPages,
    newRoute,
    pageLoadingView,
    PAGE_SIZE,
    type Pages,
    type Route,
    type RouteHandlers,
} from "./browseRoutes.ts";

export function routeView(current: Route, handlers: RouteHandlers): View {
    if (current.kind === "for_you") return recommendationsView(current, handlers);
    if (current.kind === "watchParty") return watchPartyView(current.watchParty, handlers.pop, handlers.context.baseUrl, handlers.context.spoilers?.());
    const { context, pop } = handlers;
    if (current.kind === "live") return liveTVView(current.live, handlers);
    if (current.kind === "calendar") return calendarView(current.calendar, handlers.calendar(current));
    const back = current.kind === "home" ? undefined : pop;
    const escape = back === undefined ? actionButton("profiles", translate("account.profiles"), handlers.chooseProfile) : actionButton("back", translate("common.back"), back);
    if (current.kind === "personal") return personalView(current, handlers);
    if (current.kind === "library") {
        if (current.library.type === "music") return statusView(`library:${current.library.id}`, translate("library.kind.music"), ["Music browsing is not available on this TV."], [escape], back);
        current.discovery ??= discoveryState();
        return discoveryView(current, current.discovery, handlers);
    }
    if (current.failure !== undefined && !hasData(current)) {
        return errorView(`${current.kind}:failed`, failureError(current.failure, current.error), () => handlers.retry(current), back, handlers.signIn, current.kind === "home" ? handlers.manageServers : undefined);
    }
    switch (current.kind) {
        case "home": {
            if (current.data === undefined) return pageLoadingView("home:loading", translate("home.loading"));
            const view = homeView(current.data.libraries, current.data.sections, context, {
                expand: section => handlers.push(newRoute({ kind: "homeSection", id: section.id, title: sectionTitle(section), continuing: section.sectionType === "continue_watching", isCollection: section.sectionType === "collection", pages: newPages(), pendingIndex: undefined })),
                search: handlers.openSearch,
                library: (library) => handlers.push(newRoute({ kind: "library", library, pages: newPages() })),
                chooseProfile: handlers.chooseProfile,
                collectionCards: (section, rowTitle) => collectionRowCards(section, rowTitle, handlers),
                dismisses: true,
            });
            // Apple tvOS HomeView shows only the feed while it has rows, whether a refresh is running or failed;
            // with no rows, a failure is the whole page.
            if (current.failure !== undefined && view.zones.every(zone => zone.id === "empty")) {
                return errorView("home:failed", failureError(current.failure, current.error), () => handlers.retry(current), back, handlers.signIn, handlers.manageServers);
            }
            return view;
        }
        case "homeSection":
            if (current.pages.page !== undefined) {
                const contents = grid(current, current.pages, current.pages.page, { ...handlers, context: { ...context, continueWatching: current.continuing } });
                const actions = [escape, ...(current.failure === undefined ? [] : [actionButton("retry", translate("common.tryAgain"), () => handlers.retry(current))])];
                return {
                    name: `homeSection:${current.id}`,
                    content: [el("h1", "browse-title", current.title), ...contents.content,
                        ...lines(current.failure === undefined ? (current.pages.page.items.length === 0 ? ["No titles available."] : []) : [current.failure], current.failure === undefined ? "info" : "error"), zoneNode("browse-actions", actions)],
                    zones: [...contents.zones, { id: "actions", layout: "row", items: actions }],
                    focus: contents.zones[0]?.items[0] === undefined ? { zone: "actions", key: "back" } : { zone: "grid", key: contents.zones[0].items[0].key }, back: pop,
                };
            }
            break;
        case "resume":
            break;
        case "libraryResults":
            if (isPersonalCollection(current)) {
                const page = current.snapshot?.page;
                if (page === undefined) break;
                const columns = handlers.gridColumns;
                const grid = feedGrid(current, page, { ...context, seriesYears: true }, columns, handlers.busy, () => handlers.moreCollection(current), columns, 220);
                if (current.failure !== undefined || handlers.shuffle?.failure !== undefined || current.placement?.menuVisible) stopFeed(current);
                return resultsView(current, grid, handlers);
            } else if (current.pages.page !== undefined) {
                return resultsView(current, grid(current, current.pages, current.pages.page, handlers), handlers);
            }
            break;
        case "item":
            if (current.data !== undefined) {
                const episodeId = current.seriesContext?.episodeId;
                const view = itemView(current.data.details?.detail ?? current.data.detail, current.data.seasons, {
                    ...context, open: destination => context.open(destination.kind === "season" && episodeId !== undefined ? { ...destination, episodeId } : destination),
                }, handlers.play, pop, current.data.details, current.data.boxSet, current.data.collections);
                return withDetailsAlert(withNote(view, current.failure), current.data.details);
            }
            break;
        case "audiobook":
            if (current.data !== undefined) {
                return withDetailsAlert(withNote(audiobookView(current.data.book, {
                    context,
                    details: current.data.details,
                    pickerOpen: current.picker === true,
                    setPicker: open => handlers.audiobookPicker(current, open),
                    descriptionOpen: current.description === true,
                    setDescription: open => handlers.audiobookDescription(current, open),
                    play: handlers.playAudiobook,
                    back: pop,
                }), current.failure), current.data.details);
            }
            break;
        case "boxSet":
            if (current.data !== undefined) {
                const detail = current.data;
                return boxSetView(detail, context, () => {
                    const next = boxSetNextMovie(detail);
                    if (next !== undefined) handlers.push(newRoute({ kind: "resume", id: next.id, title: next.title }));
                }, pop);
            }
            break;
        case "season":
            if (current.data !== undefined) {
                return withDetailsAlert(withNote(seasonView(`season:${current.seriesId}:${current.seasonNumber}`, current.title, current.data.episodes, context, pop, handlers.play, current.data.details?.detail ?? current.data.detail, current.data.details), current.failure), current.data.details);
            }
    }
    if (current.kind === "item") return detailsLoadingView(current, context, pop);
    if (current.kind === "audiobook") return audiobookLoadingView(current, context, pop);
    // Other routes keep the slow note. Home returned above: a loading page labelled "Loading home".
    const waiting = current.slow ? ["Still waiting for the server."] : [];
    return browseLoadingView(`${current.kind}:loading`, translate("common.loading"), waiting, [escape], back);
}

function browseLoadingView(name: string, title: string, texts: readonly string[], buttons: readonly FocusItem[], back: (() => void) | undefined): View {
    const container = el("div", "browse-loading");
    container.append(loadingWordmark(), loadingSpinner(), heading(title), ...lines(texts, "info"), zoneNode("browse-actions", buttons));
    return {
        name,
        content: [container],
        zones: [{ id: "status", layout: "row", items: buttons }],
        focus: buttons[0] === undefined ? undefined : { zone: "status", key: buttons[0].key },
        back,
    };
}

function grid(current: Route, pages: Pages, page: CatalogPage, handlers: RouteHandlers): ReturnType<typeof pagedGrid> {
    return pagedGrid(
        {
            page,
            index: pages.index,
            pageSize: current.kind === "libraryResults" && current.source.kind === "collection" ? 60 : PAGE_SIZE,
            loading: handlers.busy,
            previous: () => handlers.turn(current, pages, -1),
            next: () => handlers.turn(current, pages, 1),
        },
        current.kind === "libraryResults" && current.source.kind === "collection"
            ? { ...handlers.context, seriesYears: true, overlays: handlers.context.cardOverlays?.(), posterWidth: 220 * (handlers.context.posterScale?.() ?? 1) }
            : { ...handlers.context, seriesYears: true },
    );
}

/** A failed refresh or page turn keeps what is shown and says why above it. */
function withNote(view: View, failure: string | undefined): View {
    if (failure === undefined) {
        return view;
    }
    const note = el("p", "browse-text browse-error", failure);
    note.setAttribute("role", "alert");
    return { ...view, content: [note, ...view.content] };
}
