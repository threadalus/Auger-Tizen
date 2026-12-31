import { mountAppDialog, type AppDialog } from "./appDialog.ts";
import { button, el } from "./screen.ts";
import { onCatalogLoaded, translate } from "../i18n/translate.ts";

export function mountExitDialog(root: HTMLElement, exit: () => void, closed: () => void): AppDialog {
    const status = el("p", "skyline-confirm-message signin-error");
    status.setAttribute("role", "alert");
    const yes = button("exit", "Exit", () => {
        try {
            exit();
            dialog.destroy();
        } catch {
            status.textContent = "Could not exit Auger.";
        }
    });
    const no = button("cancel-exit", translate("common.cancel"), () => dialog.dismiss());
    // A cold launch can open this before the shown language's file lands: the label is rewritten on the same button, so focus and a held press stay.
    const stopCatalog = onCatalogLoaded(() => { no.element.textContent = translate("common.cancel"); });
    const dialog = mountAppDialog(root, {
        id: "exit",
        title: "Exit Auger?",
        text: [status],
        buttons: [yes, no],
        focus: no,
        onBack: () => dialog.dismiss(),
        onClosed: () => { stopCatalog(); closed(); },
    });
    return dialog;
}
