import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import type { WatchPartySyncStatus } from "../ui/watchPartyPlayback.ts";
import { SPINNER_SHOW_DELAY_MS } from "./loadingSpinner.ts";
import { spinnerIcon } from "./playerIcons.ts";

/** Says that the room is syncing or reconnecting, once that has lasted long enough to notice. `status` makes room below it. */
export function mountWatchPartyCapsule(clock: Clock, status: HTMLElement): { readonly element: HTMLElement; draw(syncStatus: WatchPartySyncStatus | undefined): void } {
    const capsule = el("div", "player-watch-party-capsule");
    capsule.setAttribute("role", "status");
    capsule.setAttribute("data-watch-party-capsule", "true");
    capsule.hidden = true;
    const capsuleSpinner = el("span", "player-watch-party-capsule-spinner");
    capsuleSpinner.setAttribute("aria-hidden", "true");
    capsuleSpinner.innerHTML = spinnerIcon();
    const capsuleText = el("span", "player-watch-party-capsule-label");
    capsule.append(capsuleSpinner, capsuleText);
    let capsuleActive = false;
    let capsuleVisible = false;
    let cancelCapsuleTimer: (() => void) | undefined;
    const draw = (syncStatus: WatchPartySyncStatus | undefined): void => {
        const active = syncStatus !== undefined;
        if (!active) {
            cancelCapsuleTimer?.();
            cancelCapsuleTimer = undefined;
            capsuleActive = false;
            capsuleVisible = false;
            capsule.hidden = true;
            capsuleText.textContent = "";
            status.classList.remove("player-status-shifted");
            return;
        }
        capsuleText.textContent = translate(syncStatus === "reconnecting" ? "watchParty.player.reconnecting" : "watchParty.player.syncing");
        if (!capsuleActive) {
            capsuleActive = true;
            capsuleVisible = false;
            cancelCapsuleTimer?.();
            cancelCapsuleTimer = clock.schedule(() => {
                cancelCapsuleTimer = undefined;
                if (!capsuleActive) return;
                capsuleVisible = true;
                capsule.hidden = false;
                status.classList.add("player-status-shifted");
            }, SPINNER_SHOW_DELAY_MS);
        }
        capsule.hidden = !capsuleVisible;
        status.classList.toggle("player-status-shifted", capsuleVisible);
    };
    return { element: capsule, draw };
}
