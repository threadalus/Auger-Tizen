import type { DetailsState } from "./detailsState.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { zoneNode } from "./browseViews.ts";
import { el } from "./screen.ts";
import { remoteKey } from "./keys.ts";
import { icon as libraryIcon } from "./libraryBrowseViews.ts";
import { shownLanguage } from "../i18n/language.ts";
import { translate } from "../i18n/translate.ts";
import { transportSparklesIcon } from "../player/playerIcons.ts";
import { RATING_MAX, RATING_STARS, starFill, starsText } from "./ratingEditor.ts";

const ICONS: Readonly<Record<string, string>> = {
    play: "M8 4 21 12 8 20Z",
    resume: "M8 4 21 12 8 20Z",
    "next-episode": "M8 4 21 12 8 20Z",
    version: "M7 2H17M5 5H19M4 8H20V22H4Z",
    audio: "M3 9H7L13 4V20L7 15H3ZM17 8Q23 12 17 16",
    subtitles: "M5 4H19Q22 4 22 7V15Q22 18 19 18H10L5 22V18Q2 18 2 15V7Q2 4 5 4ZM6 9H11M6 13H10M14 9H18M13 13H18",
    watchlist: "M6 3H18V22L12 18 6 22Z",
    favorite: "M12 21 3 12C-3 3 8-1 12 6 16-1 27 3 21 12Z",
    finished: "M7 12 10 15 17 8M22 12A10 10 0 1 1 2 12 10 10 0 0 1 22 12",
    more: "M4 12H5M11 12H12M18 12H19",
};

/** TVActionPopoverMenu.maxRows. */
const POPOVER_MAX_ROWS = 7;

export function detailAction(item: FocusItem): FocusItem {
    const startOver = item.key === "start-over" || item.key === "start-over-episode" || item.key === "play" && item.element.textContent === translate("detail.startOver");
    const path = startOver ? "M5 4V20M19 4 7 12 19 20Z" : ICONS[item.key];
    if (path === undefined) return item;
    const button = item.element;
    const accessibleLabel = startOver ? translate("detail.startOver") : button.textContent ?? "";
    // TVPlaybackSelectorRow (silo-apple 71a3beb9, :112, :147) titles these detail.version and detail.audio.
    const label = item.key === "version" ? translate("detail.version")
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

export function detailPanel(view: View, state: DetailsState | { panel: "more"; closePanel(): void }, title: string, items: FocusItem[], notes: HTMLElement[] = []): View {
    const underlying = view.content.filter(node => !notes.includes(node));
    const name = state.panel ?? "more";
    const panel = el("div", "skyline-selector details-audio-picker");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", title);
    const popover = ["audio", "subtitles", "version", "more"].includes(name);
    const options = zoneNode("details-audio-options", items);
    panel.append(el("h2", "browse-section-title", popover ? title.toLocaleUpperCase(shownLanguage()) : title), ...notes, options);
    // TVActionPopoverMenu.initialOptionId: the selected row when it is enabled, otherwise the first enabled row.
    // A disabled row stays drawn but is left out of the zone, so it never takes focus.
    // A popover whose rows are all disabled (every personal row busy) keeps them focusable so focus is never lost.
    const live = items.filter(item => item.element.getAttribute("aria-disabled") !== "true");
    const enabled = live.length > 0 ? live : items;
    const initial = popover
        ? enabled.find(item => item.element.getAttribute("aria-checked") === "true") ?? enabled[0]
        : items.find(item => item.element.getAttribute("aria-checked") === "true") ?? items[0];
    if (popover) {
        panel.classList.add("details-track-popover");
        if (name === "more") panel.classList.add("details-more-popover");
        // More than maxRows (7) rows scroll inside a 7 × 72 cap, opened with the initial row in the centre.
        if (items.length > POPOVER_MAX_ROWS) options.classList.add("details-popover-scroll");
        for (const item of items) {
            const title = item.element.firstChild;
            if (title?.nodeType === Node.TEXT_NODE) title.replaceWith(el("span", "details-option-title", title.textContent ?? ""));
            if (item.element.getAttribute("aria-checked") === "true") item.element.prepend(checkmark());
            if (item.key === "catch-me-up") {
                const icon = el("span", "details-more-icon details-more-sparkles");
                icon.setAttribute("aria-hidden", "true");
                icon.innerHTML = transportSparklesIcon();
                item.element.prepend(icon);
            }
            if (name === "more" && "values" in state && ["shuffle-season", "shuffle-series", "favorites", "watched", "season-watched", "series-overview", "find-trailers", "translate-description", "watch-party"].includes(item.key)) {
                const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                icon.setAttribute("viewBox", "0 0 24 24");
                icon.setAttribute("aria-hidden", "true");
                icon.setAttribute("fill", "none");
                icon.setAttribute("stroke", "currentColor");
                icon.setAttribute("stroke-width", "2");
                const path = document.createElementNS(icon.namespaceURI, "path");
                path.setAttribute("d", item.key === "favorites" ? "M12 21 3 12C-3 3 8-1 12 6 16-1 27 3 21 12Z" : item.key === "series-overview" ? "M12 11V17M12 7V8M22 12A10 10 0 1 1 2 12 10 10 0 0 1 22 12" : "M7 12 10 15 17 8M22 12A10 10 0 1 1 2 12 10 10 0 0 1 22 12");
                const selected = item.key === "favorites" ? state.values.get("favorites") === true : item.key === "season-watched" ? state.series?.seasonNumber !== undefined && state.seasonStates.get(state.series.seasonNumber)?.values.get("watched") === true : state.values.get("watched") === true;
                icon.dataset.symbol = item.key === "favorites" ? selected ? "heart.fill" : "heart" : item.key === "series-overview" ? "info.circle" : selected ? "checkmark.circle.fill" : "checkmark.circle";
                if (item.key === "favorites" && selected) path.setAttribute("fill", "currentColor");
                if (["watched", "season-watched"].includes(item.key) && selected) {
                    const circle = document.createElementNS(icon.namespaceURI, "circle");
                    circle.setAttribute("cx", "12"); circle.setAttribute("cy", "12"); circle.setAttribute("r", "10"); circle.setAttribute("fill", "currentColor");
                    icon.append(circle);
                    path.setAttribute("d", "M7 12 10 15 17 8");
                    path.setAttribute("stroke", "var(--icon-ink, #000)");
                }
                if (item.key === "watch-party") {
                    icon.dataset.symbol = "person.3";
                    path.setAttribute("d", "M12 4A3 3 0 1 1 12 10 3 3 0 0 1 12 4ZM5 7A2.3 2.3 0 1 1 5 11.6 2.3 2.3 0 0 1 5 7ZM19 7A2.3 2.3 0 1 1 19 11.6 2.3 2.3 0 0 1 19 7ZM6.5 19C6.5 15 9 13 12 13S17.5 15 17.5 19ZM1 18C1 15.5 2.5 14 4.5 14M23 18C23 15.5 21.5 14 19.5 14");
                }
                if (item.key === "shuffle-series" || item.key === "shuffle-season") {
                    icon.dataset.symbol = "shuffle";
                    icon.replaceChildren(...Array.from(libraryIcon("shuffle").querySelector("svg")?.childNodes ?? []));
                }
                if (item.key === "find-trailers") {
                    icon.dataset.symbol = "film.stack";
                    path.setAttribute("d", "M3 6H21V21H3ZM6 3H18M3 11H21M3 16H21M7 6V21M17 6V21");
                }
                if (item.key === "translate-description") {
                    icon.dataset.symbol = "translate";
                    path.setAttribute("d", "M2 5H14M8 2V5M5 5C5 11 10 14 14 15M12 5C12 11 7 14 3 15M13 22 18 10 23 22M15 18H21");
                }
                if (item.key !== "shuffle-series" && item.key !== "shuffle-season") icon.append(path);
                item.element.prepend(icon);
                icon.classList.add("details-more-icon");
            }
        }
        const anchor = document.querySelector<HTMLElement>(`.details-editorial [data-focus="${name}"]`)?.getBoundingClientRect();
        if (anchor !== undefined) {
            const screenInset = 48;
            const anchorGap = 14;
            panel.style.left = `${Math.max(screenInset, Math.min(anchor.left, 1920 - screenInset - 560))}px`;
            panel.style.top = `${anchor.bottom + 14}px`;
            panel.style.boxSizing = "border-box";
            panel.style.maxHeight = `${1080 - screenInset * 2}px`;
            // Measure after FocusHost attaches the panel, before the first paint.
            queueMicrotask(() => {
                if (!panel.isConnected) return;
                const height = panel.offsetHeight;
                const below = anchor.bottom + anchorGap;
                const above = anchor.top - anchorGap - height;
                const opensUpward = below + height > 1080 - screenInset && above >= screenInset;
                const top = below + height <= 1080 - screenInset ? below : opensUpward ? above : Math.max(screenInset, 1080 - screenInset - height);
                panel.style.top = `${top}px`;
                // The open scale is anchored at the edge nearest the trigger.
                panel.style.transformOrigin = opensUpward ? "bottom" : "top";
            });
        }
        const auto = items[0];
        if (auto !== undefined && name !== "more") auto.element.append(el("small", "details-option-subtext", translate(name === "audio" ? "detail.autoAudio" : name === "subtitles" ? "detail.autoSubtitles" : "detail.autoVersion")));
    }
    const scrim = el("div", "skyline-dropdown-scrim");
    scrim.addEventListener("click", () => state.closePanel());
    // TVActionPopoverMenu.onMoveCommand: Left or Right closes any popover and focus returns to its trigger.
    if (popover) panel.addEventListener("keydown", event => {
        if (remoteKey(event) === "left" || remoteKey(event) === "right") {
            event.preventDefault(); event.stopPropagation(); state.closePanel();
        }
    });
    const prepare = (): void => {
        view.prepare?.();
        if (popover) {
            const trigger = underlying.flatMap(node => Array.from(node.querySelectorAll<HTMLElement>(`[data-focus="${name}"]`)))[0];
            trigger?.setAttribute("aria-expanded", "true");
        }
        for (const node of underlying) { node.inert = true; node.setAttribute("aria-hidden", "true"); }
    };
    return { name: `${view.name}:${name}`, content: [...underlying, ...popover ? [] : [scrim], panel], zones: [{ id: name, layout: "column", items: popover ? enabled : items }], focus: initial === undefined ? undefined : { zone: name, key: initial.key }, back: () => state.closePanel(), prepare };
}

/** SF Symbol checkmark at 20pt bold, in the row's 26pt leading slot. */
function checkmark(): SVGSVGElement {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 26 20");
    icon.setAttribute("aria-hidden", "true");
    icon.dataset.symbol = "checkmark";
    icon.classList.add("details-option-check");
    const path = document.createElementNS(icon.namespaceURI, "path");
    path.setAttribute("d", "M4 10.5 10 16.5 22 3.5");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "3");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    icon.append(path);
    return icon;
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
