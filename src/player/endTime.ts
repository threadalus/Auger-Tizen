// TVPlayerChrome.swift:139-166 (silo-apple 9cf66a72): the wall-clock finish shown below the clock.
import { isolated } from "../i18n/direction.ts";
import { scheduleTime, type ScheduleZone } from "../ui/liveTVTime.ts";
import { translate } from "../i18n/translate.ts";

/** When playback finishes at `speed` (1 when it is not a positive number), or undefined when nothing is left to play. */
export function endDate(nowMs: number, remainingSeconds: number, speed: number): Date | undefined {
    if (!Number.isFinite(nowMs) || !Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return undefined;
    const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
    const end = new Date(nowMs + (remainingSeconds / rate) * 1000);
    return Number.isNaN(end.getTime()) ? undefined : end;
}

export function endLabel(end: number | undefined, zone?: ScheduleZone): string {
    return end === undefined ? "" : isolated(translate("player.scrubber.endsAt", { time: scheduleTime(end, zone, false) }));
}
