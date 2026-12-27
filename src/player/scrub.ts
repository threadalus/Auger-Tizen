// Moving through the video with the remote: a tap skips, a hold runs, and Select turns the scrubber into a timeline to preview along.
// Nothing seeks until the preview is committed.
import type { Clock } from "../api/clock.ts";
import type { PlayerControls } from "./controller.ts";
import type { mountHoldSeekIndicator } from "./holdSeekIndicator.ts";
import type { PlayingView } from "./playingView.ts";
import type { mountSeekThumbnail } from "./seekThumbnailView.ts";

/** Apple's seekRates ladder. A hold starts at ±1; further taps move one step. */
const SEEK_RATES = [-32, -16, -8, -4, -2, -1, 1, 2, 4, 8, 16, 32] as const;
/** PressCaptureUIView holdThreshold. A shorter press is a tap. */
const HOLD_MS = 300;
/** PlayerViewModel skipDebounceNanos. Rapid taps become one seek. */
const SKIP_DEBOUNCE_MS = 200;
/** PlayerViewModel holdSeekTickNanos, and the tvOS timeline auto-seek tick. */
const AUTO_SEEK_MS = 100;
/** TVPlayerScrubber timelineAutoSeekBaseStep. Each tick moves 2s times the rate. */
const AUTO_SEEK_STEP = 2;
/** PlayerViewModel.startHoldSeekAutoRamp: steps 1 → 2 → 4 → 8 every 1.2 s until manual input. */
const HOLD_SEEK_RAMP_MS = 1200;
const HOLD_SEEK_RAMP_RATES = [2, 4, 8] as const;

export interface ScrubHost {
    readonly controls: PlayerControls;
    readonly clock: Clock;
    readonly thumbnail: ReturnType<typeof mountSeekThumbnail>;
    readonly holdSeekIndicator: ReturnType<typeof mountHoldSeekIndicator>;
    readonly isWatchParty: boolean;
    readonly livePosition?: (() => number) | undefined;
    live(): PlayingView | undefined;
    canSeek(): boolean;
    render(): void;
    /** Shows the controls and starts their hide timer over. */
    reveal(): void;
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
    press(direction: "left" | "right", hiddenOrigin?: boolean): void;
    /** Left or Right came up before its hold began, or while one runs. */
    release(direction: "left" | "right"): void;
    /** Left or Right during a hidden hold changes its speed when it comes up. */
    noteTap(direction: "left" | "right"): void;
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
    let pendingTap: "left" | "right" | undefined;
    let cancelDebounce: (() => void) | undefined;
    let cancelHold: (() => void) | undefined;
    let cancelAuto: (() => void) | undefined;
    let cancelHoldRamp: (() => void) | undefined;

    const stopSeekTimers = (): void => {
        cancelDebounce?.();
        cancelDebounce = undefined;
        cancelHold?.();
        cancelHold = undefined;
        cancelAuto?.();
        cancelAuto = undefined;
        cancelHoldRamp?.();
        cancelHoldRamp = undefined;
        pendingTap = undefined;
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
        const duration = live()?.durationSeconds;
        if (host.livePosition) raw = Math.min(raw, host.livePosition());
        if (duration !== undefined && duration > 0) return Math.min(Math.max(0, raw), duration);
        return Math.max(0, raw);
    };

    const scheduleSkipCommit = (): void => {
        cancelDebounce?.();
        cancelDebounce = clock.schedule(() => {
            cancelDebounce = undefined;
            if (timeline || seekPreview === undefined) return;
            const target = seekPreview;
            pendingSkipTarget = target;
            seekPreview = undefined;
            thumbnail.clear();
            controls.seekToSeconds(target);
            render();
        }, SKIP_DEBOUNCE_MS);
    };

    const showThumbnail = (seconds: number): void => {
        thumbnail.show(seconds, live()?.durationSeconds ?? 0);
    };

    const stepSkip = (direction: "backward" | "forward"): void => {
        const view = live();
        if (view === undefined || !canSeek()) return;
        const delta = view.seekIntervals[direction] * (direction === "backward" ? -1 : 1);
        seekPreview = clampSeek((seekPreview ?? pendingSkipTarget ?? view.positionSeconds) + delta);
        reveal();
        host.focusBar();
        showThumbnail(seekPreview);
        scheduleSkipCommit();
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
            const pendingResume = view.resumePending === true && !isWatchParty;
            resumeAfterTimeline = view.phase === "playing" || pendingResume;
            if (pendingResume) {
                const command = view.transportCommandCount ?? 0;
                controls.setPaused(true);
                holdPausedAtCommandCount = command + 1;
            }
            timeline = true;
            timelineMoved = false;
            seekPreview = view.positionSeconds;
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
        const view = live();
        if (view === undefined || !canSeek()) return;
        if (holdSeeking) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        host.concealControls();
        holdSeeking = true;
        timeline = false;
        timelineMoved = false;
        autoRate = forward ? 1 : -1;
        seekPreview = view.positionSeconds;
        cancelAuto?.();
        const tick = (): void => {
            const view = live();
            if (!holdSeeking || autoRate === 0 || view === undefined) return;
            const duration = view.durationSeconds;
            const step = AUTO_SEEK_STEP * autoRate;
            const base = seekPreview ?? view.positionSeconds;
            const cap = duration !== undefined && duration > 0 ? duration : base + Math.abs(step);
            seekPreview = Math.max(0, Math.min(base + step, cap));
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

    const armHold = (direction: "left" | "right", hiddenOrigin = false): void => {
        pendingTap = direction;
        cancelHold?.();
        cancelHold = clock.schedule(() => {
            cancelHold = undefined;
            pendingTap = undefined;
            if (hiddenOrigin) startHoldSeek(direction === "right");
            else startAutoSeek(direction === "left" ? -1 : 1);
        }, HOLD_MS);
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
        press: armHold,
        release(key) {
            if (pendingTap !== key) return;
            cancelHold?.();
            cancelHold = undefined;
            pendingTap = undefined;
            const step = key === "left" ? -1 : 1;
            const direction = key === "left" ? "backward" : "forward";
            if (holdSeeking) adjustHoldSeekRate(step);
            else if (autoRate !== 0) adjustAutoRate(step);
            else if (timeline) stepTimeline(step * (live()?.seekIntervals[direction] ?? 0));
            else stepSkip(direction);
        },
        noteTap(key) { pendingTap = key; },
        dropPress() {
            cancelHold?.();
            cancelHold = undefined;
            pendingTap = undefined;
        },
        skip: stepSkip,
        select,
        commitHold: commitHoldSeek,
        cancelHold: cancelHoldSeek,
    };
}
