import type { UpdateResult } from "../appUpdate.ts";
import { mountAppDialog, type AppDialog } from "./appDialog.ts";
import { button, el } from "./screen.ts";
import { translate } from "../i18n/translate.ts";

export interface UpdateDialogOptions {
    readonly version: string;
    readonly current: string;
    /** Saves the update on the TV. Missing on TVs that can only update by package. */
    readonly install?: (progress: (share: number) => void, signal: AbortSignal) => Promise<UpdateResult>;
    /** Starts Auger again, on the saved update. */
    readonly restart: () => void;
    /** Opens TV-Store; false when it is missing or refuses. */
    readonly openStore: () => Promise<boolean>;
    readonly declined: () => void;
    readonly closed: () => void;
}

export function mountUpdateDialog(root: HTMLElement, options: UpdateDialogOptions): AppDialog {
    const text = el("p", "signin-text", `Auger ${options.version} is available. You have ${options.current}.`);
    text.setAttribute("role", "status");
    const controller = new AbortController();
    let updating = false;
    let open = true;
    /** Not Now, until Update is pressed: from there closing no longer turns the version down. */
    let leave = (): void => { options.declined(); dialog.dismiss(); };
    const only = (label: string, onPress: () => void): void => {
        later.element.textContent = label;
        leave = onPress;
        later.element.focus();
        update.element.remove();
    };
    const run = async (): Promise<void> => {
        if (options.install !== undefined) {
            text.textContent = `Downloading Auger ${options.version}…`;
            only(translate("common.cancel"), () => dialog.dismiss());
            const result = await options.install((share) => {
                // In tens, because a screen reader says every change.
                text.textContent = share < 1 ? `Downloading Auger ${options.version}… ${Math.floor(share * 10) * 10}%` : `Installing Auger ${options.version}…`;
            }, controller.signal);
            if (!open) return;
            if (result === "ready") { options.restart(); return; }
            if (result === "failed") {
                text.textContent = "Auger couldn’t install the update. It will offer it again the next time you open Auger.";
                only(translate("common.done"), () => dialog.dismiss());
                return;
            }
        }
        const opened = await options.openStore();
        if (!open) return;
        if (opened) { dialog.dismiss(); return; }
        text.textContent = "Auger couldn’t open TV-Store. Update Auger the same way you installed it, such as with Apps2Samsung on your phone or computer.";
        only(translate("common.done"), () => { options.declined(); dialog.dismiss(); });
    };
    const update = button("update", "Update", () => {
        if (updating) return;
        updating = true;
        void run();
    });
    const later = button("update-later", "Not Now", () => leave());
    const dialog = mountAppDialog(root, {
        id: "update",
        title: "Update Available",
        text: [text],
        buttons: [update, later],
        focus: update,
        onBack: () => leave(),
        onClosed: () => { open = false; controller.abort(); options.closed(); },
    });
    return dialog;
}
