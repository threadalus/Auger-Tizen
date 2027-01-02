import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import type { PlaybackView } from "./controller.ts";
import { playingView } from "./playingView.ts";
import { type SkipActivity, SkipPrompt } from "./skipPrompt.ts";

export type SkipKindTaken = "intro" | "undo" | "recap" | "credits";
export type SkipSegment = "intro" | "recap" | "credits";

export interface SkipPill {
    readonly button: HTMLButtonElement;
    readonly caption: HTMLElement;
    /** Drawn and enabled: the only state in which the pill may take focus or a press. */
    readonly usable: boolean;
    /** Back takes a timed pill down before doing anything else; untimed pills do not claim Back. */
    readonly transient: boolean;
    /** The active timed segment (ignoring menu visibility, matching TVPlayerControls.timedSkipPill), or undefined when none or untimed. */
    readonly timedSegment: SkipSegment | undefined;
    /** What the pill would do now, for a held Select. */
    readonly offer: string;
    draw(view: PlaybackView, canSeek: boolean, scrubbing: boolean, menuOpen: boolean, controlsVisible: boolean, upNextOpen: boolean): void;
    style(controlsHidden: boolean): void;
    /** Back took a timed pill down. False when no timed pill was active. */
    dismiss(): boolean;
    /** Up Next covers it at once. */
    cover(): void;
    destroy(): void;
}

/**
 * Apple's unified skip pill (`TVIntroSkipPill` + three `IntroSkipPrompt` instances): Skip Intro / Watch Intro,
 * Skip Recap, and Skip Credits, prioritized Intro > Recap > Credits on a ten-second timer with untimed return
 * while controls are open.
 */
export function mountSkipPill(clock: Clock, render: () => void, taken: (kind: SkipKindTaken, target: number) => void): SkipPill {
    const skip = el("button", "player-button player-skip player-skip-intro");
    skip.type = "button";
    skip.tabIndex = -1;
    skip.hidden = true;
    skip.setAttribute("data-focus", "skip");
    const skipTrack = el("span", "player-skip-track");
    const skipFill = el("span", "player-skip-fill");
    skipTrack.append(skipFill);
    const skipLabel = el("span", "player-skip-label");
    const skipCaption = el("span", "player-skip-caption");
    skipCaption.hidden = true;
    skipCaption.setAttribute("aria-hidden", "true");
    skip.append(skipTrack, skipLabel);
    skip.addEventListener("click", () => {
        if (skipKind === undefined || skipTarget === undefined || activePrompt === undefined) return;
        const target = skipTarget;
        const kind = skipKind;
        skipInstantHide = true;
        activePrompt.resolve();
        taken(kind, target);
    });
    /** Which skip pill is up, its prompt owner, and the source second its action seeks to. */
    let skipKind: SkipKindTaken | undefined;
    let skipTarget: number | undefined;
    let activePrompt: SkipPrompt | undefined;
    /** Select, Back, or Up Next take the pill down without waiting for its 200 ms fade (TVPlayerControls.swift:407). */
    let skipInstantHide = false;
    let drawnFill = "";
    const introPrompt = new SkipPrompt(clock, render);
    const recapPrompt = new SkipPrompt(clock, render);
    const creditsPrompt = new SkipPrompt(clock, render);

    const resetAll = (): void => {
        introPrompt.reset();
        recapPrompt.reset();
        creditsPrompt.reset();
    };

    const restartFill = (elapsedMs: number): void => {
        skipFill.style.animation = "none";
        void skipFill.offsetWidth;
        skipFill.style.animation = "";
        skipFill.style.animationDelay = `-${elapsedMs}ms`;
    };

    /** Drawn and enabled: the only state in which the pill may take focus or a press. */
    const usable = (): boolean => !skip.hidden && !skip.disabled;

    const draw = (view: PlaybackView, canSeek: boolean, scrubbing: boolean, menuOpen: boolean, controlsVisible: boolean, upNextOpen: boolean): void => {
        if (!canSeek) {
            resetAll();
            activePrompt = undefined;
            skipKind = undefined;
            skipTarget = undefined;
            skipInstantHide = false;
            skip.classList.remove("player-skip-instant");
            skip.hidden = true;
            skip.disabled = true;
            skipCaption.hidden = true;
            drawnFill = "";
            return;
        }
        const live = playingView(view);
        const markers = live === undefined ? [] : live.skipMarkers ?? (live.skipMarker !== undefined ? [live.skipMarker] : []);
        const introMarker = markers.find(marker => marker.kind === "intro");
        const recapMarker = markers.find(marker => marker.kind === "recap");
        const creditsMarker = markers.find(marker => marker.kind === "credits");
        const undoSeconds = live?.undoSkipSeconds;
        if (live !== undefined) {
            const activity: SkipActivity = live.phase === "paused" ? "paused" : live.buffering ? "stalled" : "playing";
            const content = `${live.title}|${live.seasonNumber ?? ""}|${live.episodeNumber ?? ""}`;
            const introActivity: SkipActivity = upNextOpen ? "paused" : activity;
            // The undo is anchored to the skip it undoes, not to the playhead, which has left the intro.
            if (undoSeconds !== undefined) introPrompt.update(`${content}|undo|${undoSeconds}`, introActivity, "undo", controlsVisible);
            else introPrompt.update(introMarker !== undefined ? `${content}|intro|${introMarker.startSeconds}` : undefined, introActivity, "skip", controlsVisible);
            // PlayerViewModel.swift:10491-10545: lower-priority pills see `.paused` while held behind Intro/Recap or Up Next.
            recapPrompt.update(
                recapMarker !== undefined ? `${content}|recap|${recapMarker.startSeconds}` : undefined,
                introPrompt.visible || upNextOpen ? "paused" : activity,
                "skip",
                controlsVisible,
            );
            creditsPrompt.update(
                creditsMarker !== undefined ? `${content}|credits|${creditsMarker.startSeconds}` : undefined,
                introPrompt.visible || recapPrompt.visible || upNextOpen ? "paused" : activity,
                "skip",
                controlsVisible,
            );
        } else if (view.phase === "loading" && view.nextPart !== true) {
            // A reconnect, restore, re-anchoring seek or replan of the same content: decisions stand and running timers stall.
            introPrompt.stall();
            recapPrompt.stall();
            creditsPrompt.stall();
        } else {
            resetAll();
        }
        activePrompt = undefined;
        skipKind = undefined;
        skipTarget = undefined;
        if (introPrompt.visible) {
            if (undoSeconds !== undefined && introPrompt.kind === "undo") {
                activePrompt = introPrompt;
                skipKind = "undo";
                skipTarget = undoSeconds;
            } else if (introMarker !== undefined && introPrompt.kind === "skip") {
                activePrompt = introPrompt;
                skipKind = "intro";
                skipTarget = introMarker.endSeconds;
            }
        } else if (recapPrompt.visible && recapMarker !== undefined) {
            activePrompt = recapPrompt;
            skipKind = "recap";
            skipTarget = recapMarker.endSeconds;
        } else if (creditsPrompt.visible && creditsMarker !== undefined) {
            activePrompt = creditsPrompt;
            skipKind = "credits";
            skipTarget = creditsMarker.endSeconds;
        }
        // TVPlayerControls omits the skip layer under the HUD. The offer's timer still runs.
        if (skipKind !== undefined) {
            skipInstantHide = false;
            // Clear the instant-hide class before unhiding and forcing layout in restartFill so the next pill fades in.
            skip.classList.remove("player-skip-instant");
        } else {
            skip.classList.toggle("player-skip-instant", skipInstantHide);
        }
        skip.hidden = menuOpen || upNextOpen || skipKind === undefined;
        skip.disabled = menuOpen || upNextOpen || scrubbing;
        skipCaption.hidden = menuOpen || upNextOpen || skipKind !== "undo";
        if (menuOpen || upNextOpen || skipKind === undefined || activePrompt === undefined) {
            // Hidden pills lose their CSS animation; a later showing must restart it from where the timer stands.
            drawnFill = "";
            return;
        }
        const label = skipKind === "undo" ? translate("introSkip.pill.undo") : skipKind === "intro" ? translate("introSkip.pill.skip") : skipKind === "recap" ? translate("marker.skipRecap") : translate("marker.skipCredits");
        skipLabel.textContent = label;
        if (skipKind === "undo") skipCaption.textContent = translate("introSkip.pill.undoCaption");
        skip.setAttribute("aria-label", skipKind === "undo" ? translate("player.introSkip.undoAccessibility") : label);
        const timed = activePrompt.timed;
        skipTrack.hidden = !timed;
        if (timed) {
            const fill = activePrompt.fill;
            const fillKey = `${skipKind}:${fill.revision}`;
            if (fillKey !== drawnFill) {
                // Restart the fill from where the timer stands; the fill and the timer share this one state.
                drawnFill = fillKey;
                restartFill(fill.elapsedMs);
            }
            skipFill.style.animationPlayState = fill.running ? "running" : "paused";
        } else {
            drawnFill = "";
        }
    };

    const dismiss = (): boolean => {
        if (activePrompt === undefined || !activePrompt.dismiss()) return false;
        skipInstantHide = true;
        return true;
    };

    return {
        button: skip,
        caption: skipCaption,
        get usable() { return usable(); },
        get transient() { return activePrompt?.timed === true; },
        get timedSegment() {
            if (activePrompt?.timed !== true || skipKind === undefined) return undefined;
            return skipKind === "undo" ? "intro" : skipKind;
        },
        get offer() { return `${skipKind}|${skipTarget}|${activePrompt?.timed === true ? "t" : "u"}`; },
        draw,
        style(controlsHidden) {
            skip.className = ["player-button", "player-skip", "player-skip-intro", controlsHidden ? "player-skip-lit" : "", skip.hidden && skipInstantHide ? "player-skip-instant" : ""].filter(Boolean).join(" ");
        },
        dismiss,
        cover() {
            skipInstantHide = true;
            skip.classList.add("player-skip-instant");
            skip.hidden = true;
        },
        destroy: resetAll,
    };
}
