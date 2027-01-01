import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import type { PlayerControls } from "./controller.ts";
import { returnName } from "./episodeRow.ts";
import { clockText } from "./playerText.ts";
import type { PlayingView } from "./playingView.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import { transportButton } from "./transportRow.ts";

const backIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M8 4 3 9l5 5M3 9h11a6 6 0 0 1 6 6v4"/></svg>';

// TVPlayerControls.swift:436-456. A skip takes the corner first. The offer still expires behind it.
export function mountPlayerReturns(section: HTMLElement, pause: HTMLButtonElement, controls: PlayerControls, clock: Clock, live: () => PlayingView | undefined, redraw: () => void) {
    const title = transportButton("return-title", () => {
        const back = live()?.returnTitle;
        if (back) controls.playNext(back);
    }, true);
    title.hidden = true;
    pause.after(title);
    const fill = el("span", "player-skip-fill");
    let started = 0;
    let point: number | undefined;
    let cancel: (() => void) | undefined;
    const time = transportButton("return-time", () => {
        if (point === undefined || time.hidden) return;
        const target = point;
        clear();
        controls.seekToSeconds(target);
        redraw();
    }, true);
    time.hidden = true;
    section.append(time);

    function clear(): void {
        cancel?.();
        cancel = undefined;
        point = undefined;
        time.hidden = true;
    }

    return {
        time, clear,
        get offered() { return time.hidden ? undefined : point; },
        jump(seconds: number): void {
            const from = live()?.positionSeconds;
            // PlayerViewModel.swift:1372-1415. The threshold is strict, in either direction.
            if (from !== undefined && Math.abs(from - seconds) > 30) {
                clear();
                point = from;
                started = clock.now();
                cancel = clock.schedule(() => {
                    clear();
                    redraw();
                }, 6000);
            }
            controls.seekToSeconds(seconds);
        },
        draw(view: PlayingView | undefined, covered: boolean, hidden: boolean): void {
            const back = view?.returnTitle;
            if (view && back) labelWithSymbol(title, backIcon, translate("player.returnToTitle", { title: returnName(back, view) }));
            if (!back && document.activeElement === title) pause.focus();
            title.hidden = !back;
            if (point !== undefined && !covered) {
                labelWithSymbol(time, backIcon, translate("player.returnTo", { time: clockText(point) }));
                // TVPlayerChrome.swift:220-245. Resume the fill at the same deadline after a higher priority pill.
                if (time.hidden || !time.contains(fill)) {
                    fill.style.animationDelay = `-${clock.now() - started}ms`;
                    time.prepend(fill);
                }
            }
            time.hidden = covered || point === undefined;
            time.classList.toggle("return-lit", hidden);
        },
    };
}
