import type { LiveTVChannel, LiveTVOnNowProgram, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { scheduleTime, type ScheduleZone } from "../ui/liveTVTime.ts";
import { shownLocale } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { waveformIcon } from "./playerIcons.ts";
import { kindLabel, markedHeading, programTitle, stationLogo, updateClock } from "../ui/liveTVView.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import { el } from "../ui/screen.ts";
import type { ChannelLogoSource } from "./channelLogo.ts";
import type { ChannelActions } from "./transportRow.ts";

export interface ChannelPresentation extends ChannelActions {
    readonly station: LiveTVChannel;
    readonly schedule: OnNow;
    readonly base: string;
    readonly program: LiveTVProgram | undefined;
    covered(): boolean;
    controlsPinned(): boolean;
    holdVertical(key: "up" | "down", tap: (release: KeyboardEvent) => void): void;
    doublePlayPause(blocked: boolean): boolean;
    livePosition?(): number;
    /** Scheduled channels only. */
    readonly logo?: ChannelLogoSource;
}

function timeRange(program: LiveTVProgram, zone: ScheduleZone): string {
    const start = isolated(scheduleTime(program.startAt, zone, false));
    const end = isolated(scheduleTime(program.endAt, zone));
    return (textIsRightToLeft() ? "\u200f" : "") + translate("tv.time.range", { start, end });
}

function displayName(channel: LiveTVChannel): string {
    return [channel.number, channel.name].filter(Boolean).join(" ");
}

/** TVPlayerControls.titleFooter and LiveTVStreamView.currentProgram. */
export function mountStationLine(context: ChannelPresentation, footer: HTMLElement, title: HTMLElement) {
    const { station, schedule, base } = context;
    const line = el("div", "channel-line");
    const range = el("span", "channel-range");
    const kind = el("span", "channel-kind");
    const status = el("span", "channel-live-badge");
    const next = el("span", "channel-next");
    const mark = el("span", "channel-mark");
    const progress = el("div", "channel-progress");
    const fill = el("div", "live-tv-progress");
    progress.append(fill);
    const stream = station.mode === "live";
    line.append(el("bdi", "channel-station", displayName(station)), range, kind);
    title.after(mark);
    if (stream) {
        const copy = el("div", "channel-stream-copy");
        copy.append(line, title.parentElement!, next, progress);
        footer.append(stationLogo(station, base, footer), copy, status);
    } else {
        line.prepend(stationLogo(station, base, footer));
        line.append(status, next);
        footer.prepend(line);
    }
    let previous: LiveTVProgram | undefined;
    let locale: string | undefined;
    let zone: ScheduleZone;
    return (paused: boolean, behind: boolean) => {
        const item = schedule.item(station.id);
        const time = schedule.now;
        const tuned = context.program;
        const program = stream && (schedule.hasRead(station.id) || !tuned || time >= tuned.endAt) ? item?.now?.program : tuned;
        const listed = program && program.listing !== "none";
        if (stream) {
            const heading = item?.now && item.now.program.id === program?.id ? programTitle(item.now) : program?.title;
            title.textContent = !listed ? translate("tv.guide.noListings") : heading === station.name ? "" : heading ?? "";
        }
        if (previous !== program || locale !== shownLocale() || zone !== schedule.timezone) {
            zone = schedule.timezone;
            previous = program;
            locale = shownLocale();
            kind.textContent = "";
            if (listed && program.kind) kind.append(kindLabel(program.kind));
            range.textContent = listed ? timeRange(program, schedule.timezone) : "";
        }
        const broadcast = program?.isLive && program.startAt <= time && time < program.endAt;
        mark.textContent = !program || broadcast ? "" : program.isPremiere ? translate("tv.program.premiere") : program.isNew ? translate("tv.onNow.new") : "";
        const following = item?.next;
        next.textContent = following && program?.listing !== "none" && following.program.id !== program?.id
            ? translate("tv.player.next", { title: isolated(programTitle(following)) }) : "";
        status.hidden = behind;
        status.classList.toggle("paused", stream && paused);
        status.textContent = stream && paused ? translate("player.stats.phasePaused") : translate("tv.player.live");
        progress.hidden = !listed;
        if (stream && listed) fill.style.width = Math.max(0, Math.min(100, (time - program.startAt) * 100 / (program.endAt - program.startAt))) + "%";
    };
}

/** The player keeps the loaded lineup. Focusing a station never tunes it. */
export function stationList(stations: readonly LiveTVChannel[], current: LiveTVChannel, schedule: OnNow, base: string, select: (station: LiveTVChannel) => void) {
    const element = el("div", "channel-drawer");
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-label", translate("tv.player.channels"));
    element.append(el("h1", "", translate("tv.player.channels")));
    const list = el("div", "channel-stations");
    element.append(list);
    const entries = stations.map(station => {
        const button = el("button", "channel-station-row");
        button.type = "button";
        button.dataset.focus = "station:" + station.id;
        if (station.id === current.id) button.setAttribute("aria-current", "true");
        const text = el("span", "channel-station-copy");
        const tile = el("span", "channel-station-tile");
        tile.append(stationLogo(station, base, button));
        if (station.number) tile.append(el("bdi", "", station.number));
        const stationLine = el("span", "channel-station-line");
        const remaining = el("span", "channel-remaining");
        if (station.id === current.id) {
            const wave = el("span", "channel-wave");
            wave.innerHTML = waveformIcon();
            stationLine.append(wave);
        }
        if (station.favorite) {
            const star = el("span", "live-tv-star");
            star.setAttribute("aria-label", translate("tv.guide.favorites"));
            stationLine.append(star);
        }
        stationLine.append(el("bdi", "channel-station", station.name), remaining);
        let heading: HTMLElement | undefined;
        let previous: LiveTVOnNowProgram | undefined;
        const track = el("span", "channel-progress");
        const progress = el("span", "live-tv-progress");
        track.append(progress);
        text.append(stationLine, track);
        if (station.unplayable) {
            button.classList.add("unplayable");
            remaining.textContent = translate("tv.live.unplayable");
        }
        button.append(tile, text);
        button.addEventListener("click", () => select(station));
        list.append(button);
        const update = (slot: LiveTVOnNowProgram | undefined, time: number): void => {
            const program = slot?.program;
            const unlisted = program?.listing === "none";
            if (!heading || slot !== previous) {
                const title = unlisted ? translate("tv.guide.noListings") : slot ? programTitle(slot)
                    : station.mode === "live" ? translate("tv.player.live") : translate("tv.guide.nothingScheduled");
                heading?.remove();
                heading = markedHeading("channel-station-title", title === station.name ? translate("tv.player.live") : title, unlisted ? undefined : program);
                track.before(heading);
                previous = slot;
                track.hidden = !program || unlisted;
            }
            if (program && !unlisted) updateClock(program, time, progress, station.unplayable ? undefined : remaining);
            else if (!station.unplayable) remaining.textContent = "";
        };
        return { id: station.id, button, update };
    });
    const stop = schedule.watchDrawer(stations, (rows, time) => {
        for (const entry of entries) entry.update(rows.get(entry.id)?.now, time);
    });
    let index = Math.max(0, stations.findIndex(station => station.id === current.id));
    return {
        element,
        destroy() {
            stop();
            element.remove();
        },
        move(delta: number) {
            index = Math.max(0, Math.min(entries.length - 1, index + delta));
            const button = entries[index]?.button;
            if (!button) return;
            button.focus({ preventScroll: true });
            const top = button.offsetTop;
            // The first selection opens centrally. Subsequent moves keep one
            // TV safe-area inset between the focused row and the viewport edge.
            if (!delta) list.scrollTop = top - list.clientHeight / 2;
            else if (top < list.scrollTop + 90) list.scrollTop = top - 90;
            else if (top + button.offsetHeight > list.scrollTop + list.clientHeight - 90) {
                list.scrollTop = top + button.offsetHeight - list.clientHeight + 90;
            }
        },
    };
}
