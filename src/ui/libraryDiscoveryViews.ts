import { holdsCollections } from "../contracts/v2/catalog.ts";
import type { CollectionSummary, LibraryCollections } from "../contracts/v2/discovery.ts";
import { groupedCount } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import type { View, Zone } from "./browseFocus.ts";
import { isCollectionRoute, libraryResults, newPages, newRoute, type Route, type RouteHandlers } from "./browseRoutes.ts";
import { actionButton, errorView, failureError, homeView, homeRows, lines, zoneNode } from "./browseViews.ts";
import { collectionArt, collectionPreview, collectionRowCards, collectionSpoken, countLine } from "./collectionCards.ts";
import { browseMediaType } from "./libraryBrowse.ts";
import { emptyState, pageOwner, recommendedLoading, type StateSymbol } from "./libraryStates.ts";
import type { DiscoveryState, LibrarySource } from "./libraryDiscovery.ts";
import { el } from "./screen.ts";
import { fitCentredLines } from "./textLayout.ts";
import { loadingMore } from "./catalogFeed.ts";
import { collectionHero, collectionMenu } from "./collectionHero.ts";
import { browsePage, panelFocus, shuffleAlert } from "./libraryBrowseViews.ts";

type LibraryRoute = Extract<Route, { kind: "library" }>;

/**
 * Collections and Browse captions are one tail-truncated line centred under the card (TVCollectionPosterCard.swift:108-123,
 * TVMediaCard.swift:258-276 at silo-apple 5780c84), so they are fitted once the page is laid out and again when the font loads.
 * Recommended's MediaCard captions are leading (MediaCard.swift:632-650), where Chromium's own ellipsis already matches.
 */
function fitCaptions(content: readonly HTMLElement[]): void {
    const fit = (): void => fitCentredLines(content.filter(node => node.isConnected).flatMap(node => [...node.querySelectorAll<HTMLElement>(".catalog-grid .browse-card-title, .catalog-grid .browse-card-subtitle")]));
    requestAnimationFrame(() => {
        fit();
        if (document.fonts.status !== "loaded") void document.fonts.ready.then(fit);
    });
}

export function discoveryView(route: LibraryRoute, state: DiscoveryState, handlers: RouteHandlers): View {
    const content: HTMLElement[] = [];
    const zones: Zone[] = [];
    const open = (title: string, source: LibrarySource): void => handlers.push(libraryResults(route.library, title, source));
    // TVLibraryGridView draws no mode pills; Up from Sort is the top bar.
    if (state.mode === "Browse") {
        const page = browsePage(route, state, handlers);
        fitCaptions(page.content);
        return { name: `library:${route.library.id}`, content: page.content, zones: page.zones, focus: panelFocus(state, route.library.type) ?? { zone: "controls", key: "sort" }, back: page.back ?? handlers.pop, ready: state.snapshot !== undefined };
    }
    const name = route.library.name;
    const ownedPage = (page: HTMLElement, label: string): void => {
        content.push(page);
        zones.push({ id: "page", layout: "row", up: "nav", items: [pageOwner(page, label)] });
    };
    const rows = state.mode === "Recommended" && state.data !== undefined ? homeRows(state.data.sections.filter(section => section.featured !== true)).filter(row => row.cards.length > 0 || (holdsCollections(row.section) && (row.section.collections?.length ?? 0) > 0)) : [];
    if (state.mode === "Recommended" && route.failure !== undefined && rows.length === 0) {
        // TVLibraryBrowseView.swift:54-56: with no rows, a failure is Apple's ErrorView. The tab is a root, so it offers no Go Back.
        return { ...errorView(`library:${route.library.id}`, failureError(route.failure, route.error), () => handlers.retry(route), undefined, handlers.signIn), back: handlers.pop };
    }
    if (state.mode === "Recommended" && state.data === undefined) {
        ownedPage(recommendedLoading(name), translate("library.loadingNamed", { name }));
    } else if (state.mode === "Recommended" && rows.length === 0 && state.data !== undefined) {
        // TVLibraryBrowseView.emptyHint (:95-118) with the bottom incomplete note (:85-90).
        const symbol: StateSymbol = state.data.scoped !== true && route.library.type === "series" ? "tv" : state.data.scoped !== true && browseMediaType(route.library.type) === "audiobook" ? "book.closed" : "film.stack";
        const title = translate(state.data.incomplete === true ? "library.error.someShelvesTitle" : state.data.scoped === true ? "library.noTitlesForTab" : "library.emptyNamed", { name });
        const page = el("div", "library-recommended-state");
        page.append(emptyState(symbol, title, translate(state.data.scoped === true ? "library.noTitlesForTabBody" : "library.emptyNamedBody")));
        ownedPage(page, translate("library.emptyNamed", { name }));
        if (state.data.incomplete === true) content.push(el("p", "library-incomplete", translate("library.error.someShelvesOpenBrowse")));
    } else if (state.mode === "Collections" && (route.failure !== undefined || state.data === undefined || collectionCount(state.data.collections) === 0)) {
        // TVLibraryCollectionsView.emptyContent (:139-158): a clear area while loading, and the empty state for none or a failed read.
        const page = el("div", "library-collections-state");
        const loadingCollections = state.data === undefined && route.failure === undefined;
        if (!loadingCollections) page.append(emptyState("square.stack", translate("collections.empty"), translate("collections.emptyBody")));
        ownedPage(page, translate(loadingCollections ? "library.loadingCollections" : "collections.empty"));
    } else if (state.mode === "Recommended" && state.data !== undefined) {
        rows.forEach(({ section }) => {
            const row = homeView([], [section], { ...handlers.context, libraryId: route.library.id }, {
                expand: value => open(value.title, { kind: "section", id: value.id, isCollection: value.sectionType === "collection" }),
                search: handlers.openSearch,
                library: library => handlers.push(newRoute({ kind: "library", library, pages: newPages() })),
                chooseProfile: handlers.chooseProfile,
                collectionCards: (collections, rowTitle) => collectionRowCards(collections, rowTitle, handlers, route.library),
            });
            content.push(...row.content);
            zones.push(...row.zones);
        });
        // TVLibraryBrowseView.swift:84-89: the overlay that says a narrowed shelf is short.
        if (state.data.incomplete === true) content.push(el("p", "library-incomplete", translate("library.error.someShelvesOpenBrowse")));
    } else if (state.mode === "Collections" && state.data !== undefined) {
        const collections = state.data.collections;
        const groups = collections?.groups ?? [];
        const types = new Map((collections?.collections ?? []).map(collection => [collection.id, collection.collectionType]));
        const blocks = groups.map(group => ({ ...group, ungrouped: false }));
        const grouped = new Set(groups.filter(group => group.kind === "admin").flatMap(group => group.collections.map(collection => collection.id)));
        const remaining = collections?.ungrouped?.collections ?? (collections?.collections ?? []).filter(collection => !grouped.has(collection.id));
        const ordered = [...blocks, { id: "ungrouped", name: "", kind: "admin" as const, sortOrder: collections?.ungrouped?.sortOrder ?? 9999, collections: remaining, ungrouped: true }].sort((a, b) => a.sortOrder - b.sortOrder);
        for (const group of ordered) {
            if (group.kind === "admin" || group.kind === "user_collections" || group.kind === "unknown") collectionRow(group.id, group.name, group.collections, group.kind === "user_collections" ? "user_collections" : "admin", true, types);
        }
    }
    const firstZone = zones.find(zone => zone.id.startsWith("section:") && zone.items.length > 0) ?? zones.find(zone => zone.items.length > 0);
    const first = firstZone?.items[0];
    fitCaptions(content);
    return { name: state.data === undefined && route.failure === undefined ? "library:loading" : `library:${route.library.id}`, content, zones, focus: first === undefined ? { zone: "nav", key: route.library.type === "series" ? "series" : "movies" } : { zone: firstZone?.id ?? "nav", key: first.key }, back: handlers.pop };

    function collectionRow(id: string, title: string, collections: readonly CollectionSummary[], groupKind: "admin" | "user_collections", grid: boolean, types: ReadonlyMap<string, string | undefined>): void {
        if (collections.length === 0) return;
        const items = collections.map(collection => {
            const item = actionButton(`collection:${collection.id}`, "", () => open(collection.title, groupKind === "user_collections"
                ? { kind: "collection", id: collection.id, groupKind }
                : { kind: "collection", id: collection.id, groupKind, opener: collection,
                    curated: state.data?.collections?.collections.find(full => full.id === collection.id) }));
            item.element.classList.add("browse-card", "discovery-collection", ...(grid ? ["collection-poster"] : []));
            item.element.setAttribute("data-collage", String(collection.posterIsCollage));
            const art = collectionArt(collection, grid ? "browse-art" : "discovery-collection-art", handlers.context.baseUrl);
            item.element.setAttribute("aria-label", collectionSpoken(collection));
            item.element.append(art, el("span", grid ? "browse-card-title" : "discovery-collection-name", collection.title));
            if (!grid) item.element.append(el("span", "discovery-collection-count", translate("library.titleCount", { count: collection.itemCount, count_text: groupedCount(collection.itemCount) })));
            else if (collection.itemCount > 0) item.element.append(el("span", "browse-card-subtitle", countLine(collection.itemCount, types.get(collection.id))));
            item.element.addEventListener("focus", () => handlers.context.preview?.(collectionPreview(collection), translate("library.collections")));
            return item;
        });
        if (!grid) items.push(actionButton("collections:all", "See All", () => handlers.mode(route, "Collections")));
        const block = el("section", "browse-section");
        block.setAttribute("data-section", `collections:${id}`);
        const columns = (handlers.context.posterScale?.() ?? 1) < 1 ? 7 : handlers.gridColumns;
        const cards = zoneNode(grid ? "catalog-grid discovery-collection-grid" : "browse-row", items);
        if (grid) cards.style.setProperty("--collection-columns", String(columns));
        if (title !== "") block.append(el("h2", grid ? "collection-group-title" : "browse-section-title", title));
        block.append(cards);
        content.push(block);
        zones.push({ id: `collections:${id}`, layout: grid ? "grid" : "row", columns: grid ? columns : 3, items });
    }
}

function collectionCount(collections: LibraryCollections | undefined): number {
    return (collections?.collections.length ?? 0) + (collections?.groups ?? []).reduce((sum, group) => sum + group.collections.length, 0) + (collections?.ungrouped?.collections.length ?? 0);
}

export function resultsView(route: Extract<Route, { kind: "libraryResults" }>, grid: { content: HTMLElement[]; zones: Zone[] }, handlers: RouteHandlers): View {
    const page = isCollectionRoute(route) ? route.snapshot?.page : route.pages.page;
    if (route.placement) {
        const model = route.placement;
        const { hero, wash, controls, shuffle } = collectionHero(page, model, handlers);
        const name = `results:${route.library.id}:${route.title}`;
        wash.inert = false;
        wash.removeAttribute("aria-hidden");
        for (const node of grid.content) if (node.classList.contains("browse-grid")) {
            node.classList.remove("catalog-grid");
            node.style.removeProperty("width");
            node.inert = false;
            node.removeAttribute("aria-hidden");
            node.classList.add("collection-detail-grid");
            node.style.setProperty("--collection-detail-columns", String(handlers.gridColumns));
        }
        grid.zones = grid.zones.map(zone => zone.id === "grid" ? { ...zone, columns: handlers.gridColumns } : zone);
        const content = [wash, hero, ...grid.content];
        const zones: Zone[] = [{ id: "controls", layout: "row", items: controls }, ...grid.zones];
        const first = grid.zones[0]?.items[0];
        let focus = shuffle ? { zone: "controls", key: "shuffle" } : first ? { zone: "grid", key: first.key } : undefined;
        if (!page) {
            const spinner = loadingMore();
            const owner = pageOwner(spinner, translate("common.loading"));
            content.push(spinner);
            zones.push({ id: "loading", layout: "row", items: [owner] });
            focus ??= { zone: "loading", key: owner.key };
        } else if (!page.items.length) {
            const title = translate("collections.emptyItemsTitle");
            const empty = emptyState("square.stack", title,
                translate(model.source.personal && !route.library.id ? "collections.emptyItemsHint" : "collections.emptyItemsBody"));
            const owner = model.source.personal && route.library.id ? pageOwner(empty, title)
                : actionButton("back", translate("common.back"), handlers.pop);
            if (owner.element !== empty) empty.append(owner.element);
            content.push(empty);
            zones.push({ id: "empty", layout: "row", items: [owner] });
            focus = { zone: "empty", key: owner.key };
        }
        if (route.failure !== undefined) {
            const retry = actionButton("retry", translate("shell.errorView.tryAgain"), () => handlers.retry(route));
            content.push(...lines([route.failure], "error"), zoneNode("browse-actions", [retry]));
            zones.push({ id: "retry", layout: "row", items: [retry] });
        }
        const alert = shuffleAlert(content, zones, handlers);
        if (alert !== undefined) return { name, ...alert, focus: { zone: "panel", key: "alert-ok" }, back: alert.back ?? handlers.pop };
        const view = { name, content, zones, focus, back: handlers.pop };
        return model.menuVisible ? collectionMenu(view, model) : view;
    }
    const back = actionButton("back", translate("common.back"), handlers.pop);
    const controls = [back];
    if (route.failure !== undefined) controls.push(actionButton("retry", translate("common.tryAgain"), () => handlers.retry(route)));
    const first = grid.zones.find(zone => zone.items.length > 0);
    return { name: `results:${route.library.id}:${route.title}`, content: [el("h1", "browse-title", route.title), zoneNode("browse-actions", controls), ...(route.failure === undefined ? [] : lines([route.failure], "error")), ...(grid.zones[0]?.items.length === 0 ? lines(route.source.kind === "collection" ? [translate("collections.emptyItemsTitle"), translate("collections.emptyItemsBody")] : ["No titles"]) : []), ...grid.content], zones: [{ id: "actions", layout: "row", items: controls }, ...grid.zones], focus: first?.items[0] === undefined ? { zone: "actions", key: "back" } : { zone: first.id, key: first.items[0].key }, back: handlers.pop };
}
