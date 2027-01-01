// TVCollectionPage.swift at silo-apple 9cf66a72.
import type { Card, CatalogPage } from "../contracts/v2/catalog.ts";
import { HOME_SCOPE } from "../contracts/v2/profileSections.ts";
import { groupedCount } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { heroTitle } from "./browseDetails.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { artworkUrl } from "./browseModel.ts";
import type { RouteHandlers } from "./browseRoutes.ts";
import { actionButton, zoneNode } from "./browseViews.ts";
import type { CollectionPlacement } from "./collectionPlacement.ts";
import { detailAction, detailPanel } from "./detailsActions.ts";
import { heroBackdrop, type Tints } from "./heroBackdrop.ts";
import { collectionShuffleButton } from "./libraryBrowseViews.ts";
import { stateIcon } from "./libraryStates.ts";
import { navigationIcon } from "./navigationIcon.ts";
import { el } from "./screen.ts";

const tints = new Map<string, Tints>();
const backdrops = new WeakMap<CollectionPlacement, { url: string; art: HTMLElement; wash: HTMLElement }>();

function backdrop(model: CollectionPlacement, items: readonly Card[], baseUrl: string) {
    const details = model.details;
    let url = artworkUrl(details?.backdropUrl, baseUrl);
    let hash = details?.backdropThumbhash;
    if (!url && model.resolved) {
        for (const card of items) {
            url = artworkUrl(card.backdropUrl?.trim(), baseUrl);
            if (url) { hash = card.backdropThumbhash; break; }
        }
    }
    const previous = backdrops.get(model);
    if (previous && previous.url === (url ?? "")) return previous;
    const art = heroBackdrop(url ?? "", hash, tints, true, true);
    const wash = art.querySelector<HTMLElement>(".skyline-tint-wash")!;
    wash.classList.add("details-page-wash");
    wash.remove();
    const result = { url: url ?? "", art, wash };
    backdrops.set(model, result);
    return result;
}

function countText(page: CatalogPage): string {
    const exact = page.totalExact && page.total !== undefined;
    const count = exact ? page.total : page.items.length;
    return translate(!exact && page.nextCursor !== undefined ? "collections.itemCountMore" : "collections.itemCount",
        { count, count_text: groupedCount(count) });
}

export function collectionHero(page: CatalogPage | undefined, model: CollectionPlacement, handlers: RouteHandlers) {
    const hero = el("div", "details-hero collection-hero");
    hero.dataset.mediaType = "collection";
    if (!model.source.personal) hero.classList.add("collection-curated");
    const { wash, art } = backdrop(model, page?.items ?? [], handlers.context.baseUrl);
    const info = el("div", "details-editorial");
    const description = model.details?.description;
    if (!description && model.source.personal) info.classList.add("collection-no-description");
    const title = heroTitle(model.title);
    title.classList.add("collection-detail-title");
    const facts = el("p", "browse-meta box-set-facts");
    if (page?.items.length) facts.append(el("span", "collection-count", countText(page)));
    if (model.home) facts.append(el("span", "", translate("collections.pin.onHome")));
    info.append(el("p", "browse-kicker", translate("collections.collection")), title, facts);
    if (description || !model.source.personal) info.append(el("p", "browse-text browse-overview", description ?? ""));

    const controls: FocusItem[] = [];
    const shuffle = page?.items.length === 0 ? undefined : collectionShuffleButton(handlers.shuffle);
    if (shuffle) {
        shuffle.element.classList.add("details-action", "details-play");
        controls.push(shuffle);
    }
    if (model.offersMore || model.phase === "saving") {
        const more = detailAction(actionButton("more", translate("detail.more"), () => { void model.open(); }));
        more.element.setAttribute("aria-label", translate("detail.moreOptions"));
        more.element.setAttribute("aria-busy", String(model.phase === "saving"));
        controls.push(more);
    }
    info.append(zoneNode("browse-actions", controls));
    hero.append(art, info);
    return { wash, hero, controls, shuffle };
}

function optionIcon(key: string): Element {
    if (key.startsWith("library:")) return stateIcon("film.stack", "details-more-icon");
    const icon = navigationIcon(key === "home" ? "pin" : key === "share" ? "switch-profile" : "retry");
    icon.dataset.symbol = key === "home" ? "pin" : key === "share" ? "person.2" : "arrow.clockwise";
    icon.setAttribute("class", "details-more-icon");
    return icon;
}

export function collectionMenu(view: View, model: CollectionPlacement): View {
    const items: FocusItem[] = [];
    function choice(key: string, label: string, checked: boolean | undefined, select: () => void, detail?: string): void {
        const item = actionButton(key, label, select);
        item.element.setAttribute("role", checked === undefined ? "menuitem" : "menuitemcheckbox");
        if (checked === undefined) {
            item.element.setAttribute("aria-disabled", "true");
            item.element.setAttribute("disabled", "");
            item.element.addEventListener("pointerdown", event => event.preventDefault());
            item.element.append(stateIcon("exclamationmark.circle", "details-more-icon"));
        } else {
            item.element.setAttribute("aria-checked", String(checked));
            if (!checked) item.element.append(optionIcon(key));
        }
        if (detail) item.element.append(el("small", "details-option-subtext", detail));
        items.push(item);
    }
    choice("home", translate(model.home ? "collections.pin.onHome" : "collections.pin.pinToHome"), model.home,
        () => { void model.toggle(HOME_SCOPE); });
    if (model.canRetry) {
        const retry = actionButton("retry-placement", translate("common.retry"), () => { void model.retry(); });
        retry.element.append(optionIcon(retry.key));
        if (model.error) {
            const message = el("small", "details-option-subtext", model.error);
            message.setAttribute("role", "alert");
            retry.element.append(message);
        }
        items.push(retry);
    }
    for (const library of model.libraries) {
        choice("library:" + library.id, library.name, library.pinned, () => { void model.toggle({ kind: "library", libraryId: library.id }); },
            library.pinned ? translate("collections.pin.pinnedOnLibrary") : undefined);
    }
    if (model.shared !== undefined) {
        choice("share", translate("collections.pin.shareWithProfilesTv"), model.shared, () => { void model.toggle({ kind: "share" }); },
            translate(model.shared ? "collections.pin.visibleToHousehold" : "collections.pin.onlyThisProfile"));
    }
    for (const item of items) {
        if (model.phase === "opening") item.element.setAttribute("aria-disabled", "true");
        if (item.key === "share" || item.key === "library:" + model.libraries[0]?.id) item.element.classList.add("collection-choice-group");
    }
    return detailPanel(view, { panel: "more", closePanel: () => model.close() }, translate("detail.more"), items);
}
