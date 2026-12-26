import type { RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import type { Card, CatalogPage } from "../contracts/v2/catalog.ts";
import type { CatalogQueryRequest } from "../contracts/v2/discovery.ts";
import type { FocusItem, View, Zone } from "./browseFocus.ts";
import type { ErrorState } from "./browseRoutes.ts";
import { PAGE_SIZE, type Route, type RouteHandlers } from "./browseRoutes.ts";
import { actionButton, errorView, FAILURE_ICON, recoveryActions, searchState, zoneNode } from "./browseViews.ts";
import { feedGrid } from "./catalogFeed.ts";
import { activeFacetCount, type BrowseFilter } from "./libraryBrowse.ts";
import { browseControls, browseOverlay, noFilterMatches, panelFocus } from "./libraryBrowseViews.ts";
import { artworkMark } from "./defaultArtwork.ts";
import { integerText } from "../i18n/numbers.ts";
import { type MessageKey, translate } from "../i18n/translate.ts";
import { errorHeadline, errorMessage, failureState } from "./errorState.ts";
import { navigationIcon } from "./navigationIcon.ts";
import { el } from "./screen.ts";

export type PersonalSource = "watchlist" | "favorites" | "history";
export type PersonalFilter = "movie" | "series" | "audiobook";
const PERSONAL_TITLE_KEYS: Readonly<Record<PersonalSource, MessageKey>> = { watchlist: "personal.watchlist.title", favorites: "personal.favorites.title", history: "personal.history.title" };
export const personalTitle = (source: PersonalSource): string => translate(PERSONAL_TITLE_KEYS[source]);

/** Only the saved list supplies cards. Catalog IDs affect display, never membership. */
export function arrangeWatchlist(saved: readonly Card[], ids: readonly string[], filter: BrowseFilter): readonly Card[] {
    const filtered = activeFacetCount(filter) > 0;
    if (filter.sort === undefined) {
        if (!filtered) return saved;
        const matches = new Set(ids);
        return saved.filter(card => matches.has(card.id));
    }
    const remaining = new Map(saved.map(card => [card.id, card]));
    const sorted: Card[] = [];
    for (const id of ids) {
        const card = remaining.get(id);
        if (card !== undefined) {
            sorted.push(card);
            remaining.delete(id);
        }
    }
    return filtered ? sorted : sorted.concat([...remaining.values()]);
}

/** PersonalMediaSection.available & resolved (silo-apple FavoritesView.swift:5-53): Audiobooks only while audiobooks are shown. */
export function availablePersonalFilters(source: PersonalSource, audiobooksEnabled: boolean): readonly PersonalFilter[] {
    if (source !== "favorites") return ["movie", "series"];
    return audiobooksEnabled ? ["movie", "series", "audiobook"] : ["movie", "series"];
}

export function matchesPersonalFilter(card: Card, filter: PersonalFilter): boolean {
    return filter === "movie" ? card.type === "movie" : filter === "audiobook" ? card.type === "audiobook" : card.type === "series" || card.type === "episode";
}

export function resolvePersonalFilter(filter: PersonalFilter, audiobooksEnabled: boolean): PersonalFilter {
    return filter === "audiobook" && !audiobooksEnabled ? "movie" : filter;
}

export function personalQuery(source: PersonalSource, filter: PersonalFilter, cursor?: string): CatalogQueryRequest {
    // Omit sort/order: each source's native default defines the fenced ordering.
    return { source, ...(source === "history" ? {} : { type: source === "favorites" && filter !== "audiobook" ? filter : "video" }), limit: source === "history" ? 60 : PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) };
}
export function readPersonalPage(source: PersonalSource, filter: PersonalFilter, cursor: string | undefined, onRawItems?: (items: readonly Card[]) => void): RequestSpec<CatalogPage> {
    if (source === "history") return operations.queryCatalogItems(personalQuery(source, filter, cursor));
    const spec = operations.listPersonalItems(source, { limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
    return { ...spec, decode: value => {
        const page = spec.decode(value);
        onRawItems?.(page.items);
        // Apple's FavoritesView filters the stored list without changing its order.
        const items = source === "favorites"
            ? page.items.filter(card => matchesPersonalFilter(card, filter))
            : page.items;
        return { ...page, items, total: items.length };
    } };
}

/** CatalogGrid.loadMoreLead: the card this far from the end asks for the next page. */
const LOAD_LEAD = 6;
/** Apple tvOS WatchlistView / FavoritesView: eight 176-point posters in a 1760-point safe width. */
const DENSE_COLUMNS = 8;
const DENSE_WIDTH = 1760;
const DENSE_POSTER = 176;
/** History adds 48-point content padding inside the TV's 80-point safe area. */
const HISTORY_COLUMNS = 6;
const HISTORY_WIDTH = 1664;

type PersonalRoute = Extract<Route, { kind: "personal" }>;

/** A failed continuation can be retriggered only if an observed end card can leave the viewport. */
export function personalEndCanReenter(root: HTMLElement): boolean {
    const viewport = root.querySelector<HTMLElement>(".skyline-content");
    if (viewport === null) return false;
    const bounds = viewport.getBoundingClientRect();
    const maxScroll = viewport.scrollHeight - viewport.clientHeight;
    return [...viewport.querySelectorAll<HTMLElement>(".personal-grid .browse-card")].slice(-LOAD_LEAD).some(card => {
        const rect = card.getBoundingClientRect();
        return rect.top + viewport.scrollTop > bounds.bottom || rect.bottom + viewport.scrollTop - maxScroll < bounds.top;
    });
}

function statusOwner(className: string, label: string, text?: string): FocusItem {
    const element = el("button", className, text);
    element.type = "button";
    element.setAttribute("data-focus", "status");
    if (label !== "") element.setAttribute("aria-label", label);
    return { key: "status", element };
}

function emptyOwner(title: string, subtitle: string, icon: string): FocusItem {
    const owner = statusOwner("personal-empty", title);
    const mark = navigationIcon(icon);
    mark.classList.add("personal-empty-icon");
    owner.element.append(mark, el("span", "personal-empty-title", title), el("span", "personal-empty-subtitle", subtitle));
    return owner;
}

const SECTION_EMPTY: Readonly<Record<PersonalFilter, { readonly filterKey: MessageKey; readonly emptyKey: MessageKey }>> = {
    movie: { filterKey: "personal.filter.movies", emptyKey: "personal.favorites.noMovies" },
    series: { filterKey: "personal.filter.tvShows", emptyKey: "personal.favorites.noTvShows" },
    audiobook: { filterKey: "personal.filter.audiobooks", emptyKey: "personal.favorites.noAudiobooks" },
};

function sectionEmpty(filter: PersonalFilter): HTMLElement {
    const node = el("div", "personal-section-empty");
    const mark = filter === "audiobook"
        ? artworkMark("book.closed", "personal-section-icon")
        : (() => {
            const icon = navigationIcon(filter === "series" ? "series" : "movies");
            icon.classList.add("personal-section-icon");
            return icon;
        })();
    node.append(mark, el("p", "personal-section-title", translate(SECTION_EMPTY[filter].emptyKey)), el("p", "personal-section-subtitle", translate("personal.favorites.emptyAnyBody")));
    return node;
}

function savedFilters(route: PersonalRoute, activeFilter: PersonalFilter, handlers: RouteHandlers): FocusItem[] {
    const audiobooksEnabled = handlers.audiobooksEnabled?.() ?? false;
    return availablePersonalFilters(route.source, audiobooksEnabled).map(filter => {
        const item = actionButton(`filter:${filter}`, translate(SECTION_EMPTY[filter].filterKey), () => handlers.personalFilter(route, filter));
        item.element.setAttribute("aria-pressed", String(activeFilter === filter));
        return item;
    });
}

/** Apple ErrorView: Watchlist and Favorites are root tabs (empty router path) so they omit Go Back; History is pushed and keeps it. */
function errorPage(route: PersonalRoute, handlers: RouteHandlers): View {
    const error: ErrorState = route.error ?? failureState(route.failure ?? "");
    const page = searchState(errorHeadline(error), errorMessage(error), "personal-failure", FAILURE_ICON);
    page.setAttribute("role", "alert");
    const items = recoveryActions(
        error,
        actionButton("retry", translate("shell.errorView.tryAgain"), () => handlers.retry(route)),
        route.source === "history" ? actionButton("go-back", translate("player.goBack"), handlers.pop) : undefined,
        handlers.signIn === undefined ? undefined : actionButton("sign-in", translate("settings.accounts.signInAgain"), handlers.signIn),
    );
    page.appendChild(zoneNode("browse-actions", items));
    const pageNode = el("div", "personal-page");
    pageNode.append(page);
    return { name: `personal:${route.source}`, content: [pageNode], zones: [{ id: "status", layout: "column", items }], focus: { zone: "status", key: items[0]?.key ?? "retry" }, back: handlers.pop };
}

function shownError(route: PersonalRoute, page: CatalogPage | undefined): boolean {
    return (route.failure !== undefined || route.error !== undefined) && (page === undefined || page.items.length === 0);
}

/** HistoryViewModel.countLabel: the exact total, or a lower bound while another page remains. */
function historyCount(page: CatalogPage): string {
    const count = (page.totalExact ? page.total : undefined) ?? page.items.length;
    const lowerBound = !page.totalExact && page.nextCursor !== undefined;
    return translate(lowerBound ? "collections.itemCountMore" : "collections.itemCount", { count, count_text: integerText(count) });
}

function continuousGrid(route: PersonalRoute, handlers: RouteHandlers, columns: number, posterWidth: number, gridWidth: number): { content: HTMLElement[]; zones: Zone[] } {
    const page = route.pages.page;
    if (page === undefined) return { content: [], zones: [] };
    const { preview, ...context } = handlers.context;
    void preview;
    // HistoryView's CatalogGrid captions with CardYears; tvOS Watchlist and Favorites pass MediaCard the year alone.
    const grid = feedGrid(route.pages, page, { ...context, seriesYears: route.source === "history" }, LOAD_LEAD, handlers.busy, () => handlers.morePersonal(route), columns, posterWidth, gridWidth);
    if (posterWidth === DENSE_POSTER) grid.content[0]?.classList.add("personal-grid");
    if (route.failure !== undefined) {
        const retry = actionButton("retry", translate("shell.errorView.tryAgain"), () => handlers.retry(route));
        grid.content.push(zoneNode("browse-actions", [retry]));
        grid.zones.push({ id: "status", layout: "row", items: [retry] });
    }
    return grid;
}

/** Watchlist and Favorites, from Apple's tvOS grids at silo-apple 9723df0. One scrolling grid, like CatalogGrid's append path. */
function savedListView(route: PersonalRoute, handlers: RouteHandlers): View {
    const title = personalTitle(route.source);
    const page = route.pages.page;
    const activeFilter = resolvePersonalFilter(route.filter, handlers.audiobooksEnabled?.() ?? false);
    const arrangementError = route.watchlist !== undefined && page !== undefined ? route.error : undefined;
    if (arrangementError === undefined && shownError(route, page)) return errorPage(route, handlers);
    const content: HTMLElement[] = [];
    const zones: Zone[] = [];
    const wholeEmpty = page !== undefined && page.items.length === 0 && route.elsewhere !== true;
    if (page === undefined) {
        const status = statusOwner("personal-loading", translate(route.source === "watchlist" ? "personal.watchlist.loading" : "personal.favorites.loading"));
        content.push(status.element);
        zones.push({ id: "status", layout: "row", items: [status] });
    } else if (wholeEmpty) {
        const copy = route.source === "watchlist"
            ? { title: translate("personal.watchlist.empty"), subtitle: translate("personal.watchlist.emptyTapHint"), icon: "watchlist" }
            : { title: translate("personal.favorites.empty"), subtitle: translate("personal.favorites.emptyTapHint"), icon: "favorites" };
        const status = emptyOwner(copy.title, copy.subtitle, copy.icon);
        content.push(status.element);
        zones.push({ id: "status", layout: "row", items: [status] });
    } else {
        content.push(el("h1", "browse-title", title));
        if (route.watchlist !== undefined) {
            const controls = browseControls(route, route.watchlist, handlers);
            content.push(zoneNode("browse-controls", controls.items));
            zones.push({ ...controls, down: arrangementError !== undefined ? "status" : page.items.length === 0 ? "empty" : "grid" });
        }
        if (route.source === "favorites") {
            const filters = savedFilters(route, activeFilter, handlers);
            content.push(zoneNode("personal-filters", filters));
            zones.push({ id: "filters", layout: "row", down: "grid", items: filters });
        }
        if (arrangementError !== undefined) {
            const failure = errorView("personal:watchlist", arrangementError, () => handlers.retry(route), undefined, handlers.signIn);
            content.push(...failure.content);
            zones.push(...failure.zones.map(zone => ({ ...zone, up: "controls" })));
        } else if (page.items.length === 0 && route.watchlist !== undefined) {
            const empty = noFilterMatches(route, route.watchlist.filter, handlers);
            content.push(empty.element);
            zones.push(empty.zone);
        } else if (page.items.length === 0) content.push(sectionEmpty(activeFilter));
        else {
            const grid = continuousGrid(route, handlers, DENSE_COLUMNS, DENSE_POSTER, DENSE_WIDTH);
            content.push(...grid.content);
            zones.push(...grid.zones.map(zone => ({ ...zone, up: route.source === "favorites" ? "filters" : "controls" })));
        }
    }
    const filters = zones.find(zone => zone.id === "filters" && zone.items.length > 0);
    const grid = zones.find(zone => zone.id === "grid" && zone.items.length > 0);
    const preferred = route.source === "favorites" && page !== undefined && route.failure === undefined && route.error === undefined ? filters : grid;
    const zone = preferred ?? zones.find(candidate => candidate.items.length > 0);
    const item = zone?.id === "filters" ? zone.items.find(candidate => candidate.key === `filter:${activeFilter}`) ?? zone.items[0] : zone?.items[0];
    const pageNode = el("div", "personal-page");
    const overlay = route.watchlist && browseOverlay(route, route.watchlist, handlers, [pageNode], zones);
    const focus = route.watchlist && panelFocus(route.watchlist, "watchlist");
    return {
        name: `personal:${route.source}`, prepare: () => pageNode.append(...content),
        content: overlay?.content ?? [pageNode], zones: overlay?.zones ?? zones,
        focus: focus ?? (zone === undefined || item === undefined ? undefined : { zone: zone.id, key: item.key }),
        back: overlay?.back ?? handlers.pop,
    };
}

/** HistoryView: a pushed catalog grid with a count, not the dense personal grid. */
function historyView(route: PersonalRoute, handlers: RouteHandlers): View {
    const page = route.pages.page;
    if (shownError(route, page)) return errorPage(route, handlers);
    const content: HTMLElement[] = [];
    const zones: Zone[] = [];
    if (page === undefined) {
        const status = statusOwner("personal-loading", "");
        content.push(status.element);
        zones.push({ id: "status", layout: "row", items: [status] });
    } else if (page.items.length === 0) {
        const status = emptyOwner(translate("personal.history.empty"), translate("personal.history.emptyBody"), "history");
        content.push(status.element);
        zones.push({ id: "status", layout: "row", items: [status] });
    } else {
        const count = el("p", "personal-count", historyCount(page));
        const columns = (handlers.context.posterScale?.() ?? 1) > 1 ? 5 : HISTORY_COLUMNS;
        const grid = continuousGrid(route, handlers, columns, 260, HISTORY_WIDTH);
        content.push(count, ...grid.content);
        zones.push(...grid.zones);
    }
    const zone = zones.find(candidate => candidate.items.length > 0);
    const item = zone?.items[0];
    const pageNode = el("div", "personal-page");
    return { name: "personal:history", prepare: () => pageNode.append(...content), content: [pageNode], zones, focus: zone === undefined || item === undefined ? undefined : { zone: zone.id, key: item.key }, back: handlers.pop };
}

export function personalView(route: PersonalRoute, handlers: RouteHandlers): View {
    if (route.source === "watchlist" || route.source === "favorites") return savedListView(route, handlers);
    if (route.source !== "history") {
        const unexpected: never = route.source;
        throw new Error(unexpected);
    }
    const view = historyView(route, handlers);
    view.content[0]?.classList.add("skyline-content");
    return { ...view, content: [el("h1", "browse-title section-catalog-title", personalTitle("history")), ...view.content] };
}
