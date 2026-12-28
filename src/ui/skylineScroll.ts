import { episodeRailOffset } from "./episodeRail.ts";
import { performanceMode, reducedMotion } from "./performanceMode.ts";

/** Apple's focused History rows 2 and 3 put the unlifted poster top here. */
const HISTORY_POSTER_TOP = 554;
/** The open letter rail's chip and the gap above each after the first (browse.css .browse-letters). */
const OPEN_LETTER = 38;
const LETTER_GAP = 4;

// Measured from the running Apple TV app at 7baff3e, 6 Nov 2026: tvOS focus reveal, not Swift offsets.
// The poster headings were measured at Compact Poster Size.
const DETAILS_DOWN_HEADING = { cast: 546, trailers: 501, posters: 547 };
const DETAILS_UP_HEADING = 111;
// The local section heights differ from Swift's complete centered anchors.
const DETAILS_CENTER_HEADING = { moviePosters: 321, seriesCast: 367 };
/** Compact poster art height: 330 x 0.86 (MediaCard.swift:149-158, UICustomizationPreferences.swift:24-30). */
const DETAILS_MEASURED_POSTER_HEIGHT = 330 * 0.86;

/** Reveal adjacent notes with the row, up to the available space above the help bar. */
function settingsRevealBottom(element: HTMLElement, rowBottom: number): number {
    const pane = element.closest(".settings-pane");
    if (pane === null) return rowBottom;
    let bottom = rowBottom;
    let node: HTMLElement | null = element;
    while (node !== null && node !== pane) {
        let sibling = node.nextElementSibling;
        while (sibling instanceof HTMLElement) {
            if (sibling.matches("[data-focus]") || sibling.querySelector("[data-focus]") !== null) return bottom;
            bottom = Math.max(bottom, sibling.getBoundingClientRect().bottom);
            sibling = sibling.nextElementSibling;
        }
        node = node.parentElement;
    }
    return bottom;
}

/** CSS cubic-bezier(x1, y1, x2, y2) as an easing of progress, solved for x by Newton steps then bisection. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
    const at = (a: number, b: number, t: number): number => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
    const slope = (a: number, b: number, t: number): number => 3 * a * (1 - t) ** 2 + 6 * (b - a) * t * (1 - t) + 3 * (1 - b) * t * t;
    return (x: number): number => {
        if (x <= 0 || x >= 1) return Math.min(1, Math.max(0, x));
        let t = x;
        for (let step = 0; step < 8; step++) {
            const error = at(x1, x2, t) - x, d = slope(x1, x2, t);
            if (Math.abs(error) < 1e-6) return at(y1, y2, t);
            if (Math.abs(d) < 1e-6) break;
            t -= error / d;
        }
        let low = 0, high = 1;
        t = x;
        while (high - low > 1e-6) {
            if (at(x1, x2, t) < x) low = t; else high = t;
            t = (low + high) / 2;
        }
        return at(y1, y2, t);
    };
}

const easeOutCubic = (progress: number): number => 1 - Math.pow(1 - progress, 3);

/**
 * Fired, without bubbling, on a node when an animated move starts: SwiftUI's onScrollPhaseChange leaving .idle,
 * which the Home marquee holds its backdrop on.
 */
export const SCROLL_START_EVENT = "skyline-scroll-start";
/** TVDetailFocusScroll.scrollAnimation: easeInOut(duration: 0.45), SwiftUI's (0.42, 0, 0.58, 1). */
const MOVIE_HERO_SCROLL = { duration: 450, ease: cubicBezier(0.42, 0, 0.58, 1) };
/** TVSeriesDetailView animatePage: 0.55 s on UICubicTimingParameters (0.4, 0) (0.2, 1). */
const SERIES_HERO_SCROLL = { duration: 550, ease: cubicBezier(0.4, 0, 0.2, 1) };

/** One animated scroll: where it started, where it goes, and its curve. */
export interface Motion {
    readonly fromLeft: number;
    readonly fromTop: number;
    readonly left: number;
    readonly top: number;
    readonly start: number;
    readonly duration: number;
    readonly ease: (progress: number) => number;
    /** Whether focus moved up, for a reveal that chose its anchor by that direction. */
    readonly up?: boolean;
}

export class SkylineScroll {
    private static readonly episodePadding = new WeakMap<HTMLElement, { readonly prop: "paddingLeft" | "paddingRight"; readonly value: string }>();

    /** TVSeriesDetailView.swift:653-674 centers the selected mode. */
    static seasonOffset(row: HTMLElement, element: HTMLElement): number {
        const range = row.scrollWidth - row.clientWidth;
        if (getComputedStyle(row).direction === "rtl") {
            // A right-to-left row scrolls from 0 to -range: move by how far the pill's centre is from the row's.
            const pill = element.getBoundingClientRect(), bounds = row.getBoundingClientRect();
            return Math.min(0, Math.max(-range, row.scrollLeft + (pill.left + pill.width / 2) - (bounds.left + bounds.width / 2)));
        }
        return Math.max(0, Math.min(range, element.offsetLeft - row.offsetLeft + element.offsetWidth / 2 - row.clientWidth / 2));
    }
    private readonly settingsPaneHeights = new WeakMap<HTMLElement, number>();
    private settingsStop = "";
    private readonly frames = new Map<HTMLElement, number>();
    private readonly targets = new WeakMap<HTMLElement, { left: number; top: number }>();
    private readonly motions = new WeakMap<HTMLElement, Motion>();
    /** The focus direction of the reveal now calling `move`, when it chose its anchor by it. */
    private revealUp: boolean | undefined;
    /** While set, `move` records each target here instead of moving. */
    private planned: Map<HTMLElement, { left: number; top: number }> | undefined;
    /** Shelf already bottom-aligned. Horizontal moves inside it do not scroll again. */
    private pinnedShelf: HTMLElement | null = null;

    restoreDetailsAnchor(element: HTMLElement, viewport: HTMLElement, immediate = false): boolean {
        // TVDetailFocusScroll pins actions; TVSeriesDetailView pins the primary episode viewport.
        if (element.closest(".details-editorial, .details-season-chips, .details-episodes, .audiobook-actions") === null) return false;
        immediate ||= performanceMode();
        if (immediate) {
            // Repaints must not restart the hero move from an intermediate scrollTop.
            const previous = this.frames.get(viewport);
            if (previous !== undefined) cancelAnimationFrame(previous);
            this.frames.delete(viewport);
            viewport.scrollLeft = 0;
            viewport.scrollTop = 0;
            return true;
        }
        const motion = viewport.querySelector('.details-hero[data-media-type="series"]') === null ? MOVIE_HERO_SCROLL : SERIES_HERO_SCROLL;
        this.move(viewport, 0, 0, motion.duration, motion.ease);
        return true;
    }

    static prepareEpisodeRow(row: HTMLElement): number | undefined {
        if (!row.classList.contains("details-episodes")) return undefined;
        const cards = Array.from(row.children).filter((node): node is HTMLElement => node instanceof HTMLElement);
        const first = cards[0], last = cards.at(-1);
        if (first === undefined || last === undefined) return 0;
        // A right-to-left row starts at its right edge: its leading inset is the right padding and its trailing space the left.
        // Clear stale leading padding first so a direction flip on a cached episode row reads its stylesheet inset,
        // without mutating style attributes while the cached row keeps the same direction.
        const rightToLeft = getComputedStyle(row).direction === "rtl";
        const prop = rightToLeft ? "paddingLeft" : "paddingRight";
        const other = rightToLeft ? "paddingRight" : "paddingLeft";
        const previous = SkylineScroll.episodePadding.get(row);
        if ((previous !== undefined && previous.prop !== prop) || row.style[other] !== "") row.style[other] = "";
        const style = getComputedStyle(row), inset = parseFloat(rightToLeft ? style.paddingRight : style.paddingLeft);
        const cardStyle = getComputedStyle(first);
        // offsetWidth rounds Compact's 309.6px still before multiplying the pitch.
        const width = parseFloat(cardStyle.width), spacing = parseFloat(rightToLeft ? cardStyle.marginLeft : cardStyle.marginRight);
        const contentWidth = cards.length * width + (cards.length - 1) * spacing;
        // Extra right-edge paint must not move the stepped terminal boundary.
        const paintEnd = parseFloat(style.getPropertyValue("--episode-paint-end")) || 0;
        // Leading padding includes one card spacing (episodeRailSlot), unless the
        // loaded window includes the series' first season and the measured 40px
        // shift has removed it. Scroll steps do not include that spacing, so the
        // clamp viewport adds it back.
        const viewport = row.clientWidth - paintEnd - inset + width * .025 + 2 + spacing;
        const maximum = episodeRailOffset(cards.length - 1, cards.length, width, spacing, viewport);
        const next = `${Math.max(0, row.clientWidth + maximum - inset - contentWidth - spacing)}px`;
        if (previous?.prop !== prop || previous.value !== next) {
            row.style[prop] = next;
            SkylineScroll.episodePadding.set(row, { prop, value: next });
        }
        return maximum;
    }

    static episodeOffset(row: HTMLElement, element: HTMLElement): number {
        const maximum = SkylineScroll.prepareEpisodeRow(row) ?? 0;
        const first = row.firstElementChild as HTMLElement | null;
        if (first === null) return 0;
        // Right to left: the first card is the rightmost, so the distance runs from its right edge and the offset is negative.
        if (getComputedStyle(row).direction === "rtl") return -Math.min(maximum, Math.max(0, first.offsetLeft + first.offsetWidth - element.offsetLeft - element.offsetWidth));
        return Math.min(maximum, Math.max(0, element.offsetLeft - first.offsetLeft));
    }

    move(node: HTMLElement, left: number, top: number, duration = 200, ease: (progress: number) => number = easeOutCubic): void {
        if (this.planned !== undefined) { this.planned.set(node, { left, top }); return; }
        const previous = this.frames.get(node);
        const target = this.targets.get(node);
        const reduced = reducedMotion();
        if (!reduced && previous !== undefined && target?.left === left && target.top === top) return;
        if (previous !== undefined) cancelAnimationFrame(previous);
        this.frames.delete(node);
        this.targets.set(node, { left, top });
        const fromLeft = node.scrollLeft;
        const fromTop = node.scrollTop;
        // scrollTop clamps to whole device pixels, so a sub-pixel target is already in place.
        const still = Math.abs(node.scrollLeft - left) < 1 && Math.abs(node.scrollTop - top) < 1;
        if (reduced || still) {
            if (fromLeft !== left) node.scrollLeft = left;
            if (fromTop !== top) node.scrollTop = top;
            return;
        }
        if (previous === undefined) node.dispatchEvent(new Event(SCROLL_START_EVENT));
        this.run(node, { fromLeft, fromTop, left, top, start: performance.now(), duration, ease, ...(this.revealUp === undefined ? {} : { up: this.revealUp }) });
    }

    /** The move `node` is making now. */
    motion(node: HTMLElement): Motion | undefined {
        return this.frames.has(node) ? this.motions.get(node) : undefined;
    }

    /** Carries on `motion` on `node` from where its own curve is now, replacing any other move there. */
    resume(node: HTMLElement, motion: Motion): void {
        const previous = this.frames.get(node);
        if (previous !== undefined) cancelAnimationFrame(previous);
        this.targets.set(node, { left: motion.left, top: motion.top });
        this.run(node, motion);
    }

    private run(node: HTMLElement, motion: Motion): void {
        const { fromLeft, fromTop, left, top, start, duration, ease } = motion;
        this.motions.set(node, motion);
        const frame = (now: number): void => {
            if (!node.isConnected) {
                this.frames.delete(node);
                return;
            }
            const progress = Math.min(1, (now - start) / duration);
            const eased = ease(progress);
            node.scrollLeft = fromLeft + (left - fromLeft) * eased;
            node.scrollTop = fromTop + (top - fromTop) * eased;
            if (progress < 1) this.frames.set(node, requestAnimationFrame(frame));
            else this.frames.delete(node);
        };
        this.frames.set(node, requestAnimationFrame(frame));
    }

    /**
     * Where `reveal` would move `viewport` for `element` now, without moving anything. `up` stands in for the
     * previous focus, which a repaint has already removed.
     */
    revealTarget(element: HTMLElement, container: HTMLElement, viewport: HTMLElement, up: boolean): { left: number; top: number } | undefined {
        const planned = new Map<HTMLElement, { left: number; top: number }>();
        const pinned = this.pinnedShelf;
        this.planned = planned;
        try { this.reveal(element, container, undefined, up); } finally { this.planned = undefined; this.pinnedShelf = pinned; }
        return planned.get(viewport);
    }

    reveal(element: HTMLElement, container: HTMLElement, previous?: Element | null, movingUp?: boolean): void {
        if (element.matches(".live-tv-grid > .live-tv-card")) {
            const grid = element.parentElement!;
            // Use unscaled bounds throughout the 130 ms focus lift. Restore deep
            // selections at centre, then scroll only as far as a move requires.
            const top = element.offsetTop;
            const height = element.offsetHeight;
            if (!previous || !grid.contains(previous)) {
                grid.scrollTop = element.matches(":nth-child(-n+8)") ? 0 : top - (grid.clientHeight - height) / 2;
            } else {
                const end = grid.scrollHeight - grid.clientHeight;
                const lower = top + height - grid.clientHeight + 88;
                const upper = top - 88;
                this.move(grid, 0, Math.max(0, Math.min(end, Math.max(lower, Math.min(grid.scrollTop, upper)))));
            }
            return;
        }
        if (element.closest(".settings-categories") !== null) return;
        if (element.closest(".browse-nav, .skyline-selector:not(.details-audio-picker)") !== null) return;
        const viewport = element.closest<HTMLElement>(".browse-panel-list, .browse-letters, .details-popover-scroll, .details-audio-picker, .settings-modal-options, .settings-pane, .skyline-content, .accounts-rail, .accounts-pane, .accounts-settings, .audiobook-description-body, .audio-player-modal-list, .rows-editor-list") ?? container;
        // TVAlphabetRail.swift:43-44: the open rail scrolls to the focused letter. Entering, its chips are still growing
        // from 10 to 38, so measure the letter where it lands: each open chip is 38 tall, 4 below the one above. The rail draws
        // into the bottom safe area like Apple's ScrollView but reveals within its frame, so its bottom padding stays clear.
        if (viewport.matches(".browse-letters")) {
            const top = Array.prototype.indexOf.call(viewport.children, element) * (OPEN_LETTER + LETTER_GAP);
            const bottom = top + OPEN_LETTER;
            const visible = viewport.clientHeight - parseFloat(getComputedStyle(viewport).paddingBottom);
            const target = top < viewport.scrollTop ? top : bottom > viewport.scrollTop + visible ? bottom - visible : viewport.scrollTop;
            viewport.scrollTop = target;
            // A still-collapsed column is too short to scroll that far; finish once the chip has grown.
            if (viewport.scrollTop < target) {
                const grown = (event: TransitionEvent): void => {
                    if (event.propertyName !== "height") return;
                    element.removeEventListener("transitionend", grown);
                    if (document.activeElement === element) viewport.scrollTop = target;
                };
                element.addEventListener("transitionend", grown);
            }
            return;
        }
        // TVActionPopoverMenu.onAppear: a long list opens with its initial row in the centre. Apple draws no other anchor;
        // its native focus scroll then keeps the moving row in the middle of the window (#542, S95C 4c319416 vs Apple 9b8b3528).
        // TVHomeCustomizeOverlay.rowStackView scrolls the highlighted row to the centre the same way.
        if (viewport.matches(".details-popover-scroll, .audio-player-modal-list, .rows-editor-list")) {
            const top = Math.min(viewport.scrollHeight - viewport.clientHeight, Math.max(0, element.offsetTop - (viewport.clientHeight - element.offsetHeight) / 2));
            if (previous === undefined || previous === null || !viewport.contains(previous)) viewport.scrollTop = top;
            else this.move(viewport, 0, top);
            return;
        }
        if (element.closest("[data-scroll-top]") !== null) {
            this.pinnedShelf = null;
            this.move(viewport, 0, 0);
            return;
        }
        if (element.closest(".person-filmography-filters") !== null ||
            (container.dataset.view === "search" && element.closest(".search-filters, .search-field") !== null)) {
            this.move(viewport, 0, 0);
            return;
        }
        // TVOverflowColumn: the first and last row rest at the ends, so its 16pt inset scrolls into view
        // and the fade and chevron clear there.
        if (viewport.matches(".accounts-rail, .accounts-pane")) {
            if (element === viewport.firstElementChild) { this.move(viewport, 0, 0); return; }
            if (element === viewport.lastElementChild) { this.move(viewport, 0, viewport.scrollHeight - viewport.clientHeight); return; }
        }
        const row = element.closest<HTMLElement>(".browse-row");
        let rowTarget: number | undefined;
        let cardRect: DOMRect | undefined;
        if (row !== null) {
            const bounds = row.getBoundingClientRect();
            cardRect = element.getBoundingClientRect();
            if (performanceMode()) {
                // The focus scale lands at once here, so the reveal measures the layout box without it (centred origin), as Apple's unscaled offsets.
                const width = element.offsetWidth, height = element.offsetHeight;
                cardRect = new DOMRect((cardRect.left + cardRect.right - width) / 2, (cardRect.top + cardRect.bottom - height) / 2, width, height);
            }
            // Rows padded for a focus lift keep the lifted card inside that padding.
            const style = getComputedStyle(row);
            // --reveal-end is the row's end inset: the right edge, or the left one when the row reads right to left.
            const rightToLeft = style.direction === "rtl";
            const reveal = parseFloat(style.getPropertyValue("--reveal-end"));
            const left = Math.max(12, rightToLeft ? reveal || parseFloat(style.paddingLeft) : parseFloat(style.paddingLeft));
            const right = Math.max(12, rightToLeft ? parseFloat(style.paddingRight) : reveal || parseFloat(style.paddingRight));
            // Apple keeps a final group of cards; the terminal episode need not occupy the leading slot.
            const delta = cardRect.left < bounds.left + left ? cardRect.left - bounds.left - left : cardRect.right > bounds.right - right ? cardRect.right - bounds.right + right : 0;
            rowTarget = row.classList.contains("details-episodes") ? SkylineScroll.episodeOffset(row, element) : row.classList.contains("details-season-chips") && element.getAttribute("aria-pressed") === "true" ? SkylineScroll.seasonOffset(row, element) : rightToLeft ? Math.min(0, row.scrollLeft + delta) : Math.max(0, row.scrollLeft + delta);
        }
        if (container.dataset.view === "search" && element.closest(".search-people-rail") !== null) {
            if (row !== null && rowTarget !== undefined) this.move(row, rowTarget, 0);
            this.move(viewport, 0, 0);
            return;
        }
        // Batch vertical geometry reads before mutating `row.scrollLeft` so sideways card moves never force a second layout.
        const rect = cardRect ?? element.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        if (row !== null && rowTarget !== undefined) this.move(row, rowTarget, 0);
        // tvOS pins the primary Series viewport; Large lifts the hero so its rail still fits.
        if (this.restoreDetailsAnchor(element, viewport)) return;
        // [data-detail-section] is Related, the box set and the collections rows, the poster rails Movie centres alike.
        const section = element.closest<HTMLElement>('.details-people, .details-extras, [data-detail-section], .details-facts');
        if (section !== null) {
            if (previous !== undefined && previous !== element && section.contains(previous)) return;
            if (section.classList.contains('details-facts')) {
                this.move(viewport, 0, viewport.scrollHeight - viewport.clientHeight);
                return;
            }
            const header = section.previousElementSibling?.getBoundingClientRect();
            if (header === undefined) return;
            const headingTop = viewport.scrollTop + header.top - bounds.top;
            const up = movingUp ?? (previous?.isConnected === true && previous.getBoundingClientRect().top > rect.top);
            const series = container.querySelector('.details-hero')?.getAttribute('data-media-type') === 'series';
            const cast = section.classList.contains('details-people');
            const posters = section.hasAttribute('data-detail-section');
            // Larger posters lift the heading: Series Down keeps the native reveal's card bottom, and
            // Movie's centred section (TVDetailFocusScroll.swift:81, 94-103) grows half above its centre.
            // The box set section matches Related's height (TVBoxSetRow.swift:20-27,67), so it shares the heading.
            const art = posters ? element.querySelector<HTMLElement>('.browse-art') : null;
            const growth = art === null ? 0 : parseFloat(getComputedStyle(art).height) - DETAILS_MEASURED_POSTER_HEIGHT;
            const centered = series && cast ? DETAILS_CENTER_HEADING.seriesCast : !series && posters ? DETAILS_CENTER_HEADING.moviePosters - growth / 2 : undefined;
            const target = centered ?? (up ? DETAILS_UP_HEADING : cast ? DETAILS_DOWN_HEADING.cast : posters ? DETAILS_DOWN_HEADING.posters - growth : DETAILS_DOWN_HEADING.trailers);
            // A section fully reachable on the unscrolled page needs no upward reveal.
            const artwork = element.querySelector('.browse-art');
            const visibleAtTop = headingTop >= 0 && viewport.scrollTop + (artwork ?? element).getBoundingClientRect().bottom - bounds.top <= viewport.clientHeight;
            this.revealUp = up;
            // Movie's centring scrollTo runs in withAnimation(.easeInOut(duration: 0.45)) (TVDetailFocusScroll.swift:57, 102-104).
            const motion = !series && posters ? MOVIE_HERO_SCROLL : undefined;
            try { this.move(viewport, 0, up && visibleAtTop ? 0 : Math.max(0, headingTop - target), motion?.duration, motion?.ease); } finally { this.revealUp = undefined; }
            return;
        }
        const shelf = element.closest<HTMLElement>('[data-scroll-align="bottom"]');
        if (shelf !== null) {
            if (shelf.getAttribute("data-scroll-anchor") === "top") {
                shelf.removeAttribute("data-scroll-anchor");
                this.pinnedShelf = shelf;
                const section = shelf.getBoundingClientRect();
                this.move(viewport, 0, Math.max(0, viewport.scrollTop + section.top - bounds.top));
                return;
            }
            // CalendarView.shelfGainedFocus bottom-aligns only after the day
            // changes (CalendarView.swift:400-407). The first landing has no
            // previous day, so the focus engine reveals the card with the
            // least scrolling. A card already on screen stays put; one below
            // the page is revealed, then pinned so sideways moves do not scroll.
            if (shelf === this.pinnedShelf) return;
            const previous = this.pinnedShelf;
            this.pinnedShelf = shelf;
            if (previous === null) {
                const target = element.getBoundingClientRect();
                if (target.top >= bounds.top && target.bottom <= bounds.bottom) return;
                const delta = target.top < bounds.top ? target.top - bounds.top : target.bottom - bounds.bottom;
                this.move(viewport, 0, Math.max(0, viewport.scrollTop + delta));
                return;
            }
            const section = shelf.getBoundingClientRect();
            // CalendarView.shelfGainedFocus scrolls the day to anchor .bottom
            // (CalendarView.swift:400-407). The id is the shelf; its 6pt
            // bottom padding is outside that id (CalendarView.swift:339-344).
            // The page ignores only the top and horizontal safe areas, and the
            // settled shelf bottom is y1010: heading y455, poster top y541.
            const bottom = viewport.scrollTop + section.bottom - (bounds.bottom - 70);
            const heading = viewport.scrollTop + section.top - bounds.top;
            this.move(viewport, 0, Math.max(0, Math.min(bottom, heading)));
            return;
        }
        if (container.dataset.view === "personal:history" && element.closest(".catalog-grid") !== null) {
            // HistoryView's plain ScrollView uses native edge reveal, not Home's row alignment.
            // Keep the measured compact anchor, bounded by the complete focused card.
            // Use final focus geometry so animation frames cannot retarget the scroll.
            const art = element.querySelector<HTMLElement>(".browse-art");
            if (art !== null) {
                const height = parseFloat(getComputedStyle(art).height);
                const artRect = art.getBoundingClientRect();
                const top = artRect.top + (artRect.height - height) / 2;
                const gap = parseFloat(getComputedStyle(element).getPropertyValue("--card-caption-gap"));
                const captionLift = Math.max(0, height * .025 + 8 - gap);
                const focusedHeight = Math.max(height * 1.025, element.offsetHeight + captionLift);
                const anchor = Math.min(HISTORY_POSTER_TOP, bounds.bottom - 32 - focusedHeight);
                const firstRow = element.offsetTop === (element.parentElement?.firstElementChild as HTMLElement | null)?.offsetTop;
                const delta = top < bounds.top + 12 ? top - bounds.top - 12 : top > anchor ? top - anchor : 0;
                this.move(viewport, 0, firstRow ? 0 : Math.max(0, viewport.scrollTop + delta));
                return;
            }
        }
        // Apple's Requests band is view-aligned: the focused row's top sits on the band's top.
        // Apple view-aligns a Home row (`scrollTargetBehavior(.viewAligned)` on TVSkylineSectionFeed)
        // and a Requests row, so the focused row's top sits on the band's top.
        const aligned = element.closest<HTMLElement>(".requests-row") ?? element.closest<HTMLElement>(".skyline-home .home-section");
        if (aligned !== null) {
            this.move(viewport, 0, viewport.scrollTop + aligned.getBoundingClientRect().top - bounds.top);
            return;
        }
        if (viewport.matches(".settings-pane.settings-controls")) {
            // tvOS reveals against the pane before its caption changes. Mid-list stops leave
            // 180 px for following controls. At either end the ScrollView's padding wins.
            const height = this.settingsPaneHeights.get(viewport) ?? bounds.height;
            this.settingsPaneHeights.set(viewport, bounds.height);
            const inset = 180;
            const top = viewport.scrollTop + rect.top - bounds.top;
            const bottom = top + rect.height;
            const end = viewport.scrollHeight - height;
            const target = Math.min(end, top - inset, Math.max(viewport.scrollTop, bottom + inset - height));
            // A longer new caption or an inline error must still fit above the help bar.
            const required = viewport.scrollTop + settingsRevealBottom(element, rect.bottom) - bounds.bottom + 32;
            // Down on the last row reveals the same row again. Leave it where it is.
            const stop = `${viewport.dataset.scrollKey} ${element.dataset.focus}`;
            const again = stop === this.settingsStop && required <= viewport.scrollTop && top - 12 >= viewport.scrollTop;
            this.settingsStop = stop;
            if (again) return;
            this.move(viewport, 0, Math.max(0, target, Math.min(top - 12, required)));
            return;
        }
        if (viewport.classList.contains("settings-modal-options")) {
            // TVSettingsComponents.scrollToFocusedOption centres the selection where space permits.
            const centre = viewport.scrollTop + (rect.top + rect.bottom - bounds.top - bounds.bottom) / 2;
            this.move(viewport, 0, Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, centre)));
            return;
        }
        const margins = getComputedStyle(element);
        let posterTop = rect.top;
        const searchPoster = container.dataset.view === "search" && element.closest(".browse-grid") !== null;
        if (searchPoster) {
            const art = element.querySelector<HTMLElement>(".browse-art");
            if (art !== null) {
                const artRect = art.getBoundingClientRect();
                const style = getComputedStyle(art);
                // Reveal the final focused bounds, independent of the current lift animation frame.
                const focusedHeight = parseFloat(style.height) * parseFloat(style.getPropertyValue("--card-focus-scale"));
                posterTop = artRect.top + (artRect.height - focusedHeight) / 2;
            }
        }
        // Up in Search rests the focused poster ring at 495 so the field and filter pills stay
        // on screen. The removed 160.4 scroll-margin pinned a different path and clipped those pills.
        const topEdge = bounds.top + (searchPoster ? 495 : Math.max(12, parseFloat(margins.scrollMarginTop) || 0));
        const bottomEdge = bounds.bottom - (container.dataset.view === "search"
            ? Math.max(32, parseFloat(getComputedStyle(viewport).scrollPaddingBottom) || 0)
            : Math.max(32, parseFloat(margins.scrollMarginBottom) || 0));
        const revealBottom = viewport.classList.contains("settings-pane")
            ? Math.min(settingsRevealBottom(element, rect.bottom), rect.top + bottomEdge - topEdge)
            : rect.bottom;
        const delta = posterTop < topEdge ? posterTop - topEdge : revealBottom > bottomEdge ? revealBottom - bottomEdge : 0;
        // Opening selectors scale their rectangles, while scrollTop stays in unscaled CSS pixels.
        const scale = bounds.height / viewport.offsetHeight;
        this.move(viewport, 0, Math.max(0, viewport.scrollTop + delta / scale));
    }

    stop(): void {
        for (const frame of this.frames.values()) cancelAnimationFrame(frame);
        this.frames.clear();
        this.pinnedShelf = null;
    }
}
