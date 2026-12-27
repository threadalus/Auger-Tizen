import { integerText } from "../i18n/numbers.ts";
import { translate } from "../i18n/translate.ts";
import type { FocusItem, FocusTarget, View, Zone } from "./browseFocus.ts";
import { detailSeed } from "./browseModel.ts";
import type { Route, RouteHandlers } from "./browseRoutes.ts";
import { actionButton, artwork, errorView, surfaceArtwork, zoneNode } from "./browseViews.ts";
import { cardActionIcon } from "./cardActions.ts";
import { artworkSymbol } from "./defaultArtwork.ts";
import type { NotInterestedStore } from "./notInterestedStore.ts";
import { el } from "./screen.ts";

type ListRoute = Extract<Route, { kind: "notInterested" }>;

export function removeRestoredTitle(route: ListRoute, id: string, focus: FocusTarget | undefined): FocusTarget | undefined {
    if (route.data === undefined) return focus;
    const page = route.data.page;
    const index = page.items.findIndex(item => item.id === id);
    if (index < 0) return focus;
    const items = page.items.filter(item => item.id !== id);
    route.data = { ...route.data, page: { ...page, items, total: items.length } };
    if (focus?.key !== id && focus?.key !== `restore:${id}`) return focus;
    const next = items[index] ?? items[index - 1];
    if (next === undefined) return undefined;
    return { zone: "titles", key: focus.key === id ? next.id : `restore:${next.id}` };
}

export function notInterestedView(route: ListRoute, handlers: RouteHandlers, store: NotInterestedStore, clear: (id: string) => void, more: () => void): View {
    const name = "settings:not-interested";
    const back = handlers.pop;
    const page = route.data?.page;
    if (route.error !== undefined && !page?.items.length) return errorView(name, route.error, () => handlers.retry(route), back);
    const header = el("div", "settings-pane-header");
    header.append(
        el("h1", "browse-section-title", translate("settings.notInterested.title")),
        el("p", "settings-blurb", translate("settings.notInterested.description")),
    );
    const pane = el("div", "settings-pane");
    pane.dataset.scrollKey = name;
    const items: FocusItem[] = [];
    const label = translate("cardMenu.showInRecommendations");
    for (const card of page?.items ?? []) {
        const { id, year } = card;
        const title = actionButton(id, "", () => handlers.context.open({ kind: "item", id, title: card.title, seed: detailSeed(card) }));
        const kind = translate(card.type === "series" ? "catalog.sort.series" : "calendar.movie");
        const description = year && year > 0 ? `${integerText(year)} · ${kind}` : kind;
        const subtitle = el("span", "not-interested-subtitle", description);
        const copy = el("span", "settings-connection-copy");
        copy.append(el("span", "not-interested-title", card.title), subtitle);
        title.element.append(artwork("browse-art", card.posterUrl, handlers.context.baseUrl, surfaceArtwork(artworkSymbol(card.type)), card.posterThumbhash), copy);
        const restore = actionButton(`restore:${id}`, "", () => clear(id));
        restore.element.setAttribute("aria-label", `${label}, ${card.title}`);
        restore.element.append(cardActionIcon(store.pending(id) === false ? "hand.thumbsup" : "hand.thumbsdown"));
        if (route.failedId === id) {
            subtitle.textContent = translate("home.updateFailed.message");
            subtitle.setAttribute("role", "alert");
        } else {
            restore.element.addEventListener("focus", () => { subtitle.textContent = label; });
            restore.element.addEventListener("blur", () => { subtitle.textContent = description; });
        }
        items.push(title, restore);
        pane.append(zoneNode("not-interested-row", [title, restore]));
    }
    if (items[0] !== undefined) {
        const zones: Zone[] = [{ id: "titles", layout: "grid", columns: 2, items }];
        if (route.error !== undefined) {
            const retry = actionButton("retry", translate("shell.errorView.tryAgain"), more);
            pane.append(retry.element);
            zones.push({ id: "status", layout: "column", items: [retry] });
        } else if (page?.nextCursor !== undefined) {
            // Either column in the final three rows can bring the next page into view.
            for (const item of items.slice(-6)) item.element.addEventListener("focus", more);
        }
        return { name, content: [header, pane], zones, focus: { zone: "titles", key: items[0].key }, back };
    }
    const key = route.data === undefined ? "loading" : "empty";
    const element = el("p", "browse-text", translate(key === "loading" ? "common.loading" : "settings.notInterested.empty"));
    element.tabIndex = 0;
    element.dataset.focus = key;
    return { name, content: [header, element], zones: [{ id: "status", layout: "column", items: [{ key, element }] }], focus: { zone: "status", key }, back };
}
