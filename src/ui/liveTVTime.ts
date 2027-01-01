import type { LiveTVOnNowPage } from "../contracts/v2/liveTV.ts";
import { shortTime, shownLocale } from "../i18n/format.ts";

// LiveTVTimeZone.display: undefined is the TV clock, a number is a fixed offset in seconds
// for a named zone missing from this TV's time zone database.
export type ScheduleZone = string | number | undefined;

export function displayZone(page: LiveTVOnNowPage, chosen: boolean | undefined): ScheduleZone {
    if (!chosen) return undefined;
    try {
        const zone = new Intl.DateTimeFormat(undefined, { timeZone: page.timezone }).resolvedOptions().timeZone;
        return zone === Intl.DateTimeFormat().resolvedOptions().timeZone ? undefined : zone;
    } catch {
        const offset = page.utcOffsetSeconds;
        return offset !== undefined && Math.abs(offset) <= 18 * 3600 ? offset : undefined;
    }
}

function offsetLabel(seconds: number): string {
    if (!seconds) return "UTC";
    const minutes = Math.floor(Math.abs(seconds) / 60);
    const digits = (n: number) => ("0" + n).slice(-2);
    return "GMT" + (seconds < 0 ? "-" : "+") + digits(Math.floor(minutes / 60)) + ":" + digits(minutes % 60);
}

export function scheduleTime(ms: number, zone: ScheduleZone, suffix = true): string {
    if (typeof zone === "number") {
        return shortTime(new Date(ms + zone * 1000), "UTC") + (suffix ? " " + offsetLabel(zone) : "");
    }
    const date = new Date(ms);
    const time = shortTime(date, zone);
    if (!zone || !suffix) return time;
    const parts = new Intl.DateTimeFormat(shownLocale(), { timeZone: zone, timeZoneName: "short" }).formatToParts(date);
    const label = parts.find(part => part.type === "timeZoneName")?.value;
    return time + " " + (label === "GMT" ? "UTC" : label || zone);
}

function day(time: number, zone: ScheduleZone): string {
    const date = new Date(time + (typeof zone === "number" ? zone * 1000 : 0));
    return new Intl.DateTimeFormat(shownLocale(), { weekday: "short", day: "numeric", month: "short",
        ...(zone === undefined ? {} : { timeZone: typeof zone === "number" ? "UTC" : zone }) }).format(date);
}

export function scheduleStart(time: number, zone: (time: number) => ScheduleZone, now: number, suffix = true): string {
    const date = day(time, zone(time));
    return (date === day(now, zone(now)) ? "" : date + " · ") + scheduleTime(time, zone(time), suffix);
}
