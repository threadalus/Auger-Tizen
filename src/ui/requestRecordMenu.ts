import { translate } from "../i18n/translate.ts";
import { MENU_OPEN_CLASS, placePopover, popoverRowButton } from "./actionPopover.ts";
import { actionButton } from "./browseViews.ts";
import type { FocusItem } from "./browseFocus.ts";
import { centredDialog } from "./confirmationDialog.ts";
import { remoteKey } from "./keys.ts";
import { el } from "./screen.ts";
import { listenSelectRelease, releasedSelect, swallowSelect } from "./selectRelease.ts";

export interface RequestRecordMenuOptions {
    readonly container: HTMLElement;
    readonly title: string;
    /** Apple's TVCardMenu Cancel Request. Omitted when canCancel is false. */
    readonly cancel?: () => void;
    /** Apple's TVCardMenu Remove Request. Omitted when canRemove is false. */
    readonly remove?: () => void;
    /** Menu or confirmation dismissed without a write. Focus returns to the card. */
    readonly onClose: () => void;
}

/** Apple's TVCardMenu popover and system remove alert on a request card (TVRequestsPage.swift:128-181). */
export class RequestRecordMenu {
    private panel: HTMLElement | undefined;
    private anchor: HTMLElement | undefined;
    private mode: "menu" | "alert" = "menu";
    private items: FocusItem[] = [];
    private options: RequestRecordMenuOptions | undefined;
    private readonly onKey = (event: KeyboardEvent): void => {
        if (!this.active) return;
        const key = remoteKey(event);
        if (key === undefined && event.key !== "Tab") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (key === "back") { this.close(); return; }
        const horizontal = this.mode === "alert" && (key === "left" || key === "right");
        if (key === "up" || key === "down" || horizontal || event.key === "Tab") {
            const index = this.items.findIndex(item => item.element === document.activeElement);
            const step = key === "up" || key === "left" || event.shiftKey ? -1 : 1;
            this.items[Math.max(0, Math.min(this.items.length - 1, index + step))]?.element.focus({ preventScroll: true });
        }
        // Enter waits for its release (onRelease).
    };
    private readonly onRelease = (event: KeyboardEvent): void => {
        if (remoteKey(event) !== "enter") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        // tvOS chooses on Select's release, only the button the press was made on and still focused.
        const pressed = releasedSelect();
        if (pressed !== undefined && pressed === document.activeElement) this.items.find(item => item.element === pressed)?.element.click();
    };

    get active(): boolean { return this.panel !== undefined; }

    open(options: RequestRecordMenuOptions): void {
        if (this.active) return;
        this.options = options;
        this.anchor = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        listenSelectRelease();
        const scrim = el("div", "card-actions-scrim card-menu-scrim");
        for (const type of ["click", "contextmenu"]) scrim.addEventListener(type, event => {
            if (this.mode !== "menu" || event.target !== scrim) return;
            event.preventDefault();
            event.stopPropagation();
            this.close();
        });
        this.panel = scrim;
        options.container.appendChild(scrim);
        document.addEventListener("keydown", this.onKey, true);
        document.addEventListener("keyup", this.onRelease, true);
        this.showActions();
    }

    close(): void {
        const options = this.options;
        this.dismiss();
        options?.onClose();
    }

    destroy(): void {
        this.dismiss();
    }

    private showActions(): void {
        const options = this.options;
        const panel = this.panel;
        if (options === undefined || panel === undefined) return;
        this.mode = "menu";
        const buttons: HTMLButtonElement[] = [];
        if (options.cancel !== undefined) {
            buttons.push(popoverRowButton({
                key: "cancel-request",
                title: translate("requests.action.cancel"),
                icon: "xmark.circle",
                destructive: true,
                role: "menuitem",
                rowClass: "card-menu-row",
                labelClass: "card-menu-label",
                iconClass: "card-menu-icon",
                destructiveClass: "card-menu-destructive",
                onSelect: () => this.choose(options.cancel),
            }));
        }
        if (options.remove !== undefined) {
            buttons.push(popoverRowButton({
                key: "remove-request",
                title: translate("requests.row.removeRequest"),
                icon: "trash",
                destructive: true,
                role: "menuitem",
                rowClass: "card-menu-row",
                labelClass: "card-menu-label",
                iconClass: "card-menu-icon",
                destructiveClass: "card-menu-destructive",
                onSelect: () => this.showConfirmation(),
            }));
        }
        if (buttons.length === 0) { this.close(); return; }
        this.items = buttons.map(element => ({ key: element.getAttribute("data-focus") ?? "", element }));
        const menu = el("div", "action-popover card-menu");
        menu.setAttribute("role", "menu");
        menu.setAttribute("aria-label", options.title);
        const list = el("div", "action-popover-list");
        list.append(...buttons);
        menu.append(list);
        panel.className = "card-actions-scrim card-menu-scrim";
        panel.replaceChildren(menu);
        if (this.anchor !== undefined && this.anchor.isConnected) this.anchor.classList.add(MENU_OPEN_CLASS);
        placePopover(menu, this.anchor, list, buttons.length);
        buttons[0]?.focus({ preventScroll: true });
    }

    /** Apple requestRemoveConfirmation: system alert naming the title, destructive Remove and Keep as cancel. */
    private showConfirmation(): void {
        const options = this.options;
        const panel = this.panel;
        if (options === undefined || panel === undefined) return;
        this.mode = "alert";
        this.anchor?.classList.remove(MENU_OPEN_CLASS);
        const remove = actionButton("confirm-remove", translate("requests.remove.confirm"), () => this.choose(options.remove));
        const keep = actionButton("keep-request", translate("requests.remove.keep"), () => this.close());
        const nodes = centredDialog({
            style: "alert",
            id: "request-record-remove",
            title: translate("requests.remove.title"),
            message: translate("requests.remove.body", { title: options.title }),
            buttons: [remove.element, keep.element],
            destructive: remove.element,
            behind: [],
        });
        this.items = [remove, keep];
        panel.className = "card-actions-scrim card-alert-scrim";
        panel.replaceChildren(...nodes);
        keep.element.focus({ preventScroll: true });
    }

    private choose(action: (() => void) | undefined): void {
        this.dismiss();
        action?.();
    }

    private dismiss(): void {
        // Select may still be down; the rest of that press must not reach the card underneath.
        if (this.panel !== undefined) swallowSelect();
        this.anchor?.classList.remove(MENU_OPEN_CLASS);
        this.anchor = undefined;
        this.panel?.remove();
        this.panel = undefined;
        this.items = [];
        this.options = undefined;
        document.removeEventListener("keydown", this.onKey, true);
        document.removeEventListener("keyup", this.onRelease, true);
    }
}
