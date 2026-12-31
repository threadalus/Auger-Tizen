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
    const text = el("p", "skyline-confirm-message", `Auger ${options.version} is ready to install. You have ${options.current}.`);
    text.setAttribute("role", "status");
    const fill = el("div", "update-progress-fill");
    const bar = el("div", "update-progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Download");
    bar.append(fill);
    const show = (share: number): void => {
        fill.style.transform = `scaleX(${share})`;
        bar.setAttribute("aria-valuenow", String(Math.floor(share * 100)));
        const doing = `${share < 1 ? "Downloading" : "Installing"} Auger ${options.version}…`;
        // A screen reader says every write, even of the same words.
        if (text.textContent !== doing) text.textContent = doing;
    };
    const stopped = (title: string, message: string, onDone: () => void): void => {
        bar.remove();
        dialog.setTitle(title);
        text.textContent = message;
        only(translate("common.done"), onDone);
    };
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
            dialog.setTitle("Updating Auger");
            text.after(bar);
            show(0);
            only(translate("common.cancel"), () => dialog.dismiss());
            const result = await options.install(show, controller.signal);
            if (!open) return;
            if (result === "ready") { options.restart(); return; }
            if (result === "failed") {
                stopped("Couldn’t Update Auger", "You’ll be offered the update again the next time you open Auger.", () => dialog.dismiss());
                return;
            }
        }
        const opened = await options.openStore();
        if (!open) return;
        if (opened) { dialog.dismiss(); return; }
        stopped("Couldn’t Open TV-Store", "Update Auger the same way you installed it, such as with Apps2Samsung on your phone or computer.", () => { options.declined(); dialog.dismiss(); });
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
