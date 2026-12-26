import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import type { PlaybackView } from "./controller.ts";
import { skipToEndIcon } from "./playerIcons.ts";
import { playingView } from "./playingView.ts";
import { type SkipActivity, SkipPrompt } from "./skipPrompt.ts";

export interface SkipPill {
    readonly button: HTMLButtonElement;
    readonly caption: HTMLElement;
    /** Drawn and enabled: the only state in which the pill may take focus or a press. */
    readonly usable: boolean;
    /** Back takes these down before it does anything else. */
    readonly transient: boolean;
    /** What the pill would do now, for a held Select. */
    readonly offer: string;
    draw(view: PlaybackView, canSeek: boolean, scrubbing: boolean): void;
    style(controlsHidden: boolean, menuOpen: boolean): void;
    /** Select or Back took the pill: an intro or its undo is decided for good. */
    decide(): void;
    /** Up Next covers it at once. */
    cover(): void;
    destroy(): void;
}

/**
 * Apple's pills: Skip Intro and Watch Intro, over an "Intro skipped" caption, each on `IntroSkipPrompt`'s five-second timer,
 * and Skip Recap or Skip Credits for the whole marker window (`segmentSkipLayer`).
 */
export function mountSkipPill(clock: Clock, render: () => void, taken: (kind: "segment" | "credits", target: number) => void): SkipPill {
    const skip = el("button", "player-button player-skip");
    skip.type = "button";
    skip.tabIndex = -1;
    skip.hidden = true;
    skip.setAttribute("data-focus", "skip");
    const skipTrack = el("span", "player-skip-track");
    const skipFill = el("span", "player-skip-fill");
    skipTrack.append(skipFill);
    const skipGlyph = el("span", "player-skip-glyph");
    skipGlyph.innerHTML = skipToEndIcon();
    const skipLabel = el("span", "player-skip-label");
    const skipCaption = el("span", "player-skip-caption");
    skipCaption.hidden = true;
    skipCaption.setAttribute("aria-hidden", "true");
    skip.append(skipTrack, skipGlyph, skipLabel);
    skip.addEventListener("click", () => {
        if (skipKind === undefined || skipTarget === undefined) return;
        const target = skipTarget;
        const kind = skipKind;
        decide();
        taken(kind === "credits" ? "credits" : "segment", target);
    });
    /** Which skip pill is up, and the source second its action seeks to. */
    let skipKind: "intro" | "recap" | "credits" | "undo" | undefined;
    let skipTarget: number | undefined;
    /** Select, Back, or Up Next take the pill down without waiting for its 200 ms fade (TVPlayerControls.swift:407). */
    let skipInstantHide = false;
    /** Segment offer (`recap`/`credits`) already accepted via Select while its marker awaits the seek. */
    let decidedSegmentOffer: string | undefined;
    let drawnFill = -1;
    const skipPrompt = new SkipPrompt(clock, render);

    const restartFill = (elapsedMs: number): void => {
        skipFill.style.animation = "none";
        void skipFill.offsetWidth;
        skipFill.style.animation = "";
        skipFill.style.animationDelay = `-${elapsedMs}ms`;
    };

    /** Drawn and enabled: the only state in which the pill may take focus or a press. */
    const usable = (): boolean => !skip.hidden && !skip.disabled;

    const draw = (view: PlaybackView, canSeek: boolean, scrubbing: boolean): void => {
        if (!canSeek) {
            skipPrompt.reset();
            skipKind = undefined;
            skipTarget = undefined;
            decidedSegmentOffer = undefined;
            skipInstantHide = false;
            skip.classList.remove("player-skip-instant");
            skip.hidden = true;
            skip.disabled = true;
            skipCaption.hidden = true;
            drawnFill = -1;
            return;
        }
        const live = playingView(view);
        const marker = live?.skipMarker;
        const undoSeconds = live?.undoSkipSeconds;
        if (live !== undefined) {
            const activity: SkipActivity = live.phase === "paused" ? "paused" : live.buffering ? "stalled" : "playing";
            const content = `${live.title}|${live.seasonNumber ?? ""}|${live.episodeNumber ?? ""}`;
            // The undo is anchored to the skip it undoes, not to the playhead, which has left the intro.
            if (undoSeconds !== undefined) skipPrompt.update(`${content}|undo|${undoSeconds}`, activity, "undo");
            else skipPrompt.update(marker?.kind === "intro" ? `${content}|${marker.startSeconds}` : undefined, activity);
        } else if (view.phase === "loading" && view.nextPart !== true) {
            // A reconnect, restore, re-anchoring seek or replan of the same content: the controller still holds an undo offer
            // across it, so decisions stand (keys carry the content, so a different title never collides) and the timer stalls.
            skipPrompt.stall();
        } else {
            skipPrompt.reset();
        }
        skipKind = undefined;
        skipTarget = undefined;
        if (undoSeconds !== undefined && skipPrompt.kind === "undo") {
            skipKind = "undo";
            skipTarget = undoSeconds;
        } else if (marker?.kind === "recap" || marker?.kind === "credits") {
            skipKind = marker.kind;
            skipTarget = marker.endSeconds;
        } else if (marker?.kind === "intro" && skipPrompt.kind === "skip") {
            skipKind = "intro";
            skipTarget = marker.endSeconds;
        }
        // Drawn over the panel and a scrub, as Apple draws it. Only a timeline scrub takes it out of the focus graph
        // (`.disabled(isTimelineScrubbing)`), so a drifting D-pad cannot land on it and cancel the scrub.
        const currentOffer = skipKind === undefined ? undefined : `${skipKind}:${skipTarget}`;
        if (skipKind !== undefined && currentOffer !== decidedSegmentOffer) {
            skipInstantHide = false;
            decidedSegmentOffer = undefined;
            // Clear the instant-hide class before unhiding and forcing layout in restartFill so the next pill fades in.
            skip.classList.remove("player-skip-instant");
        } else if (skipKind === undefined) {
            decidedSegmentOffer = undefined;
            skip.classList.toggle("player-skip-instant", skipInstantHide);
        }
        skip.hidden = skipKind === undefined;
        skip.disabled = scrubbing;
        skipCaption.hidden = skipKind !== "undo";
        if (skipKind === undefined) {
            // Hidden pills lose their CSS animation; a later showing must restart it from where the timer stands.
            drawnFill = -1;
            return;
        }
        const label = skipKind === "undo" ? translate("introSkip.pill.undo") : skipKind === "intro" ? translate("introSkip.pill.skip") : skipKind === "recap" ? translate("marker.skipRecap") : translate("marker.skipCredits");
        skipLabel.textContent = label;
        if (skipKind === "undo") skipCaption.textContent = translate("introSkip.pill.undoCaption");
        skip.setAttribute("aria-label", skipKind === "undo" ? translate("player.introSkip.undoAccessibility") : label);
        skipGlyph.hidden = skipKind === "intro" || skipKind === "undo";
        skipTrack.hidden = skipKind === "recap" || skipKind === "credits";
        if (skipKind === "intro" || skipKind === "undo") {
            const fill = skipPrompt.fill;
            if (fill.revision !== drawnFill) {
                // Restart the fill from where the timer stands; the fill and the timer share this one state.
                drawnFill = fill.revision;
                restartFill(fill.elapsedMs);
            }
            skipFill.style.animationPlayState = fill.running ? "running" : "paused";
        }
    };

    const decide = (): void => {
        skipInstantHide = true;
        if (skipKind === "recap" || skipKind === "credits") decidedSegmentOffer = `${skipKind}:${skipTarget}`;
        if (skipKind === "intro" || skipKind === "undo") skipPrompt.resolve();
    };

    return {
        button: skip,
        caption: skipCaption,
        get usable() { return usable(); },
        get transient() { return skipKind === "intro" || skipKind === "undo"; },
        get offer() { return `${skipKind}|${skipTarget}`; },
        draw,
        style(controlsHidden, menuOpen) {
            skip.className = ["player-button", "player-skip", skipKind === "recap" || skipKind === "credits" ? "player-skip-segment" : "player-skip-intro", controlsHidden ? "player-skip-lit" : "", menuOpen ? "player-skip-hud" : "", skip.hidden && skipInstantHide ? "player-skip-instant" : ""].filter(Boolean).join(" ");
        },
        decide,
        cover() {
            skipInstantHide = true;
            skip.classList.add("player-skip-instant");
            skip.hidden = true;
        },
        destroy: () => skipPrompt.reset(),
    };
}
