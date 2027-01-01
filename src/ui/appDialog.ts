// A two-button dialog over the whole app, on the card confirmationDialog.ts draws. It holds the remote until it closes; the screen underneath keeps its place.

import { digitKey, remoteKey } from "./keys.ts";
import { listenSelectRelease, releasedSelect, swallowSelect } from "./selectRelease.ts";
import { type Control, el } from "./screen.ts";

export interface AppDialogOptions {
    /** Unique per dialog; labels it. */
    readonly id: string;
    readonly title: string;
    readonly text: readonly HTMLElement[];
    /** Left to right. */
    readonly buttons: readonly [Control, Control];
    readonly focus: Control;
    readonly onBack: () => void;
    readonly onClosed: () => void;
}

export interface AppDialog {
    setTitle(text: string): void;
    destroy(): void;
    /** Closes it and puts focus back where it was. */
    dismiss(): void;
}

export function mountAppDialog(root: HTMLElement, options: AppDialogOptions): AppDialog {
    let previous = document.activeElement;
    const [left, right] = options.buttons;
    const overlay = el("section", "app-exit confirm-dialog-scrim");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", `${options.id}-title`);
    const panel = el("div", "app-exit-panel confirm-dialog");
    const title = el("h1", "skyline-confirm-title", options.title);
    title.id = `${options.id}-title`;
    let destroyed = false;
    const destroy = (): void => {
        if (!destroyed) {
            destroyed = true;
            // Select may still be down; the rest of that press must not reach the screen underneath.
            swallowSelect();
            window.removeEventListener("keydown", onKey, true);
            window.removeEventListener("keyup", onRelease, true);
            document.removeEventListener("focusin", onFocus, true);
            overlay.remove();
            options.onClosed();
        }
    };
    const dismiss = (): void => {
        destroy();
        if (previous instanceof HTMLElement && previous.isConnected) {
            previous.focus();
        }
    };
    let focused = options.focus.element;
    const onFocus = (event: FocusEvent): void => {
        if (event.target instanceof HTMLElement) {
            if (overlay.contains(event.target)) {
                focused = event.target;
            } else {
                previous = event.target;
                focused.focus();
            }
        }
    };
    const onKey = (event: KeyboardEvent): void => {
        const key = remoteKey(event);
        if (key === undefined && digitKey(event) === undefined) {
            return;
        }
        // The dialog is modal; the underlying screen must not also navigate or type on this key.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (key === "back") {
            options.onBack();
        } else if (key === "left" || key === "up") {
            left.element.focus();
        } else if (key === "right" || key === "down") {
            right.element.focus();
        }
        // Enter waits for its release (onRelease).
    };
    const onRelease = (event: KeyboardEvent): void => {
        if (remoteKey(event) !== "enter") {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        // tvOS runs a button when Select is released on it; a press cancelled or made elsewhere runs nothing.
        const pressed = releasedSelect();
        if (pressed !== undefined && pressed === document.activeElement && overlay.contains(pressed)) {
            pressed.click();
        }
    };
    const header = el("div", "skyline-confirm-header");
    header.append(title, ...options.text);
    const row = el("div", "skyline-confirm-actions");
    row.append(left.element, right.element);
    panel.append(header, row);
    overlay.appendChild(panel);
    // Screen owners replace the app root while asynchronous requests settle.
    root.ownerDocument.body.appendChild(overlay);
    listenSelectRelease();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onRelease, true);
    document.addEventListener("focusin", onFocus, true);
    focused.focus();
    return { destroy, dismiss, setTitle: (text) => { title.textContent = text; } };
}
