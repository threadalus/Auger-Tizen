import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { COPY as BUFFERING_COPY } from "./bufferingQuality.ts";
import type { PlaybackView, PlayerControls } from "./controller.ts";
import { arrowDownCircleIcon, infoCircleIcon, warningTriangleIcon } from "./playerIcons.ts";
import { playingView } from "./playingView.ts";

export interface PlayerAlerts {
    readonly element: HTMLElement;
    /** The buffering pill's buttons on screen: two on the prompt, one on the undo. */
    readonly buttons: readonly HTMLButtonElement[];
    /** Which of them Select acts on while the pill is not focused. */
    target: "primary" | "secondary";
    /** A pill has just appeared and asks for focus. Reading it clears it. */
    takeAppeared(): boolean;
    holdsFocus(): boolean;
    draw(view: PlaybackView): void;
    /** `selectable`: Select acts on the pill though it has no focus, so the button it acts on is drawn lit. */
    style(selectable: boolean): void;
    press(target: "primary" | "secondary"): void;
}

/** Apple's buffering prompt, undo pill and notices: cards stacked at the top-trailing corner. */
export function mountPlayerAlerts(controls: PlayerControls): PlayerAlerts {
    const alerts = el("div", "player-alerts");
    const noticeCard = el("p", "player-alert player-alert-notice");
    noticeCard.setAttribute("role", "status");
    noticeCard.hidden = true;
    const noticeMark = el("span", "player-alert-mark");
    noticeMark.setAttribute("aria-hidden", "true");
    const noticeTitle = el("span", "player-alert-title");
    const noticeDetail = el("span", "player-alert-detail");
    noticeDetail.hidden = true;
    const noticeCopy = el("span", "player-alert-copy");
    noticeCopy.append(noticeTitle, noticeDetail);
    noticeCard.append(noticeMark, noticeCopy);
    const bufferingCard = el("div", "player-alert player-buffering");
    bufferingCard.setAttribute("role", "group");
    bufferingCard.hidden = true;
    const bufferingMark = el("span", "player-alert-mark");
    bufferingMark.setAttribute("aria-hidden", "true");
    const bufferingTitle = el("span", "player-alert-title");
    const bufferingDetail = el("span", "player-alert-detail");
    const bufferingCopy = el("span", "player-alert-copy");
    bufferingCopy.append(bufferingTitle, bufferingDetail);
    const bufferingHead = el("div", "player-alert-head");
    bufferingHead.append(bufferingMark, bufferingCopy);
    const bufferingPrimary = el("button", "player-button player-buffering-action");
    bufferingPrimary.type = "button";
    bufferingPrimary.tabIndex = -1;
    bufferingPrimary.setAttribute("data-focus", "buffering-primary");
    const bufferingKeep = el("button", "player-button player-buffering-action");
    bufferingKeep.type = "button";
    bufferingKeep.tabIndex = -1;
    bufferingKeep.setAttribute("data-focus", "buffering-keep");
    const bufferingActions = el("div", "player-buffering-actions");
    bufferingActions.append(bufferingPrimary, bufferingKeep);
    const bufferingTrack = el("span", "player-buffering-track");
    const bufferingFill = el("span", "player-buffering-fill");
    bufferingTrack.append(bufferingFill);
    bufferingCard.append(bufferingHead, bufferingActions, bufferingTrack);
    alerts.append(noticeCard, bufferingCard);
    bufferingPrimary.addEventListener("click", () => controls.selectBufferingPrimary());
    bufferingKeep.addEventListener("click", () => controls.selectBufferingKeep());
    /** Which prompt button Select acts on while the controls are hidden and the pill is not focused. */
    let bufferingTarget: "primary" | "secondary" = "primary";
    let drawnBufferingRevision = -1;
    /** The pill that last took the buffering slot, so a new one can ask for focus. */
    let drawnBufferingKind: string | undefined;
    let focusPillOnRender = false;
    const buttons = (): HTMLButtonElement[] => [bufferingPrimary, bufferingKeep].filter(button => !bufferingCard.hidden && !button.hidden);

    /** Apple's buffering pill and notices, with the countdown on the controller's own timer. */
    const draw = (view: PlaybackView): void => {
        const live = view.phase === "loading" ? view : playingView(view);
        const pill = live?.bufferingPill;
        const reconnecting = view.phase === "loading" && (view.detail === "reconnecting" || view.detail === "restoring");
        const notice = live?.bufferingNotice;
        const remoteNotice = view.phase === "completion" && view.showConnectionLost ? {
            title: translate("player.notice.connectionLostTitle"),
            message: translate("player.notice.connectionLostBeforeEnd"),
            tone: "warning",
        } : live?.remoteNotice;
        noticeCard.hidden = !reconnecting && remoteNotice === undefined && notice === undefined;
        if (reconnecting) {
            // PlayerViewModel.presentedNotice (silo-apple 3289bedb, PlayerViewModel.swift:513-527): reconnect notice takes precedence over transient notices.
            noticeTitle.textContent = translate("player.notice.reconnectingTitle");
            noticeDetail.textContent = translate("player.notice.reconnectingBody");
            noticeDetail.hidden = false;
            noticeMark.innerHTML = infoCircleIcon();
            noticeMark.className = "player-alert-mark";
        } else if (remoteNotice !== undefined) {
            noticeTitle.textContent = remoteNotice.title;
            noticeDetail.textContent = remoteNotice.message;
            noticeDetail.hidden = remoteNotice.message === "";
            noticeMark.innerHTML = remoteNotice.tone === "warning" ? warningTriangleIcon() : infoCircleIcon();
            noticeMark.className = remoteNotice.tone === "warning" ? "player-alert-mark player-alert-warning" : "player-alert-mark";
        } else if (notice !== undefined) {
            noticeTitle.textContent = notice.text;
            noticeDetail.textContent = "";
            noticeDetail.hidden = true;
            noticeMark.innerHTML = notice.lowered ? arrowDownCircleIcon() : infoCircleIcon();
            noticeMark.className = "player-alert-mark";
        }
        bufferingCard.hidden = pill === undefined;
        if (pill?.kind !== drawnBufferingKind) {
            drawnBufferingKind = pill?.kind;
            // Apple's controls move focus to the pill's first button when a pill appears with the controls shown.
            focusPillOnRender = pill !== undefined;
        }
        if (pill === undefined) {
            drawnBufferingRevision = -1;
            bufferingTarget = "primary";
            return;
        }
        const prompt = pill.kind === "prompt";
        bufferingTitle.textContent = prompt ? BUFFERING_COPY.promptTitle : BUFFERING_COPY.undoCaption;
        bufferingDetail.textContent = prompt ? BUFFERING_COPY.promptDetail : "";
        bufferingDetail.hidden = !prompt;
        bufferingMark.innerHTML = prompt ? warningTriangleIcon() : arrowDownCircleIcon();
        bufferingMark.className = prompt ? "player-alert-mark player-alert-warning" : "player-alert-mark";
        bufferingPrimary.textContent = prompt ? BUFFERING_COPY.lowerAction : BUFFERING_COPY.undoAction;
        bufferingKeep.textContent = BUFFERING_COPY.keepAction;
        bufferingKeep.hidden = !prompt;
        if (!prompt) bufferingTarget = "primary";
        bufferingCard.setAttribute("aria-label", prompt ? BUFFERING_COPY.promptTitle : BUFFERING_COPY.undoCaption);
        if (pill.revision !== drawnBufferingRevision) {
            // Restart the drain from where the timer stands; the countdown and the controller share one state.
            drawnBufferingRevision = pill.revision;
            bufferingFill.style.animation = "none";
            void bufferingFill.offsetWidth;
            bufferingFill.style.animation = "";
            bufferingFill.style.animationDuration = `${pill.totalMs}ms`;
            bufferingFill.style.animationDelay = `-${pill.totalMs - pill.remainingMs}ms`;
        }
        bufferingFill.style.animationPlayState = pill.running ? "running" : "paused";
    };

    return {
        element: alerts,
        get buttons() { return buttons(); },
        get target() { return bufferingTarget; },
        set target(which) { bufferingTarget = which; },
        takeAppeared() {
            const appeared = focusPillOnRender;
            focusPillOnRender = false;
            return appeared;
        },
        holdsFocus: () => document.activeElement === bufferingPrimary || document.activeElement === bufferingKeep,
        draw,
        style(selectable) {
            for (const [which, button] of [["primary", bufferingPrimary], ["secondary", bufferingKeep]] as const) {
                button.className = ["player-button", "player-buffering-action", selectable && bufferingTarget === which ? "player-buffering-lit" : ""].filter(Boolean).join(" ");
            }
        },
        press: which => (which === "secondary" && !bufferingKeep.hidden ? bufferingKeep : bufferingPrimary).click(),
    };
}
