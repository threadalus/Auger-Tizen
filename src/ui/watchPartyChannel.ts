import { translate } from "../i18n/translate.ts";
import { samePlaybackContext } from "../player/watchPartySync.ts";
import { FocusHost } from "./browseFocus.ts";
import { actionButton } from "./browseViews.ts";
import { centredDialog } from "./confirmationDialog.ts";
import { el } from "./screen.ts";
import { swallowSelect } from "./selectRelease.ts";
import type { WatchPartyHub } from "./watchPartyHub.ts";

/** WatchPartyDeparturePrompt and AppRouter.leavePartyAndPlay. Keep the Guide, search or Settings in place under the alert. */
export function askToPlayChannel(container: HTMLElement, host: FocusHost, party: WatchPartyHub, play: () => void, closed: () => void): () => void {
    const room = party.state.room!;
    const playback = party.playbackContext();
    const previous = document.activeElement;
    const overlay = el("div", "browse details-alert-dim");
    const modal = new FocusHost(overlay);
    const dismiss = (): void => {
        if (!overlay.parentNode) return;
        swallowSelect();
        unsubscribe();
        modal.destroy();
        overlay.remove();
        container.inert = false;
        host.listen();
        if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
        closed();
    };
    const cancel = actionButton("cancel-channel", translate("common.cancel"), dismiss);
    const confirm = actionButton("leave-and-play", translate("watchParty.soloGuard.confirm"), () => {
        if (!overlay.isConnected) return;
        dismiss();
        const current = party.state.room;
        if (current?.roomId !== room.roomId || current.selectionRevision !== room.selectionRevision) return;
        party.leave();
        play();
    });
    const message = () => translate(party.state.room?.selfRole === "host" ? "watchParty.leave.hostBody" : "watchParty.soloGuard.guestBody");
    const content = centredDialog({
        style: "alert", id: "leave-for-channel", title: translate("watchParty.soloGuard.title"), message: message(),
        buttons: [confirm.element, cancel.element], destructive: confirm.element, behind: [],
    });
    const unsubscribe = party.subscribe(state => {
        if (state.room?.roomId !== room.roomId || !samePlaybackContext(state.playbackContext, playback)) dismiss();
        else overlay.querySelector(".signin-alert-text")!.textContent = message();
    });
    // Back in the Guide is handled in capture, so the alert must sit outside its key handler.
    host.stop();
    container.inert = true;
    container.after(overlay);
    modal.listen();
    modal.show({
        name: "live:leave-party", content, zones: [{ id: "departure", layout: "column", items: [confirm, cancel] }],
        focus: { zone: "departure", key: cancel.key }, back: dismiss,
    });
    return dismiss;
}
