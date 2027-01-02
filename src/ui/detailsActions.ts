import type { DetailsState } from "./detailsState.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { zoneNode } from "./browseViews.ts";
import { el } from "./screen.ts";
import { remoteKey } from "./keys.ts";
import { translate } from "../i18n/translate.ts";
import { RATING_MAX, RATING_STARS, starFill, starsText } from "./ratingEditor.ts";
import { placePopover, popoverDivider, popoverIcon, popoverSpacerIcon, popoverSubmenuHeader, type PopoverSymbol } from "./actionPopover.ts";

const ICONS: Readonly<Record<string, string>> = {
    play: "M8 4 21 12 8 20Z",
    resume: "M8 4 21 12 8 20Z",
    "next-episode": "M8 4 21 12 8 20Z",
    edition: "M4 8H20V20H4ZM7 5H17M9 2H15",
    version: "M7 2H17M5 5H19M4 8H20V22H4Z",
    audio: "M3 9H7L13 4V20L7 15H3ZM17 8Q23 12 17 16",
    subtitles: "M5 4H19Q22 4 22 7V15Q22 18 19 18H10L5 22V18Q2 18 2 15V7Q2 4 5 4ZM6 9H11M6 13H10M14 9H18M13 13H18",
    watchlist: "M6 3H18V22L12 18 6 22Z",
    favorite: "M12 21 3 12C-3 3 8-1 12 6 16-1 27 3 21 12Z",
    finished: "M7 12 10 15 17 8M22 12A10 10 0 1 1 2 12 10 10 0 0 1 22 12",
    more: "M4 12H5M11 12H12M18 12H19",
};

export interface DetailPanelOptions {
    readonly submenuTitle?: string | undefined;
    readonly onSubmenuEnter?: ((key: string) => void) | undefined;
    readonly onSubmenuExit?: (() => void) | undefined;
    readonly focusKey?: string | undefined;
}

export function detailAction(item: FocusItem): FocusItem {
    const startOver = item.key === "start-over" || item.key === "start-over-episode" || item.key === "play" && item.element.textContent === translate("detail.startOver");
    const path = startOver ? "M5 4V20M19 4 7 12 19 20Z" : ICONS[item.key];
    if (path === undefined) return item;
    const button = item.element;
    const accessibleLabel = startOver ? translate("detail.startOver") : button.textContent ?? "";
    // TVPlaybackSelectorRow (silo-apple b4e4855e, :96-175) titles these detail.edition, detail.version, detail.audio, detail.subtitles.
    const label = item.key === "edition" ? translate("detail.edition")
        : item.key === "version" ? translate("detail.version")
        : item.key === "audio" ? translate("detail.audio")
        : item.key === "subtitles" ? translate("detail.subtitles")
        : item.key === "watchlist" ? translate("detail.watchlist")
        : item.key === "favorite" ? translate("detail.favorite")
        : item.key === "finished" ? translate("detail.audiobook.finished")
        : accessibleLabel;
    button.textContent = "";
    button.setAttribute("aria-label", accessibleLabel);
    button.classList.add("details-action", !startOver && (item.key === "play" || item.key === "resume" || item.key === "next-episode") ? "details-play" : "details-circle");
    // Pointer focus would expand this pill between press and release, moving its click target.
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", () => button.focus({ preventScroll: true }), { capture: true });
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    if (item.key === "edition") icon.dataset.symbol = "rectangle.stack";
    if (item.key === "subtitles") icon.dataset.symbol = "captions.bubble";
    if (startOver) icon.dataset.symbol = "backward.end.fill";
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", item.key === "more" ? "4" : "1.8");
    const shape = document.createElementNS(icon.namespaceURI, "path");
    shape.setAttribute("d", path);
    const pressed = button.getAttribute("aria-pressed") === "true";
    if (startOver || ["play", "resume", "next-episode"].includes(item.key)) shape.setAttribute("fill", "currentColor");
    if (item.key === "watchlist" && pressed) shape.setAttribute("fill", "currentColor");
    if (item.key === "favorite") {
        icon.dataset.symbol = pressed ? "heart.fill" : "heart";
        if (pressed) shape.setAttribute("fill", "currentColor");
    }
    if (item.key === "finished") {
        icon.dataset.symbol = pressed ? "checkmark.circle.fill" : "checkmark.circle";
        if (pressed) {
            const circle = document.createElementNS(icon.namespaceURI, "circle");
            circle.setAttribute("cx", "12");
            circle.setAttribute("cy", "12");
            circle.setAttribute("r", "10");
            circle.setAttribute("fill", "currentColor");
            circle.setAttribute("stroke", "none");
            icon.append(circle);
            shape.setAttribute("d", "M7 12 10 15 17 8");
            shape.setAttribute("stroke", "var(--icon-ink, #000)");
        }
    }
    icon.appendChild(shape);
    if (item.key === "more") {
        icon.dataset.symbol = "ellipsis";
        shape.remove();
        for (const x of [5, 12, 19]) {
            const dot = document.createElementNS(icon.namespaceURI, "circle");
            dot.setAttribute("cx", String(x));
            dot.setAttribute("cy", "12");
            dot.setAttribute("r", "1.9");
            dot.setAttribute("fill", "currentColor");
            dot.setAttribute("stroke", "none");
            icon.append(dot);
        }
    }
    button.append(icon, el("span", "details-action-label", label));
    return item;
}

/** Apple `PlaybackButtonBackground` (silo-apple e283572d): the watched share, drawn behind the label from the leading edge. */
export function shadeResume(item: FocusItem, fraction: number | undefined): FocusItem {
    if (fraction !== undefined) item.element.style.setProperty("--resume-progress", `${Math.min(1, fraction) * 100}%`);
    return item;
}

function moreItemSymbol(key: string, state: DetailsState): PopoverSymbol | undefined {
    if (key === "catch-me-up") return "sparkles";
    if (key === "favorites") return state.values.get("favorites") === true ? "heart.fill" : "heart";
    if (key === "watched") return state.values.get("watched") === true ? "checkmark.circle.fill" : "checkmark.circle";
    if (key === "season-watched") {
        const selected = state.series?.seasonNumber !== undefined && state.seasonStates.get(state.series.seasonNumber)?.values.get("watched") === true;
        return selected ? "checkmark.circle.fill" : "checkmark.circle";
    }
    if (key === "series-overview") return "info.circle";
    if (key === "watch-party") return "person.3";
    if (key === "shuffle-series" || key === "shuffle-season") return "shuffle";
    if (key === "find-trailers") return "film.stack";
    if (key === "translate-description") return "translate";
    if (key === "not-interested") return state.notInterested === true ? "hand.thumbsup" : "hand.thumbsdown";
    return undefined;
}

function leadingPopoverSlot(
    element: HTMLElement,
    key: string,
    name: string,
    state: DetailsState | { panel: string; closePanel(): void },
    existingIcon: Element | null,
): HTMLElement {
    if (element.getAttribute("aria-checked") === "true") {
        return popoverIcon("checkmark", "details-option-check");
    }
    if (existingIcon !== null) {
        if (existingIcon.tagName.toLowerCase() === "svg") {
            existingIcon.classList.remove("details-more-icon");
            const wrap = el("span", "action-popover-icon details-more-icon");
            wrap.setAttribute("aria-hidden", "true");
            wrap.append(existingIcon);
            return wrap;
        }
        existingIcon.classList.add("action-popover-icon");
        return existingIcon as HTMLElement;
    }
    const declared = element.dataset.icon as PopoverSymbol | undefined;
    if (declared !== undefined) return popoverIcon(declared, "details-more-icon");
    if (key === "catch-me-up") return popoverIcon("sparkles", "details-more-icon details-more-sparkles");
    if (name === "more" && "values" in state) {
        const symbol = moreItemSymbol(key, state);
        if (symbol !== undefined) return popoverIcon(symbol, "details-more-icon");
    }
    return popoverSpacerIcon("details-option-check");
}

function extractTitleText(element: HTMLElement): string {
    const existing = element.querySelector<HTMLElement>(".details-option-title");
    if (existing !== null) return existing.textContent ?? "";
    let text = "";
    for (const node of Array.from(element.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
    }
    return text;
}

export function detailPanel(
    view: View,
    state: DetailsState | { panel: "more" | "edition" | "audio" | "subtitles" | "version"; closePanel(): void },
    title: string,
    items: FocusItem[],
    notes: HTMLElement[] = [],
    panelOptions: DetailPanelOptions = {},
): View {
    const underlying = view.content.filter(node => !notes.includes(node));
    const name = state.panel ?? "more";
    const popover = ["edition", "audio", "subtitles", "version", "more"].includes(name);
    const panel = el("div", popover ? "skyline-selector details-audio-picker details-track-popover action-popover" : "skyline-selector details-audio-picker");
    if (popover && name === "more") panel.classList.add("details-more-popover");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", panelOptions.submenuTitle ?? title);
    const options = zoneNode(popover ? "details-audio-options action-popover-list" : "details-audio-options", items);
    // TVActionPopoverMenu.swift:89-101: root menus have no visible title header; only submenus show chevron.left + title.
    if (popover) {
        if (panelOptions.submenuTitle !== undefined) panel.append(popoverSubmenuHeader(panelOptions.submenuTitle));
        panel.append(...notes, options);
    } else {
        panel.append(el("h2", "browse-section-title", title), ...notes, options);
    }
    // TVActionPopoverMenu.initialOptionId: the selected row when it is enabled, otherwise the first enabled row.
    // A disabled row stays drawn but is left out of the zone, so it never takes focus.
    // A popover whose rows are all disabled (every personal row busy) keeps them focusable so focus is never lost.
    const live = items.filter(item => item.element.getAttribute("aria-disabled") !== "true");
    const enabled = live.length > 0 ? live : items;
    const preferred = panelOptions.focusKey === undefined ? undefined : enabled.find(item => item.key === panelOptions.focusKey);
    const initial = popover
        ? preferred ?? enabled.find(item => item.element.getAttribute("aria-checked") === "true") ?? enabled[0]
        : items.find(item => item.element.getAttribute("aria-checked") === "true") ?? items[0];
    if (popover) {
        const auto = items[0];
        if (auto !== undefined && (name === "audio" || name === "subtitles" || name === "version")) {
            auto.element.append(el("small", "details-option-subtext", translate(name === "audio" ? "detail.autoAudio" : name === "subtitles" ? "detail.autoSubtitles" : "detail.autoVersion")));
        }
        items.forEach((item, index) => {
            if (index > 0 && (item.element.classList.contains("collection-choice-group") || item.element.dataset.startsSection === "true")) {
                options.insertBefore(popoverDivider(), item.element);
            }
            const existingIcon = item.element.querySelector(".details-more-icon");
            const existingDetail = item.element.querySelector<HTMLElement>(".details-option-subtext");
            const titleText = extractTitleText(item.element);
            const leading = leadingPopoverSlot(item.element, item.key, name, state, existingIcon);
            const copy = el("span", "action-popover-copy");
            copy.append(el("span", "details-option-title action-popover-title", titleText));
            if (existingDetail !== null) {
                existingDetail.classList.add("action-popover-detail");
                copy.append(existingDetail);
            }
            item.element.classList.add("action-popover-row");
            if (item.element.dataset.destructive === "true") item.element.classList.add("action-popover-destructive");
            item.element.replaceChildren(leading, copy);
            if (item.element.dataset.submenu === "true") {
                item.element.append(popoverIcon("chevron.right", "action-popover-chevron"));
            }
        });
        // TVActionPopoverMenu.onMoveCommand (TVActionPopoverMenu.swift:115-128):
        // Left pops a submenu (ignored at root); Right enters a submenu row (ignored otherwise).
        // Capture-phase key listeners can flush a pending Details paint before bubble phase, replacing
        // the focused row node; match by live activeElement key as well as element identity.
        panel.addEventListener("keydown", event => {
            const key = remoteKey(event);
            if (key === "left") {
                event.preventDefault();
                panelOptions.onSubmenuExit?.();
            } else if (key === "right") {
                event.preventDefault();
                const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
                const activeKey = active?.dataset.focus;
                const current = active === undefined ? undefined : items.find(item => item.element === active || (activeKey !== undefined && item.key === activeKey));
                if (current !== undefined && active?.dataset.submenu === "true" && active.getAttribute("aria-disabled") !== "true") {
                    panelOptions.onSubmenuEnter?.(current.key);
                }
            }
        });
    }
    const scrim = el("div", "skyline-dropdown-scrim");
    scrim.addEventListener("click", () => state.closePanel());
    const findTrigger = (): HTMLElement | undefined =>
        underlying.flatMap(node => Array.from(node.querySelectorAll<HTMLElement>(`[data-focus="${name}"]`)))[0];
    const prepare = (): void => {
        view.prepare?.();
        if (popover) findTrigger()?.setAttribute("aria-expanded", "true");
        for (const node of underlying) { node.inert = true; node.setAttribute("aria-hidden", "true"); }
    };
    const afterPlace = (): void => {
        view.afterPlace?.();
        if (popover) placePopover(panel, findTrigger(), options, items.length);
    };
    const back = (): void => {
        if (panelOptions.onSubmenuExit !== undefined) panelOptions.onSubmenuExit();
        else state.closePanel();
    };
    return {
        name: `${view.name}:${name}`,
        content: [...underlying, ...popover ? [] : [scrim], panel],
        zones: [{ id: name, layout: "column", items: popover ? enabled : items }],
        focus: initial === undefined ? undefined : { zone: name, key: initial.key },
        back,
        prepare,
        afterPlace,
    };
}

/** RatingStarShape: the design's ten-point star in a 24-unit box. */
const STAR = "M12 2.5 14.9 8.6 21.5 9.5 16.7 14.1 17.9 20.7 12 17.5 6.1 20.7 7.3 14.1 2.5 9.5 9.1 8.6Z";

export function ratingStar(className: string): SVGSVGElement {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.classList.add(className);
    const shape = document.createElementNS(icon.namespaceURI, "path");
    shape.setAttribute("d", STAR);
    icon.append(shape);
    return icon;
}

function ratingChevron(forward: boolean, enabled: boolean): SVGSVGElement {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.classList.add("details-rating-chevron");
    icon.dataset.symbol = forward ? "chevron.forward" : "chevron.backward";
    icon.dataset.enabled = String(enabled);
    const shape = document.createElementNS(icon.namespaceURI, "path");
    shape.setAttribute("d", forward ? "M9 5 16 12 9 19" : "M15 5 8 12 15 19");
    icon.append(shape);
    return icon;
}

/**
 * TVRatingActionButton: a 76 px circle with a star that, on Select, widens into the editing pill on the same focus
 * target. While it edits, the button owns the remote: Left and Right step the draft (toward five stars on the
 * layout's trailing side, so mirrored in Arabic), Select saves, Back cancels without leaving the page, and Up, Down
 * and Play/Pause go nowhere, so no other control can take focus.
 */
export function ratingAction(state: DetailsState, isSeries: boolean): FocusItem {
    const button = el("button", "browse-button details-action details-circle details-rating");
    button.type = "button";
    button.dataset.focus = "rating";
    const rating = state.userRating ?? 0;
    const draft = state.ratingEditor.draft;
    if (rating > 0) button.classList.add("is-rated");
    // TVRatingPillSurface.showsNudge: a watched, unrated title gets the accent ring while unfocused.
    if (rating === 0 && state.values.get("watched") === true) button.classList.add("is-nudged");
    if (draft === undefined) {
        button.setAttribute("aria-label", rating > 0
            ? translate(isSeries ? "detail.rating.a11y.yoursSeries" : "detail.rating.a11y.yours", { value: starsText(rating) })
            : translate(isSeries ? "detail.rating.hint.rateSeries" : "detail.rating.rate"));
        button.append(ratingStar("details-rating-star"), el("span", "details-action-label", translate(isSeries ? "detail.rating.rateSeries" : "detail.rating.rate")));
    } else {
        // accessibilityAdjustableAction: while editing the button is an adjustable control.
        button.classList.add("is-editing");
        button.setAttribute("role", "slider");
        button.setAttribute("aria-label", translate(isSeries ? "detail.rating.yourSeriesRating" : "detail.rating.a11y.label"));
        button.setAttribute("aria-valuemin", "0");
        button.setAttribute("aria-valuemax", String(RATING_STARS));
        button.setAttribute("aria-valuenow", String(draft / 2));
        button.setAttribute("aria-valuetext", draft > 0 ? translate("detail.rating.a11y.value", { value: starsText(draft) }) : translate("detail.rating.a11y.none"));
        if (isSeries) button.append(el("span", "details-rating-caption", translate("detail.rating.seriesCaption")));
        const stars = el("span", "details-rating-stars");
        for (let index = 0; index < RATING_STARS; index++) {
            const cell = el("span", "details-rating-cell");
            cell.dataset.fill = starFill(draft, index);
            const fill = el("span", "details-rating-fill");
            fill.append(ratingStar("details-rating-filled"));
            cell.append(ratingStar("details-rating-outline"), fill);
            stars.append(cell);
        }
        button.append(ratingChevron(false, draft > 0), stars, ratingChevron(true, draft < RATING_MAX), el("span", "details-rating-value", draft > 0 ? starsText(draft) : "–"));
    }
    button.addEventListener("keydown", event => {
        if (!state.ratingEditor.editing) return;
        const key = remoteKey(event);
        if (key === "left" || key === "right") state.stepRating(key === "right" ? "up" : "down");
        else if (key === "back") state.cancelRating();
        else if (key !== "up" && key !== "down" && key !== "play" && key !== "play_pause" && key !== "pause") return;
        event.preventDefault();
        event.stopPropagation();
    });
    button.addEventListener("click", () => state.selectRating());
    const cancelUnlessRepaintRefocusedStar = () => {
        if (document.activeElement?.getAttribute("data-focus") !== "rating") state.cancelRating();
    };
    button.addEventListener("focusout", () => queueMicrotask(cancelUnlessRepaintRefocusedStar));
    button.addEventListener("mousedown", event => event.preventDefault());
    return { key: "rating", element: button };
}

/** TVRatingHintLine: one line under the action row that takes no layout space, so nothing on the page moves. */
export function ratingHint(state: DetailsState, isSeries: boolean): HTMLElement | undefined {
    const hint = state.ratingEditor.hint(isSeries);
    if (hint === undefined) return undefined;
    const text = hint.kind === "editing" ? translate(hint.isSeries ? "detail.rating.hint.editingSeries" : "detail.rating.hint.editing")
        : hint.kind === "editingNone" ? translate("detail.rating.hint.editingNone")
        : hint.kind === "saved" ? translate(hint.isSeries ? "detail.rating.savedSeries" : "detail.rating.saved")
        : translate("detail.rating.removed");
    const line = el("p", "details-rating-hint", text);
    // Apple announces a save or removal and keeps the editing hints from VoiceOver, which reads the slider instead.
    if (hint.kind === "saved" || hint.kind === "removed") line.setAttribute("role", "status");
    else line.setAttribute("aria-hidden", "true");
    return line;
}
