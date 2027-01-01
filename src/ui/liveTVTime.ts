import type { LiveTVOnNowPage } from "../contracts/v2/liveTV.ts";
import { shortTime, shortTimeFormat, shownLocale } from "../i18n/format.ts";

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

function localDate(ms: number, zone: ScheduleZone): Date {
    return new Date(ms + (typeof zone === "number" ? zone * 1000 : 0));
}

function timeZone(zone: ScheduleZone): string | undefined {
    return typeof zone === "number" ? "UTC" : zone;
}

function scheduleFormat(options: Intl.DateTimeFormatOptions) {
    let last: { locale: string; zone: string | undefined; format: Intl.DateTimeFormat } | undefined;
    return (zone: string | undefined) => {
        const locale = shownLocale();
        if (last?.locale !== locale || last.zone !== zone) {
            last = { locale, zone, format: new Intl.DateTimeFormat(locale, { ...options, timeZone: zone }) };
        }
        return last.format;
    };
}

const zoneFormat = scheduleFormat({ timeZoneName: "short" });
const dayFormat = scheduleFormat({ weekday: "short", day: "numeric", month: "short" });

function zoneName(ms: number, zone: ScheduleZone): string {
    if (typeof zone === "number") return offsetLabel(zone);
    const parts = zoneFormat(zone).formatToParts(new Date(ms));
    const label = parts.find(part => part.type === "timeZoneName")?.value;
    return label === "GMT" ? "UTC" : label || zone || offsetLabel(-new Date(ms).getTimezoneOffset() * 60);
}

export function scheduleTime(ms: number, zone: ScheduleZone, suffix = true): string {
    const time = shortTime(localDate(ms, zone), timeZone(zone));
    return suffix && zone !== undefined ? time + " " + zoneName(ms, zone) : time;
}

function day(time: number, zone: ScheduleZone): string {
    return dayFormat(timeZone(zone)).format(localDate(time, zone));
}

export function scheduleStart(time: number, zone: (time: number) => ScheduleZone, now: number, suffix = true): string {
    const date = day(time, zone(time));
    return (date === day(now, zone(now)) ? "" : date + " · ") + scheduleTime(time, zone(time), suffix);
}

// LiveTVFormatting.swift:15-22,66-78. The same clock instant appears on many rows.
export function guideTimes(start: number, end: number, zone: (time: number) => ScheduleZone) {
    const clocks = new Map<string | undefined, Intl.DateTimeFormat>();
    const labels = new Map<number, { time: string; name: string }>();
    const clock = (ms: number) => {
        let entry = labels.get(ms);
        if (!entry) {
            const local = zone(ms);
            const key = timeZone(local);
            let format = clocks.get(key);
            if (!format) clocks.set(key, format = shortTimeFormat(key));
            entry = { time: format.format(localDate(ms, local)), name: zoneName(ms, local) };
            labels.set(ms, entry);
        }
        return entry;
    };
    const changes = clock(start).name !== clock(end).name;
    return {
        tick(ms: number, step: number) {
            const { time, name } = clock(ms);
            const date = day(ms, zone(ms));
            const previous = day(ms - step, zone(ms - step) ?? zone(ms));
            return (date === previous ? "" : date + " ") + time + (changes ? " " + name : "");
        },
        range(from: number, to: number) {
            const first = clock(from), last = clock(to);
            const changed = first.name !== last.name;
            return {
                start: first.time + (changed ? " " + first.name : ""),
                end: last.time + (changed || zone(to) !== undefined ? " " + last.name : ""),
            };
        },
    };
}
