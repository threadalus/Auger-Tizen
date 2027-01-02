// The Skip Intro, Skip Recap, Skip Credits and Watch Intro offers' timer, ported from silo-apple `IntroSkipPrompt` (`.skip` and `.undo`).
// The `always` skip itself belongs to the controller, which owns the seek.

import type { Clock } from "../api/clock.ts";

/** The spec's INTRO_PROMPT_SECONDS. */
export const SKIP_PROMPT_MS = 10000;
/** The spec's PLAYBACK_PAUSE_GRACE_MS: a stall shorter than this is a rebuffer and leaves the timer alone. */
export const SKIP_PAUSE_GRACE_MS = 1500;

/** `skip` is the `ask` offer. `undo` is the Watch Intro offer after an automatic skip. */
export type SkipKind = "skip" | "undo";

/** `playing` runs the timer, `paused` freezes it at once, `stalled` (loading or rebuffering) freezes it after the grace. */
export type SkipActivity = "playing" | "stalled" | "paused";

/** What the pill's fill needs: how far it has crept now, and whether it is moving. */
export interface SkipFill {
    readonly elapsedMs: number;
    readonly running: boolean;
    /** Changes whenever the timer is armed or frozen, so the fill must restart from `elapsedMs`. */
    readonly revision: number;
}

export class SkipPrompt {
    /** Intros decided in this playback. A decided intro is never offered again, even after scrubbing back into it. */
    private readonly resolved = new Set<string>();
    /** The intro whose offer timed out while the playhead is still inside it: returns untimed while controls are up, resets when leaving. */
    private expiredKey: string | undefined;
    private active: string | undefined;
    private activeKind: SkipKind = "skip";
    private activeTimed = true;
    private remainingMs = SKIP_PROMPT_MS;
    /** Clock time the timer runs out; undefined while a pause holds it or the pill is untimed. */
    private deadline: number | undefined;
    private remainingAtStall: number | undefined;
    private activity: SkipActivity = "paused";
    private controlsVisible = false;
    private cancelExpiry: (() => void) | undefined;
    private cancelGrace: (() => void) | undefined;
    private revision = 0;

    private readonly clock: Clock;
    private readonly expired: () => void;

    constructor(clock: Clock, expired: () => void) {
        this.clock = clock;
        this.expired = expired;
    }

    get visible(): boolean {
        return this.active !== undefined;
    }

    get timed(): boolean {
        return this.active !== undefined && this.activeTimed;
    }

    get kind(): SkipKind | undefined {
        return this.active === undefined ? undefined : this.activeKind;
    }

    get fill(): SkipFill {
        if (!this.activeTimed) return { elapsedMs: SKIP_PROMPT_MS, running: false, revision: this.revision };
        // While the timer runs the deadline is the truth: remainingMs is only what the last arm or freeze set.
        const remainingMs = this.deadline === undefined ? this.remainingMs : Math.max(0, this.deadline - this.clock.now());
        return { elapsedMs: SKIP_PROMPT_MS - remainingMs, running: this.deadline !== undefined, revision: this.revision };
    }

    /**
     * `key` identifies the marker the playhead is inside, or is undefined outside one (and in `never` and `always`).
     * For `undo` it identifies the skip just made, which the pill outlives: the playhead has already left the intro.
     * The two kinds use distinct keys.
     */
    update(key: string | undefined, activity: SkipActivity, kind: SkipKind = "skip", controlsVisible = false): void {
        this.activity = activity;
        this.controlsVisible = controlsVisible;
        if (key === undefined) {
            this.expiredKey = undefined;
            this.clear();
            return;
        }
        if (this.active !== undefined && (this.active !== key || this.activeKind !== kind)) {
            this.expiredKey = undefined;
            this.clear();
        }
        if (this.resolved.has(key)) {
            this.clear();
            return;
        }
        // IntroSkipPrompt.swift:215-225: a timed-out `ask` offer returns untimed while controls are up and hides with them.
        if (key === this.expiredKey) {
            if (controlsVisible && kind === "skip") {
                if (this.active === undefined || this.activeTimed) this.showUntimed(key);
            } else {
                this.clear();
            }
            return;
        }
        if (this.active !== undefined) {
            this.follow();
            return;
        }
        // The pill and its fill start together, once playback is actually running.
        if (activity !== "playing") return;
        this.active = key;
        this.activeKind = kind;
        this.activeTimed = true;
        this.arm(SKIP_PROMPT_MS);
    }

    /** Nothing is playing (loading, reconnecting, replanning) but the content is the same: a stall, so the timer freezes after the grace. */
    stall(): void {
        this.activity = "stalled";
        this.controlsVisible = false;
        if (this.active !== undefined) {
            if (!this.activeTimed) this.clear();
            else this.follow();
        }
    }

    /** Back while a timed pill is showing: resolves the range and hides the pill. Untimed pills do not claim Back. */
    dismiss(): boolean {
        if (this.active === undefined || !this.activeTimed) return false;
        this.resolved.add(this.active);
        this.expiredKey = undefined;
        this.clear();
        return true;
    }

    /** Select on either a timed or untimed pill: the range is decided and the pill goes. False when no pill was showing. */
    resolve(): boolean {
        if (this.active === undefined) return false;
        this.resolved.add(this.active);
        this.expiredKey = undefined;
        this.clear();
        return true;
    }

    /** Different content: forget every decision. */
    reset(): void {
        this.resolved.clear();
        this.expiredKey = undefined;
        this.clear();
    }

    private arm(remainingMs: number): void {
        this.cancelTimers();
        this.remainingAtStall = undefined;
        this.remainingMs = Math.max(0, remainingMs);
        this.deadline = this.clock.now() + this.remainingMs;
        this.revision++;
        this.scheduleExpiry(this.remainingMs);
    }

    private freeze(remainingMs: number): void {
        this.cancelTimers();
        this.remainingAtStall = undefined;
        this.remainingMs = remainingMs;
        this.deadline = undefined;
        this.revision++;
    }

    private scheduleExpiry(delayMs: number): void {
        this.cancelExpiry?.();
        this.cancelExpiry = this.clock.schedule(() => this.expire(), Math.max(0, delayMs));
    }

    /** A pause freezes the timer and play continues it. A stall holds the expiry for the grace window, then freezes. */
    private follow(): void {
        if (!this.activeTimed) return;
        const deadline = this.deadline;
        switch (this.activity) {
            case "playing":
                this.cancelGrace?.();
                this.cancelGrace = undefined;
                if (deadline === undefined) {
                    this.arm(this.remainingMs);
                } else if (this.remainingAtStall !== undefined) {
                    this.remainingAtStall = undefined;
                    const left = deadline - this.clock.now();
                    if (left > 0) this.scheduleExpiry(left);
                    else this.expire();
                }
                return;
            case "paused":
                if (deadline === undefined) return;
                this.freeze(this.remainingAtStall ?? Math.max(0, deadline - this.clock.now()));
                return;
            case "stalled":
                if (deadline === undefined || this.remainingAtStall !== undefined) return;
                this.remainingAtStall = Math.max(0, deadline - this.clock.now());
                this.cancelExpiry?.();
                this.cancelExpiry = undefined;
                this.cancelGrace = this.clock.schedule(() => {
                    const left = this.remainingAtStall;
                    if (this.activity === "playing" || left === undefined) return;
                    this.freeze(left);
                    this.expired();
                }, SKIP_PAUSE_GRACE_MS);
        }
    }

    /** The `ask` offer after its timer: no timer, nothing to freeze. */
    private showUntimed(key: string): void {
        this.cancelTimers();
        this.remainingAtStall = undefined;
        this.active = key;
        this.activeKind = "skip";
        this.activeTimed = false;
        this.remainingMs = 0;
        this.deadline = undefined;
        this.revision++;
    }

    /** An `undo` the viewer let run out is decided, as in Apple; a `skip` offer stays untimed while controls are up, else waits for them or for leaving the range. */
    private expire(): void {
        if (this.active === undefined) return;
        if (this.activeKind === "undo") {
            this.resolved.add(this.active);
            this.clear();
        } else {
            const key = this.active;
            this.expiredKey = key;
            if (this.controlsVisible) this.showUntimed(key);
            else this.clear();
        }
        this.expired();
    }

    private cancelTimers(): void {
        this.cancelExpiry?.();
        this.cancelExpiry = undefined;
        this.cancelGrace?.();
        this.cancelGrace = undefined;
    }

    private clear(): void {
        this.cancelTimers();
        this.remainingAtStall = undefined;
        this.active = undefined;
        this.activeTimed = true;
        this.deadline = undefined;
    }
}
