import type { LiveTVChannel, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { shortTime, shownLocale } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { artwork } from "../ui/browseViews.ts";
import { programTitle, updateClock } from "../ui/liveTVView.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import { el } from "../ui/screen.ts";
import type { ChannelActions } from "./transportRow.ts";

export interface ChannelPresentation extends ChannelActions {
    readonly station: LiveTVChannel;
    readonly schedule: OnNow;
    readonly base: string;
    readonly program: LiveTVProgram | undefined;
    covered(): boolean;
    livePosition?(): number;
}

function timeRange(program: LiveTVProgram, zone: string | undefined): string {
    function time(ms: number): string {
        const date = new Date(ms);
        try {
            const label = shortTime(date, zone);
            if (zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
                const parts = new Intl.DateTimeFormat(shownLocale(), { timeZone: zone, timeZoneName: "short" }).formatToParts(date);
                const suffix = parts.find(part => part.type === "timeZoneName")?.value;
                if (suffix) return isolated(label + " " + suffix);
            }
            return isolated(label);
        } catch { return isolated(shortTime(date)); }
    }
    return (textIsRightToLeft() ? "\u200f" : "") + translate("tv.time.range", { start: time(program.startAt), end: time(program.endAt) });
}

function logo(channel: LiveTVChannel, base: string) {
    return artwork("live-tv-logo", channel.logoUrl, base, channel.callsign || channel.name.slice(0, 2));
}

function displayName(channel: LiveTVChannel): string {
    return [channel.number, channel.name].filter(Boolean).join(" ");
}

/** TVPlayerControls.titleFooter and LiveTVStreamView.currentProgram. */
export function mountStationLine(context: ChannelPresentation, footer: HTMLElement, title: HTMLElement) {
    const { station, schedule, base } = context;
    const line = el("div", "channel-line");
    const range = el("span", "channel-range");
    const status = el("span", "channel-live-badge");
    const next = el("span", "channel-next");
    const mark = el("span", "channel-mark");
    const progress = el("div", "channel-progress");
    const fill = el("div", "live-tv-progress");
    progress.append(fill);
    const stream = station.mode === "live";
    line.append(el("bdi", "channel-station", displayName(station)), range);
    title.after(mark);
    if (stream) {
        const copy = el("div", "channel-stream-copy");
        copy.append(line, title.parentElement!, next, progress);
        footer.append(logo(station, base), copy, status);
    } else {
        line.prepend(logo(station, base));
        line.append(status, next);
        footer.prepend(line);
    }
    let previous: LiveTVProgram | undefined;
    let locale: string | undefined;
    return (paused: boolean, behind: boolean) => {
        const item = schedule.item(station.id);
        const time = schedule.now;
        const tuned = context.program;
        const program = stream && (!tuned || time >= tuned.endAt) ? item?.now?.program : tuned;
        const listed = program && program.listing !== "none";
        if (stream) {
            const heading = item?.now && item.now.program.id === program?.id ? programTitle(item.now) : program?.title;
            title.textContent = !listed ? translate("tv.guide.noListings") : heading === station.name ? "" : heading ?? "";
        }
        if (previous !== program || locale !== shownLocale()) {
            previous = program;
            locale = shownLocale();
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
    const rows = new Map(schedule.rows.map(row => [row.channel.id, row]));
    const buttons = stations.map(station => {
        const row = rows.get(station.id);
        const button = el("button", "channel-station-row");
        button.type = "button";
        button.dataset.focus = "station:" + station.id;
        if (station.id === current.id) button.setAttribute("aria-current", "true");
        const text = el("span", "channel-station-copy");
        const tile = el("span", "channel-station-tile");
        tile.append(logo(station, base));
        if (station.number) tile.append(el("bdi", "", station.number));
        const stationLine = el("span", "channel-station-line");
        const remaining = el("span", "channel-remaining");
        if (station.favorite) {
            const star = el("span", "live-tv-star");
            star.setAttribute("aria-label", translate("tv.guide.favorites"));
            stationLine.append(star);
        }
        stationLine.append(el("bdi", "channel-station", station.name), remaining);
        const slot = row?.now;
        const program = slot?.program;
        const unlisted = program?.listing === "none";
        const heading = unlisted ? translate("tv.guide.noListings") : slot ? programTitle(slot) : translate("tv.onNow.offAir");
        text.append(stationLine, el("bdi", "channel-station-title", heading === station.name ? translate("tv.player.live") : heading));
        if (row?.next && !unlisted && programTitle(row.next) !== station.name) {
            text.append(el("span", "", translate("tv.player.next", { title: isolated(programTitle(row.next)) })));
        }
        if (station.unplayable) {
            button.classList.add("unplayable");
            remaining.textContent = translate("tv.live.unplayable");
        }
        if (program && !unlisted) {
            const track = el("span", "channel-progress");
            const progress = el("span", "live-tv-progress");
            updateClock(program, schedule.now, progress, station.unplayable ? undefined : remaining);
            track.append(progress);
            text.append(track);
        }
        button.append(tile, text);
        button.addEventListener("click", () => select(station));
        element.append(button);
        return button;
    });
    let index = Math.max(0, stations.findIndex(station => station.id === current.id));
    return {
        element,
        move(delta: number) {
            index = Math.max(0, Math.min(buttons.length - 1, index + delta));
            buttons[index]?.focus();
        },
    };
}
