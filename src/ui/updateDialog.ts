import { mountAppDialog, type AppDialog } from "./appDialog.ts";
import { button, el } from "./screen.ts";
import { translate } from "../i18n/translate.ts";

export interface UpdateDialogOptions {
    readonly version: string;
    readonly current: string;
    /** Opens TV-Store; false when it is missing or refuses. */
    readonly openStore: () => Promise<boolean>;
    readonly declined: () => void;
    readonly closed: () => void;
}

export function mountUpdateDialog(root: HTMLElement, options: UpdateDialogOptions): AppDialog {
    const text = el("p", "signin-text", `Auger ${options.version} is available. You have ${options.current}.`);
    text.setAttribute("role", "status");
    let opening = false;
    let open = true;
    const decline = (): void => { options.declined(); dialog.dismiss(); };
    const update = button("update", "Update", () => {
        if (opening) return;
        opening = true;
        void options.openStore().then((opened) => {
            if (!open) return;
            if (opened) { dialog.dismiss(); return; }
            text.textContent = "Auger couldn’t open TV-Store. Update Auger the same way you installed it, such as with Apps2Samsung on your phone or computer.";
            later.element.textContent = translate("common.done");
            later.element.focus();
            update.element.remove();
        });
    });
    const later = button("update-later", "Not Now", decline);
    const dialog = mountAppDialog(root, {
        id: "update",
        title: "Update Available",
        text: [text],
        buttons: [update, later],
        focus: update,
        onBack: decline,
        onClosed: () => { open = false; options.closed(); },
    });
    return dialog;
}
