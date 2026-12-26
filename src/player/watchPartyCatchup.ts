// Watch Party catch-up, held-seek, reload-budget, and stall timers ported from silo-apple WatchPartyState.swift
// and WatchPartyPlaybackAdapter.swift. Extracted to keep each sync module focused and small.

import {
    DEADBAND_SECONDS,
    HELD_SEEK_MATCH_SECONDS,
    IN_PLACE_MAX_INTERVAL_MS,
    IN_PLACE_MAX_LEAD_SECONDS,
    IN_PLACE_MIN_INTERVAL_MS,
    IN_PLACE_SEEK_SECONDS,
    RELOAD_LANDING_WINDOW_SECONDS,
    RELOAD_MAX_INTERVAL_MS,
    RELOAD_MAX_LEAD_SECONDS,
    RELOAD_MIN_INTERVAL_MS,
    RELOAD_STALE_AFTER_MS,
    STALL_GRACE_MS,
    STOPPED_SEEK_SECONDS,
} from "./watchPartyTiming.ts";

export class WatchPartyInPlaceCatchup {
    lead = 0;
    intervalMs = IN_PLACE_MIN_INTERVAL_MS;
    landedAtMs: number | undefined;
    measuring = false;
    generation = 0;

    step(drift: number, local: number, nowMs: number): number | undefined {
        if (!Number.isFinite(drift) || !Number.isFinite(local)) return undefined;
        if (this.landedAtMs !== undefined) {
            const since = nowMs - this.landedAtMs;
            if (since < IN_PLACE_MIN_INTERVAL_MS) return undefined;
            if (this.measuring) {
                this.measuring = false;
                this.lead = Math.min(IN_PLACE_MAX_LEAD_SECONDS, Math.max(0, this.lead + drift));
                this.intervalMs = Math.abs(drift) <= IN_PLACE_SEEK_SECONDS
                    ? IN_PLACE_MIN_INTERVAL_MS
                    : Math.min(IN_PLACE_MAX_INTERVAL_MS, this.intervalMs * 2);
            }
            if (since < this.intervalMs) return undefined;
        }
        if (Math.abs(drift) <= IN_PLACE_SEEK_SECONDS) return undefined;
        return Math.max(0, local + drift + this.lead);
    }

    seekFinished(nowMs: number, generation: number): void {
        if (generation !== this.generation) return;
        this.landedAtMs = nowMs;
        this.measuring = true;
    }

    forgetLanding(): void {
        this.measuring = false;
        this.generation += 1;
    }

    reset(): void {
        this.lead = 0;
        this.intervalMs = IN_PLACE_MIN_INTERVAL_MS;
        this.landedAtMs = undefined;
        this.measuring = false;
        this.generation += 1;
    }
}

export class WatchPartyHeldSeek {
    readonly target: number;
    origin: number;
    seekArrived: boolean;

    constructor(target: number, origin: number, seekArrived = false) {
        this.target = target;
        this.origin = origin;
        this.seekArrived = seekArrived;
    }

    isAnswered(commanded: number): boolean {
        return Number.isFinite(this.target) && Number.isFinite(commanded)
            && Math.abs(this.target - commanded) <= HELD_SEEK_MATCH_SECONDS;
    }

    isReleased(position: number | undefined): boolean {
        if (!this.seekArrived) return false;
        if (position === undefined) return true;
        return !this.isAnswered(position);
    }

    static roomSeek(
        commanded: number,
        held: WatchPartyHeldSeek | undefined,
        current: number,
    ): { readonly shown: number; readonly origin: number; readonly nextHeld: WatchPartyHeldSeek | undefined } {
        if (held === undefined) return { shown: commanded, origin: current, nextHeld: undefined };
        if (held.isAnswered(commanded)) return { shown: commanded, origin: held.origin, nextHeld: undefined };
        held.origin = commanded;
        return { shown: held.target, origin: commanded, nextHeld: held };
    }
}

export class WatchPartyReloadBudget {
    generation = 0;
    target: number | undefined;
    loadStarted = false;
    seekCompleted = false;
    startedAtMs = Number.NEGATIVE_INFINITY;
    nextAllowedAtMs = Number.NEGATIVE_INFINITY;
    attempts = 0;
    leadSeconds = 0;

    allowed(nowMs: number): boolean {
        if (this.target !== undefined) return nowMs - this.startedAtMs >= RELOAD_STALE_AFTER_MS;
        return nowMs >= this.nextAllowedAtMs;
    }

    inFlight(nowMs: number): boolean {
        return this.target !== undefined && nowMs - this.startedAtMs < RELOAD_STALE_AFTER_MS;
    }

    begin(roomPosition: number, nowMs: number, duration: number): number {
        this.generation += 1;
        let aim = roomPosition + this.leadSeconds;
        if (duration > 0) aim = Math.min(aim, Math.max(roomPosition, duration));
        this.target = aim;
        this.loadStarted = false;
        this.seekCompleted = false;
        this.startedAtMs = nowMs;
        this.attempts += 1;
        this.nextAllowedAtMs = nowMs + RELOAD_STALE_AFTER_MS;
        return aim;
    }

    noteLoading(): void {
        if (this.target !== undefined) this.loadStarted = true;
    }

    static moved(before: number, playedSeconds: number, after: number, aim: number): boolean {
        if (!Number.isFinite(before) || !Number.isFinite(playedSeconds) || !Number.isFinite(after) || !Number.isFinite(aim)) {
            return false;
        }
        const oldStream = before + Math.max(0, playedSeconds);
        return Math.abs(after - aim) + STOPPED_SEEK_SECONDS < Math.abs(oldStream - aim);
    }

    noteSeekCompleted(): void {
        if (this.target !== undefined && this.loadStarted) this.seekCompleted = true;
    }

    landed(position: number): boolean {
        if (this.target === undefined || !this.loadStarted) return false;
        const offset = position - this.target;
        return offset >= -DEADBAND_SECONDS && (this.seekCompleted || offset <= RELOAD_LANDING_WINDOW_SECONDS);
    }

    land(nowMs: number): void {
        if (this.target === undefined) return;
        this.generation += 1;
        this.leadSeconds = Math.min(RELOAD_MAX_LEAD_SECONDS, Math.max(0, (nowMs - this.startedAtMs) / 1000));
        this.target = undefined;
        this.nextAllowedAtMs = nowMs + this.backoffMs();
    }

    retire(nowMs: number): void {
        if (this.target === undefined) return;
        this.abandon(nowMs);
    }

    expire(nowMs: number): void {
        if (this.target === undefined) return;
        this.generation += 1;
        this.target = undefined;
        this.nextAllowedAtMs = nowMs;
    }

    abandon(nowMs: number): void {
        this.generation += 1;
        this.target = undefined;
        this.nextAllowedAtMs = nowMs + this.backoffMs();
    }

    settle(): void {
        this.attempts = 0;
        this.nextAllowedAtMs = Number.NEGATIVE_INFINITY;
    }

    reset(): void {
        this.generation += 1;
        this.target = undefined;
        this.loadStarted = false;
        this.seekCompleted = false;
        this.startedAtMs = Number.NEGATIVE_INFINITY;
        this.nextAllowedAtMs = Number.NEGATIVE_INFINITY;
        this.attempts = 0;
        this.leadSeconds = 0;
    }

    private backoffMs(): number {
        return Math.min(RELOAD_MAX_INTERVAL_MS, RELOAD_MIN_INTERVAL_MS * 2 ** Math.max(0, this.attempts - 1));
    }
}

export class WatchPartyStallTimer {
    beganMs: number | undefined;
    reported = false;

    interrupt(buffering: boolean): void {
        if (buffering) this.beganMs = undefined;
        else this.reset();
    }

    observe(buffering: boolean, nowMs: number): boolean {
        if (!buffering) {
            this.reset();
            return false;
        }
        const began = this.beganMs ?? nowMs;
        this.beganMs = began;
        if (this.reported || nowMs - began < STALL_GRACE_MS) return false;
        this.reported = true;
        return true;
    }

    reset(): void {
        this.beganMs = undefined;
        this.reported = false;
    }
}
