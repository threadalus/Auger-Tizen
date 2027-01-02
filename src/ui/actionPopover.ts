// Shared Apple TV TVActionPopoverMenu and TVActionMenuPlacement
// (silo-apple b4e4855e: tvOS/Screens/Detail/TVActionPopoverMenu.swift, tvOS/Components/TVActionMenu.swift).

import { el } from "./screen.ts";
import { transportSparklesIcon } from "../player/playerIcons.ts";

/** TVActionPopoverMenu.width. */
export const POPOVER_WIDTH = 560;
/** TVActionMenuPlacement.anchorGap. */
export const POPOVER_ANCHOR_GAP = 16;
/** TVActionMenuPlacement.screenInset. */
export const POPOVER_SCREEN_INSET = 48;
/** SiloTheme.Skyline.dropdownPadding. */
export const POPOVER_PADDING = 14;
/** TVActionPopoverMenu.maxRows. */
export const POPOVER_MAX_ROWS = 8;
/** TVActionPopoverMenu.rowHeightEstimate. */
export const POPOVER_ROW_HEIGHT_ESTIMATE = 72;
/** Keeps the anchor control's normal focused styling while its action popover owns focus (`isTVMenuOpen`). */
export const MENU_OPEN_CLASS = "card-menu-open";

export interface PopoverBox {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

export interface PopoverPlacement {
    readonly left: number;
    readonly top: number;
    readonly maxHeight: number;
    readonly opensLeft: boolean;
}

/**
 * TVActionMenuPlacement (TVActionMenu.swift:314-345):
 * Physical right of anchor first, else physical left, else clamped to screen inset;
 * top-aligned with anchor, shifted up only as far as needed to clear the bottom inset.
 */
export function popoverPlacement(
    anchor: PopoverBox,
    panelHeight: number,
    viewport: { readonly width: number; readonly height: number },
    width = POPOVER_WIDTH,
): PopoverPlacement {
    const right = anchor.left + anchor.width + POPOVER_ANCHOR_GAP;
    const left = anchor.left - POPOVER_ANCHOR_GAP - width;
    let x: number;
    let opensLeft: boolean;
    if (right + width <= viewport.width - POPOVER_SCREEN_INSET) {
        x = right;
        opensLeft = false;
    } else if (left >= POPOVER_SCREEN_INSET) {
        x = left;
        opensLeft = true;
    } else {
        x = Math.max(POPOVER_SCREEN_INSET, viewport.width - POPOVER_SCREEN_INSET - width);
        opensLeft = false;
    }
    const maxHeight = Math.max(0, viewport.height - POPOVER_SCREEN_INSET * 2);
    const bottomLimit = viewport.height - POPOVER_SCREEN_INSET - Math.min(panelHeight, maxHeight);
    const y = Math.max(POPOVER_SCREEN_INSET, Math.min(anchor.top, bottomLimit));
    return { left: Math.round(x), top: Math.round(y), maxHeight: Math.round(maxHeight), opensLeft };
}

/**
 * Anchor layout box in viewport coordinates, matching UIKit's unscaled focusedItemFrame:
 * - Poster/still cards use their artwork frame (TVMediaCard Button wraps artwork, not caption).
 * - Details circle buttons account for their expanded pill width when opened mid-transition.
 * - Other controls use their unscaled layout box around their drawn centre.
 */
export function anchorBox(anchor: HTMLElement | undefined): PopoverBox | undefined {
    if (anchor === undefined || !anchor.isConnected || anchor.offsetWidth === 0) return undefined;
    if (anchor.classList.contains("browse-card")) {
        const art = anchor.querySelector(".browse-art");
        if (art instanceof HTMLElement && art.offsetWidth > 0) {
            const drawn = art.getBoundingClientRect();
            return {
                left: drawn.left + (drawn.width - art.offsetWidth) / 2,
                top: drawn.top + (drawn.height - art.offsetHeight) / 2,
                width: art.offsetWidth,
                height: art.offsetHeight,
            };
        }
    }
    const drawn = anchor.getBoundingClientRect();
    if (drawn.width === 0 || drawn.height === 0) return undefined;
    if (anchor.classList.contains("details-circle")) {
        const label = anchor.querySelector(".details-action-label");
        const style = getComputedStyle(anchor);
        const settled = !(label instanceof HTMLElement)
            || (parseFloat(style.paddingLeft) >= 27.5 && label.offsetWidth >= label.scrollWidth - 1);
        const expanded = label instanceof HTMLElement
            ? Math.ceil(56 + 38 + 14 + Math.min(320, label.scrollWidth))
            : anchor.offsetWidth;
        const width = settled ? anchor.offsetWidth : Math.max(anchor.offsetWidth, expanded);
        const rtl = style.direction === "rtl";
        return {
            left: settled ? drawn.left + (drawn.width - width) / 2 : rtl ? drawn.right - width : drawn.left,
            top: drawn.top + (drawn.height - anchor.offsetHeight) / 2,
            width,
            height: anchor.offsetHeight,
        };
    }
    return {
        left: drawn.left + (drawn.width - anchor.offsetWidth) / 2,
        top: drawn.top + (drawn.height - anchor.offsetHeight) / 2,
        width: anchor.offsetWidth,
        height: anchor.offsetHeight,
    };
}

/** Applies the 8-row / viewport scroll cap and positions `panel` beside `anchor`. */
export function placePopover(
    panel: HTMLElement,
    anchor: HTMLElement | undefined,
    list?: HTMLElement,
    rowCount?: number,
    anchorOverride?: PopoverBox,
): PopoverPlacement {
    const viewport = { width: window.innerWidth || 1920, height: window.innerHeight || 1080 };
    const maxHeight = Math.max(0, viewport.height - POPOVER_SCREEN_INSET * 2);
    panel.style.maxHeight = `${maxHeight}px`;
    if (list !== undefined) {
        let extraHeight = 0;
        for (const child of Array.from(panel.children)) {
            if (child !== list && child instanceof HTMLElement) extraHeight += child.offsetHeight;
        }
        const maxListHeight = Math.min(
            POPOVER_MAX_ROWS * POPOVER_ROW_HEIGHT_ESTIMATE,
            Math.max(0, maxHeight - POPOVER_PADDING * 2 - extraHeight),
        );
        const count = rowCount ?? list.querySelectorAll("button").length;
        const needsScroll = count > POPOVER_MAX_ROWS || list.scrollHeight > maxListHeight + 1;
        list.classList.toggle("details-popover-scroll", needsScroll);
        list.classList.toggle("action-popover-scroll", needsScroll);
        list.style.maxHeight = needsScroll ? `${maxListHeight}px` : "";
    }
    const panelHeight = panel.offsetHeight;
    const panelWidth = panel.offsetWidth || POPOVER_WIDTH;
    const box = anchorOverride ?? anchorBox(anchor);
    const placement = box === undefined
        ? {
            left: Math.round((viewport.width - panelWidth) / 2),
            top: Math.round((viewport.height - Math.min(panelHeight, maxHeight)) / 2),
            maxHeight,
            opensLeft: false,
        }
        : popoverPlacement(box, panelHeight, viewport, panelWidth);
    panel.style.left = `${placement.left}px`;
    panel.style.top = `${placement.top}px`;
    panel.dataset.opensLeft = String(placement.opensLeft);
    panel.style.transformOrigin = placement.opensLeft ? "top right" : "top left";
    return placement;
}

/** SF Symbols drawn inside TVActionPopoverMenu on a 24-unit grid. */
const POPOVER_ICON_PATHS = {
    "checkmark": '<path d="M4 12.5 9.5 18 20 6.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>',
    "chevron.left": '<path d="M15 5 8 12 15 19" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    "chevron.right": '<path d="M9 5 16 12 9 19" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    "checkmark.circle": '<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="m7.8 12.3 2.9 2.9 5.6-6.1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "checkmark.circle.fill": '<circle cx="12" cy="12" r="9.5" fill="currentColor"/><path d="m7.8 12.3 2.9 2.9 5.6-6.1" fill="none" stroke="var(--icon-ink, #000)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
    "circle": '<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.9"/>',
    "checklist": '<path d="m4 7 1.8 1.8L9 5.5M4 12.5 5.8 14.3 9 11M4 18 5.8 19.8 9 16.5M12 7h8M12 12.5h8M12 18h8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "heart": '<path d="M12 20.3S3.5 15.1 3.5 9.1A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8.5 2.5c0 6-8.5 11.2-8.5 11.2Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "heart.fill": '<path d="M12 20.3S3.5 15.1 3.5 9.1A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8.5 2.5c0 6-8.5 11.2-8.5 11.2Z" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "heart.slash": '<path d="M12 20.3S3.5 15.1 3.5 9.1A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8.5 2.5c0 6-8.5 11.2-8.5 11.2Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="m3.5 3.5 17 17" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    "bookmark": '<path d="M6.5 3.5h11v17L12 16.6l-5.5 3.9Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "bookmark.fill": '<path d="M6.5 3.5h11v17L12 16.6l-5.5 3.9Z" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "bookmark.slash": '<path d="M6.5 3.5h11v17L12 16.6l-5.5 3.9Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="m3.5 3.5 17 17" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    "hand.thumbsup": '<path d="M3.5 10.5h4v9.5h-4Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M7.5 10.5 11 4.2c.5-.9 1.6-1.1 2.3-.5.5.4.7 1 .6 1.6l-.6 3.7h5c1.2 0 2.1 1.1 1.8 2.3l-1.3 6c-.2.9-1 1.6-2 1.6H7.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/>',
    "hand.thumbsdown": '<g transform="rotate(180 12 12)"><path d="M3.5 10.5h4v9.5h-4Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M7.5 10.5 11 4.2c.5-.9 1.6-1.1 2.3-.5.5.4.7 1 .6 1.6l-.6 3.7h5c1.2 0 2.1 1.1 1.8 2.3l-1.3 6c-.2.9-1 1.6-2 1.6H7.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/></g>',
    "xmark.circle": '<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="m8.6 8.6 6.8 6.8m0-6.8-6.8 6.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    "trash": '<path d="M4 6h16M9 6V3.5h6V6M6.5 6l1 14.5h9l1-14.5M10 10.5v6M14 10.5v6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "info.circle": '<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M12 11v5.5M12 7.5v.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    "star": '<path d="M12 3.2 14.6 8.8 20.8 9.6 16.2 13.8 17.4 20 12 17 6.6 20 7.8 13.8 3.2 9.6 9.4 8.8Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "star.slash": '<path d="M12 3.2 14.6 8.8 20.8 9.6 16.2 13.8 17.4 20 12 17 6.6 20 7.8 13.8 3.2 9.6 9.4 8.8Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="m3.5 3.5 17 17" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    "folder": '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4.2l2 2h6.8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    "folder.badge.plus": '<path d="M12.5 18.5h-7a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h4.2l2 2h6.8a2 2 0 0 1 2 2v2M17.5 14v6M14.5 17h6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "exclamationmark.triangle": '<path d="M12 4 21 19.5H3ZM12 10v4.5M12 17v.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "arrow.clockwise": '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.8h-4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "shuffle": '<path d="M3.5 7h4l8 10h5M17.5 4.5 20.5 7l-3 2.5M3.5 17h4l2.2-2.8M13.3 9.8 15.5 7h5M17.5 14.5 20.5 17l-3 2.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
    "person.3": '<path d="M12 4a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM5 7a2.3 2.3 0 1 1 0 4.6A2.3 2.3 0 0 1 5 7ZM19 7a2.3 2.3 0 1 1 0 4.6A2.3 2.3 0 0 1 19 7ZM6.5 19c0-4 2.5-6 5.5-6s5.5 2 5.5 6ZM1 18c0-2.5 1.5-4 3.5-4M23 18c0-2.5-1.5-4-3.5-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    "film.stack": '<path d="M3 6h18v15H3ZM6 3h12M3 11h18M3 16h18M7 6v15M17 6v15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    "translate": '<path d="M2 5h12M8 2v3M5 5c0 6 5 9 9 10M12 5c0 6-5 9-9 10M13 22l5-12 5 12M15 18h6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
} as const;

export type PopoverSymbol = keyof typeof POPOVER_ICON_PATHS | "sparkles";

export function popoverIcon(symbol: PopoverSymbol, extraClass = ""): HTMLElement {
    const dirClass = symbol === "chevron.left" ? " icon-backward" : symbol === "chevron.right" ? " icon-forward" : "";
    const slot = el("span", `action-popover-icon${extraClass ? ` ${extraClass}` : ""}${dirClass}`);
    slot.setAttribute("aria-hidden", "true");
    slot.dataset.symbol = symbol;
    if (symbol === "sparkles") {
        slot.classList.add("action-popover-sparkles");
        slot.innerHTML = transportSparklesIcon();
        const svg = slot.querySelector("svg");
        if (svg !== null) svg.dataset.symbol = "sparkles";
        return slot;
    }
    slot.innerHTML = `<svg viewBox="0 0 24 24" data-symbol="${symbol}">${POPOVER_ICON_PATHS[symbol]}</svg>`;
    return slot;
}

export function popoverSpacerIcon(extraClass = ""): HTMLElement {
    const slot = el("span", `action-popover-icon action-popover-icon-empty${extraClass ? ` ${extraClass}` : ""}`);
    slot.setAttribute("aria-hidden", "true");
    return slot;
}

export function popoverDivider(): HTMLElement {
    const divider = el("div", "action-popover-divider");
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-hidden", "true");
    return divider;
}

export function popoverSubmenuHeader(title: string): HTMLElement {
    const header = el("div", "action-popover-header");
    header.setAttribute("role", "heading");
    header.setAttribute("aria-level", "2");
    const chevron = popoverIcon("chevron.left", "action-popover-back-icon");
    header.append(chevron, el("span", "action-popover-header-title", title));
    return header;
}

export interface PopoverRowOptions {
    readonly key: string;
    readonly title: string;
    readonly detail?: string | undefined;
    readonly icon?: PopoverSymbol | undefined;
    readonly selected?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly destructive?: boolean | undefined;
    readonly submenu?: boolean | undefined;
    readonly role?: string | undefined;
    readonly rowClass?: string | undefined;
    readonly labelClass?: string | undefined;
    readonly iconClass?: string | undefined;
    readonly destructiveClass?: string | undefined;
    readonly onSelect: () => void;
}

export function popoverRowButton(options: PopoverRowOptions): HTMLButtonElement {
    const classes = ["action-popover-row"];
    if (options.rowClass) classes.push(options.rowClass);
    if (options.destructive === true) {
        classes.push("action-popover-destructive");
        if (options.destructiveClass) classes.push(options.destructiveClass);
    }
    const button = el("button", classes.join(" "));
    button.type = "button";
    button.tabIndex = -1;
    button.setAttribute("data-focus", options.key);
    if (options.role) button.setAttribute("role", options.role);
    if (options.selected !== undefined) button.setAttribute("aria-checked", String(options.selected));
    if (options.disabled === true) button.setAttribute("aria-disabled", "true");
    const symbol: PopoverSymbol | undefined = options.selected === true ? "checkmark" : options.icon;
    const leading = symbol !== undefined ? popoverIcon(symbol, options.iconClass) : popoverSpacerIcon(options.iconClass);
    const copy = el("span", "action-popover-copy");
    copy.append(el("span", `action-popover-title${options.labelClass ? ` ${options.labelClass}` : ""}`, options.title));
    if (options.detail !== undefined && options.detail !== "") {
        copy.append(el("small", "action-popover-detail details-option-subtext", options.detail));
    }
    button.append(leading, copy);
    if (options.submenu === true) {
        button.dataset.submenu = "true";
        button.append(popoverIcon("chevron.right", "action-popover-chevron"));
    }
    button.addEventListener("click", () => {
        if (button.getAttribute("aria-disabled") === "true") return;
        options.onSelect();
    });
    return button;
}
