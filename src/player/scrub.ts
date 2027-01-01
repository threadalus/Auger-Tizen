// Moving through the video with the remote: a tap skips, a hold runs, and Select turns the scrubber into a timeline to preview along.
import type { Clock } from "../api/clock.ts";
import { repeatsKey } from "../ui/keys.ts";
import type { PlayerControls } from "./controller.ts";
import type { mountHoldSeekIndicator } from "./holdSeekIndicator.ts";
import type { PlayingView } from "./playingView.ts";
import type { mountSeekThumbnail } from "./seekThumbnailView.ts";

/** Apple's seekRates ladder. A hold starts at ±1; further taps move one step. */
const SEEK_RATES = [-32, -16, -8, -4, -2, -1, 1, 2, 4, 8, 16, 32] as const;
/** PressCaptureUIView holdThreshold. A shorter press is a tap. */
const HOLD_MS = 300;
/** SkipBurst.window and TVPlayerMetrics.skippedTimelineStays (silo-apple 9cf66a72). */
const SKIP_DEBOUNCE_MS = 350;
export const SKIP_TIMELINE_MS = 3000;
/** PlayerViewModel holdSeekTickNanos, and the tvOS timeline auto-seek tick. */
const AUTO_SEEK_MS = 100;
/** TVPlayerScrubber timelineAutoSeekBaseStep. Each tick moves 2s times the rate. */
const AUTO_SEEK_STEP = 2;
/** PlayerViewModel.startHoldSeekAutoRamp: steps 1 → 2 → 4 → 8 every 1.2 s until manual input. */
const HOLD_SEEK_RAMP_MS = 1200;
const HOLD_SEEK_RAMP_RATES = [2, 4, 8] as const;

type Arrow = "left" | "right";

/** A hold owns its arrow until release, including repeats after the hold has fired. */
export function skipPress(clock: Clock) {
    let down: { key: Arrow; at: number; tap?: () => void; cancel: () => void } | undefined;
    function drop(): void {
        down?.cancel();
        down = undefined;
    }
    return {
        press(key: Arrow, event: KeyboardEvent, tap: () => void, hold: () => void) {
            const now = clock.now();
            if (down?.key === key && repeatsKey(event, now, down.at)) {
                down.at = now;
                return;
            }
            drop();
            if (event.repeat) return;
            down = { key, at: now, tap, cancel: clock.schedule(() => {
                if (!down) return;
                delete down.tap;
                hold();
            }, HOLD_MS) };
        },
        release(key: Arrow) {
            if (key !== down?.key) return;
            const tap = down.tap;
            drop();
            tap?.();
        },
        drop,
    };
}

export interface ScrubHost {
    readonly controls: PlayerControls;
    readonly clock: Clock;
    readonly thumbnail: ReturnType<typeof mountSeekThumbnail>;
    readonly holdSeekIndicator: ReturnType<typeof mountHoldSeekIndicator>;
    readonly isWatchParty: boolean;
    readonly livePosition?: (() => number) | undefined;
    live(): PlayingView | undefined;
    skipView(): PlayingView | undefined;
    canSeek(): boolean;
    render(): void;
    /** Shows the controls and starts their hide timer over. */
    reveal(): void;
    showTimeline(hidden: boolean, note?: "tv.player.live" | "tv.player.rewindUnavailable"): void;
    concealControls(): void;
    focusBar(): void;
}

export interface Scrub {
    /** Where the preview stands, in source seconds. */
    readonly preview: number | undefined;
    /** Select turned the scrubber into a timeline. */
    readonly timeline: boolean;
    /** 0 unless a hold is running; else its speed, negative going back. */
    readonly rate: number;
    /** A hold that began with the controls hidden. */
    readonly holding: boolean;
    /** Any of the above. */
    readonly active: boolean;
    /** A seek asked for that the player has not shown yet. */
    pendingTarget: number | undefined;
    cancel(returnHeldResume?: boolean): void;
    /** Left or Right went down. `hiddenOrigin`: with the controls hidden. */
    press(direction: Arrow, event: KeyboardEvent, hiddenOrigin?: boolean): void;
    /** Left or Right came up before its hold began, or while one runs. */
    release(direction: "left" | "right"): void;
    /** Forgets a press whose hold has not begun. */
    dropPress(): void;
    skip(direction: "backward" | "forward"): void;
    select(): void;
    commitHold(): void;
    cancelHold(): void;
}

export function mountScrub(host: ScrubHost): Scrub {
    const { controls, clock, thumbnail, holdSeekIndicator, isWatchParty, live, canSeek, render, reveal } = host;
    let seekPreview: number | undefined;
    let pendingSkipTarget: number | undefined;
    /** Select entered timeline scrub. Left/Right move the preview until Select or Menu. */
    let timeline = false;
    let timelineMoved = false;
    /** Playing when timeline scrub began, so a later Select resumes. */
    let resumeAfterTimeline = false;
    let holdPausedAtCommandCount: number | undefined;
    /** 0 when auto-seek is idle. Otherwise one of SEEK_RATES. */
    let autoRate = 0;
    /** Hidden-controls hold-seek session (HoldSeekIndicator + 2×/4×/8× auto-ramp, PlayerView.swift:208-299). */
    let holdSeeking = false;
    const arrow = skipPress(clock);
    let lastSkipAt: number | undefined;
    let cancelDebounce: (() => void) | undefined;
    let cancelAuto: (() => void) | undefined;
    let cancelHoldRamp: (() => void) | undefined;

    const stopSeekTimers = (): void => {
        cancelDebounce?.();
        cancelDebounce = undefined;
        arrow.drop();
        cancelAuto?.();
        cancelAuto = undefined;
        cancelHoldRamp?.();
        cancelHoldRamp = undefined;
    };

    /** Drop a preview or timeline scrub without seeking. A timeline pause stays paused. */
    const cancelScrub = (returnHeldResume = false): void => {
        const resume = returnHeldResume && holdPausedAtCommandCount !== undefined && live()?.transportCommandCount === holdPausedAtCommandCount;
        holdPausedAtCommandCount = undefined;
        stopSeekTimers();
        seekPreview = undefined;
        timeline = false;
        timelineMoved = false;
        resumeAfterTimeline = false;
        holdSeeking = false;
        autoRate = 0;
        thumbnail.clear();
        holdSeekIndicator.clear();
        if (resume) controls.setPaused(false);
    };

    const clampSeek = (raw: number): number => {
        const duration = host.skipView()?.durationSeconds;
        if (host.livePosition) raw = Math.min(raw, host.livePosition());
        if (duration !== undefined && duration > 0) return Math.min(Math.max(0, raw), duration);
        return Math.max(0, raw);
    };

    const showThumbnail = (seconds: number): void => {
        thumbnail.show(seconds, live()?.durationSeconds ?? 0);
    };

    const commitSkip = (): void => {
        cancelDebounce?.();
        cancelDebounce = undefined;
        const target = seekPreview;
        seekPreview = undefined;
        thumbnail.clear();
        if (target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        render();
    };

    const stepSkip = (direction: "backward" | "forward", hidden = false): void => {
        const view = host.skipView();
        if (view === undefined || !canSeek() || timeline || holdSeeking) return;
        const base = seekPreview ?? pendingSkipTarget ?? view.positionSeconds;
        const forward = direction === "forward";
        // LiveChannelSeek.canSkipForward allows five seconds of natural delay at live.
        const limit = host.livePosition && (forward ? host.livePosition() - base <= 5 : base < 1);
        host.showTimeline(hidden, limit ? forward ? "tv.player.live" : "tv.player.rewindUnavailable" : undefined);
        if (!hidden) host.focusBar();
        if (limit) return render();

        const now = clock.now();
        const solo = !isWatchParty && view.groupId === undefined;
        const immediate = solo && seekPreview === undefined && (lastSkipAt === undefined || now - lastSkipAt >= SKIP_DEBOUNCE_MS);
        lastSkipAt = now;
        seekPreview = clampSeek(base + view.seekIntervals[direction] * (forward ? 1 : -1));
        // Reversing back to the first jump needs no second reload.
        if (solo && !immediate && seekPreview === (pendingSkipTarget ?? view.positionSeconds)) {
            cancelScrub();
            return render();
        }
        if (immediate) return commitSkip();
        if (!hidden) showThumbnail(seekPreview);
        cancelDebounce?.();
        cancelDebounce = clock.schedule(commitSkip, SKIP_DEBOUNCE_MS);
        render();
    };

    const stepTimeline = (delta: number): void => {
        const view = live();
        if (view === undefined) return;
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        const base = seekPreview ?? view.positionSeconds;
        const target = clampSeek(base + delta);
        if (target !== base) timelineMoved = true;
        seekPreview = target;
        showThumbnail(target);
        render();
    };

    const startAutoSeek = (rate: number): void => {
        const view = live();
        if (view === undefined || !canSeek()) return;
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        if (!timeline) {
            const pendingResume = view.resumePending === true && !isWatchParty && view.groupId === undefined;
            resumeAfterTimeline = view.groupId === undefined && (view.phase === "playing" || pendingResume);
            if (pendingResume) {
                const command = view.transportCommandCount ?? 0;
                controls.setPaused(true);
                holdPausedAtCommandCount = command + 1;
            }
            timeline = true;
            timelineMoved = false;
            seekPreview ??= pendingSkipTarget ?? view.positionSeconds;
        }
        autoRate = rate;
        cancelAuto?.();
        const tick = (): void => {
            if (autoRate === 0) return;
            stepTimeline(AUTO_SEEK_STEP * autoRate);
            cancelAuto = clock.schedule(tick, AUTO_SEEK_MS);
        };
        tick();
    };

    const adjustAutoRate = (delta: number): void => {
        const index = SEEK_RATES.indexOf(autoRate as typeof SEEK_RATES[number]);
        if (index < 0) return;
        const next = Math.max(0, Math.min(SEEK_RATES.length - 1, index + delta));
        const rate = SEEK_RATES[next];
        if (rate === undefined) return;
        autoRate = rate;
        render();
    };

    const scheduleHoldRamp = (step: number): void => {
        const magnitude = HOLD_SEEK_RAMP_RATES[step];
        if (magnitude === undefined) return;
        cancelHoldRamp?.();
        cancelHoldRamp = clock.schedule(() => {
            cancelHoldRamp = undefined;
            if (!holdSeeking || autoRate === 0) return;
            autoRate = magnitude * (autoRate > 0 ? 1 : -1);
            render();
            scheduleHoldRamp(step + 1);
        }, HOLD_SEEK_RAMP_MS);
    };

    const startHoldSeek = (forward: boolean): void => {
        const view = host.skipView();
        if (view === undefined || !canSeek()) return;
        if (holdSeeking) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        host.concealControls();
        holdSeeking = true;
        timeline = false;
        timelineMoved = false;
        autoRate = forward ? 1 : -1;
        // A picture hold starts at the playhead, ignoring an unsent tap (PlayerViewModel.swift:9844-9853).
        seekPreview = pendingSkipTarget ?? view.positionSeconds;
        cancelAuto?.();
        const tick = (): void => {
            const view = host.skipView();
            if (!holdSeeking || autoRate === 0 || view === undefined) return;
            seekPreview = clampSeek((seekPreview ?? view.positionSeconds) + AUTO_SEEK_STEP * autoRate);
            render();
            cancelAuto = clock.schedule(tick, AUTO_SEEK_MS);
        };
        tick();
        scheduleHoldRamp(0);
    };

    const adjustHoldSeekRate = (delta: number): void => {
        if (!holdSeeking) return;
        cancelHoldRamp?.();
        cancelHoldRamp = undefined;
        adjustAutoRate(delta);
    };

    const commitHoldSeek = (): void => {
        if (!holdSeeking) return;
        const target = seekPreview;
        cancelScrub();
        if (target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        reveal();
        host.focusBar();
        render();
    };

    const cancelHoldSeek = (): void => {
        if (!holdSeeking) return;
        cancelScrub();
        render();
    };

    const enterTimeline = (): void => {
        const view = live();
        if (view === undefined || !canSeek()) return;
        if (view.joinLiveOnPlay) return controls.setPaused(false);
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        resumeAfterTimeline = view.phase === "playing" || view.resumePending === true;
        if (resumeAfterTimeline) controls.setPaused(true);
        timeline = true;
        timelineMoved = false;
        autoRate = 0;
        seekPreview = view.positionSeconds;
        reveal();
        host.focusBar();
        showThumbnail(seekPreview);
        render();
    };

    const commitTimeline = (): void => {
        const moved = timelineMoved;
        const resume = resumeAfterTimeline;
        const target = seekPreview;
        cancelScrub();
        if (moved && target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        if (resume) controls.setPaused(false);
        host.focusBar();
        render();
    };

    const select = (): void => {
        if (timeline) commitTimeline();
        else if (seekPreview !== undefined) commitSkip();
        else enterTimeline();
    };

    return {
        get preview() { return seekPreview; },
        get timeline() { return timeline; },
        get rate() { return autoRate; },
        get holding() { return holdSeeking; },
        get active() { return timeline || seekPreview !== undefined || autoRate !== 0; },
        get pendingTarget() { return pendingSkipTarget; },
        set pendingTarget(seconds) { pendingSkipTarget = seconds; },
        cancel: cancelScrub,
        press(key, event, hidden = false) {
            if (!host.skipView() || !canSeek()) return;
            const step = key === "left" ? -1 : 1;
            const direction = key === "left" ? "backward" : "forward";
            arrow.press(key, event, () => {
                if (holdSeeking) adjustHoldSeekRate(step);
                else if (autoRate !== 0) adjustAutoRate(step);
                else if (timeline) stepTimeline(step * (live()?.seekIntervals[direction] ?? 0));
                else stepSkip(direction, hidden);
            }, () => {
                if (autoRate !== 0) return;
                if (hidden) startHoldSeek(key === "right");
                else startAutoSeek(step);
            });
        },
        release: arrow.release,
        dropPress: arrow.drop,
        skip: stepSkip,
        select,
        commitHold: commitHoldSeek,
        cancelHold: cancelHoldSeek,
    };
}
