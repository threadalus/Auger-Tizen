import type { Card } from "../contracts/v2/catalog.ts";
import type { Pages, Route, RouteHandlers } from "./browseRoutes.ts";
import type { FocusItem, View, Zone } from "./browseFocus.ts";
import type { CollectionShuffleScope } from "./profileHomeLayout.ts";
import { collectionShuffleButton, shuffleAlert } from "./libraryBrowseViews.ts";
import { actionButton, cardItem, errorView, failureError, type ViewContext } from "./browseViews.ts";
import { loadingMore } from "./catalogFeed.ts";
import { isolated, markEnglishOnly } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import { emptyState } from "./libraryStates.ts";
import { el } from "./screen.ts";
import { sectionCountLabel, type SectionSnapshot } from "./sectionCatalogState.ts";

/** A route's own failure note: keyed text reads in the shown language, the rest is English whatever the page is. */
function failureNote(text: string): HTMLElement {
    const note = el("p", "browse-text", text);
    markEnglishOnly(note, text);
    return note;
}

const MIN_GRID_WIDTH = 1664;
const POSTER_WIDTH = 260;
const COLUMN_GAP = 40;

export type SectionRoute = Extract<Route, { kind: "homeSection" }> | (Extract<Route, { kind: "libraryResults"; pages: Pages }> & { source: { readonly kind: "section"; readonly id: string } });

export function isSectionRoute(route: Route): route is SectionRoute {
    return route.kind === "homeSection" || (route.kind === "libraryResults" && route.source.kind === "section");
}

/** One retained grid per expanded row; the route's existing load owner publishes its snapshot. */
export class SectionCatalog {
    snapshot: SectionSnapshot | undefined;
    shuffleScope: CollectionShuffleScope | undefined;
    shuffleLookup: AbortController | undefined;
    private grid = el("div", "browse-grid section-catalog-grid");
    private cards: readonly Card[] = [];
    private items: FocusItem[] = [];
    private observer: IntersectionObserver | undefined;
    private dirty = false;
    private overlays: ReturnType<NonNullable<ViewContext["cardOverlays"]>>;
    private scale = 0;
    private hidesImages = false;

    stop(): void { this.observer?.disconnect(); this.observer = undefined; }
    invalidate(): void { this.dirty = true; }

    view(route: SectionRoute, context: ViewContext, busy: boolean, back: () => void, retry: () => void, more: () => void, signIn?: () => void, shuffle?: RouteHandlers["shuffle"]): View {
        this.stop();
        const title = el("h1", "section-catalog-title", route.title);
        const page = route.pages.page;
        const scale = context.posterScale?.() ?? 1;
        const columns = scale > 1 ? 5 : 6;
        const width = Math.max(MIN_GRID_WIDTH, columns * POSTER_WIDTH * scale + (columns - 1) * COLUMN_GAP);
        const overlays = context.cardOverlays?.();
        const hidesImages = context.spoilers?.().hidesImages ?? false;
        const name = route.kind === "homeSection" ? `homeSection:${route.id}` : `libraryResults:${route.library.id}:${route.source.id}`;
        const content: HTMLElement[] = [title];
        if (page === undefined || page.items.length === 0) {
            if (route.failure !== undefined) return errorView(name, failureError(route.failure, route.error), retry, back, signIn);
            const unavailable = this.snapshot?.unavailable === true;
            const message = unavailable ? translate("rowPage.unavailable") : busy ? translate("rowPage.loading", { title: isolated(route.title) }) : translate("rowPage.empty");
            const owner = el("div", "section-catalog-state");
            owner.tabIndex = -1;
            if (!unavailable && busy) owner.setAttribute("role", "status");
            owner.setAttribute("aria-label", message);
            owner.setAttribute("data-focus", "state");
            if (unavailable) owner.append(emptyState("rectangle.stack.badge.minus", translate("rowPage.unavailable"), translate("rowPage.unavailableBody")));
            else if (!busy) owner.append(emptyState("square.stack.3d.up.fill", translate("rowPage.empty"), translate("rowPage.emptyBody")));
            content.push(owner);
            return { name, content, zones: [{ id: "state", layout: "column", items: [{ key: "state", element: owner }] }], focus: { zone: "state", key: "state" }, back };
        }
        const zones: Zone[] = [];
        const count = sectionCountLabel(page);
        const button = collectionShuffleButton(shuffle);
        if (button !== undefined) {
            const header = el("div", "collection-detail-actions section-catalog-actions");
            header.style.width = `${width}px`;
            header.append(button.element);
            if (count !== undefined) header.append(el("span", "browse-text", count));
            content.push(header);
            zones.push({ id: "controls", layout: "row", items: [button] });
        } else if (count !== undefined) {
            const label = el("p", "section-catalog-count", count);
            label.style.width = `${width}px`;
            content.push(label);
        }
        const retainsPrefix = this.cards.length <= page.items.length && this.cards.every((card, index) => page.items[index] === card);
        if (!retainsPrefix || this.dirty || this.overlays !== overlays || this.scale !== scale || this.hidesImages !== hidesImages) {
            // Keep the focused old node connected until FocusHost captures its identity/index.
            this.grid = el("div", "browse-grid section-catalog-grid");
            this.items = [];
            this.cards = [];
        }
        this.dirty = false;
        this.overlays = overlays;
        this.scale = scale;
        this.hidesImages = hidesImages;
        this.grid.style.setProperty("--section-columns", String(columns));
        this.grid.style.width = `${width}px`;
        this.grid.style.setProperty("--section-scale", String(scale));
        const { preview: _preview, ...gridContext } = context;
        for (const card of page.items.slice(this.cards.length)) {
            const saved = route.kind === "homeSection" && route.continuing ? context.savedFileOverlay?.(card) : undefined;
            const item = cardItem(saved === undefined ? card : { ...card, overlay: saved }, {
                ...gridContext, continueWatching: route.kind === "homeSection" && route.continuing, cardLayout: "grid", homeCaptions: true, seriesYears: true, overlays, posterWidth: POSTER_WIDTH,
            });
            if (item === undefined) continue;
            this.items.push(item);
            this.grid.appendChild(item.element);
        }
        this.cards = page.items;
        content.push(this.grid);
        zones.push({ id: "grid", layout: "grid", columns, items: this.items });
        // The grid survives the modal, including the attributes shuffleAlert puts on it.
        this.grid.inert = false;
        this.grid.removeAttribute("aria-hidden");
        const alert = shuffleAlert(content, zones, { shuffle });
        if (alert !== undefined) return { name, ...alert, focus: { zone: "panel", key: "alert-ok" }, back: alert.back };
        if (busy) content.push(loadingMore());
        const actions = route.failure === undefined ? [] : [actionButton("retry", translate("common.tryAgain"), retry)];
        if (route.failure !== undefined) {
            const error = failureNote(route.failure);
            error.setAttribute("role", "alert");
            content.push(error, ...actions.map(item => item.element));
            zones.push({ id: "actions", layout: "row", items: actions });
        }
        if (!busy && route.failure === undefined && page.nextCursor !== undefined) {
            this.observer = new IntersectionObserver(entries => {
                if (entries.some(entry => entry.isIntersecting && entry.target.isConnected)) more();
            });
            for (const item of this.items.slice(-6)) this.observer.observe(item.element);
        }
        return { name, content, zones, focus: this.items[0] === undefined ? undefined : { zone: "grid", key: this.items[0].key }, back };
    }
}
