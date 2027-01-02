import type { LiveTVChannel, LiveTVOnNowProgram, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { scheduleStart, scheduleTime, type ScheduleZone } from "../ui/liveTVTime.ts";
import { localizeNumerals, shownLocale } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { menuIcon } from "../ui/navigationIcon.ts";
import { episodeLine, kindLabel, markedHeading, programMark, programTitle, stationLogo, updateClock } from "../ui/liveTVView.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import { el } from "../ui/screen.ts";
import type { Clock } from "../api/clock.ts";
import type { NativeSession } from "../session/session.ts";
import type { ChannelHistory } from "./channelHistory.ts";
import type { ChannelChoice } from "./channelPages.ts";
import type { ChannelLogoSource } from "./channelLogo.ts";
import { clockText } from "./playerText.ts";
import type { ChannelActions } from "./transportRow.ts";

export interface ChannelPresentation extends ChannelActions {
    readonly station: LiveTVChannel;
    readonly schedule: OnNow;
    readonly base: string;
    readonly program: LiveTVProgram | undefined;
    readonly history: ChannelHistory;
    readonly session: NativeSession;
    readonly clock: Clock;
    select(target: LiveTVChannel): void;
    browse(scope: ChannelChoice, anchor: string): void;
    onGuideChange(listener: ((ready: boolean) => void) | undefined): void;
    covered(): boolean;
    controlsPinned(): boolean;
    holdVertical(key: "up" | "down", tap: (release: KeyboardEvent) => void): void;
    doublePlayPause(blocked: boolean): boolean;
    livePosition?(): number;
    /** Scheduled channels only. */
    readonly logo?: ChannelLogoSource;
}

export function timeRange(program: LiveTVProgram, zone: ScheduleZone): string {
    const start = isolated(scheduleTime(program.startAt, zone, false));
    const end = isolated(scheduleTime(program.endAt, zone));
    return (textIsRightToLeft() ? "\u200f" : "") + translate("tv.time.range", { start, end });
}

export function displayName(channel: LiveTVChannel): string {
    return [channel.number, channel.name].filter(Boolean).join(" ");
}

export function stationProgram(context: ChannelPresentation): LiveTVProgram | undefined {
    const { schedule, station, program } = context;
    return station.mode === "live" && (schedule.hasRead(station.id) || !program || schedule.now >= program.endAt)
        ? schedule.item(station.id)?.now?.program : program;
}

/** TVPlayerChannelName: the number in bold, then the name. */
export function stationName({ number, name }: LiveTVChannel): HTMLElement {
    const line = el("span", "channel-name-line");
    if (number) line.append(el("bdi", "channel-number", number));
    line.append(el("bdi", "channel-station", name));
    return line;
}

/** TVPlayerControls.swift:681-696,744-777 and LiveTVHUD.swift:365-389. A scheduled file brings its own title once it plays. */
export function mountStationLine(context: ChannelPresentation, footer: HTMLElement, title: HTMLElement, titled = context.station.mode === "live") {
    const { station, schedule, base } = context;
    const line = el("div", "channel-line");
    const details = el("div", "channel-details");
    const facts = el("bdi", "channel-facts");
    const kind = el("span", "channel-kind");
    const badge = el("span", "channel-live-badge");
    const mark = el("span", "channel-mark");
    line.append(stationLogo(station, base, footer), stationName(station), badge);
    details.append(facts, kind);
    title.after(mark);
    footer.prepend(line);
    footer.append(details);
    let previous: LiveTVProgram | undefined;
    let locale: string | undefined;
    let rated: string | undefined;
    return (badgeState: "hidden" | "live" | number = "live") => {
        const item = schedule.item(station.id);
        const time = schedule.now;
        const program = stationProgram(context);
        const listed = program && program.listing !== "none";
        const slot = item?.now && item.now.program.id === program?.id ? item.now : undefined;
        const timed = listed && program.endAt > program.startAt;
        if (titled) {
            title.textContent = program?.listing === "none" ? translate("tv.guide.noListings")
                : (slot ? programTitle(slot) : program?.title) ?? station.name;
        }
        const rating = slot?.summary?.contentRating ?? program?.rating;
        if (previous !== program || locale !== shownLocale() || rated !== rating) {
            rated = rating;
            previous = program;
            locale = shownLocale();
            kind.textContent = "";
            if (listed && program.kind) kind.append(kindLabel(program.kind));
            facts.textContent = listed ? [episodeLine(program.seasonNumber, program.episodeNumber, program.subtitle, "expanded"), rating].filter(Boolean).join(" · ") : "";
        }
        const broadcast = program?.isLive && program.startAt <= time && time < program.endAt;
        mark.textContent = !program || broadcast ? "" : program.isPremiere ? translate("tv.program.premiere") : program.isNew ? translate("tv.onNow.new") : "";
        // TVPlayerControls.swift:781-796: red Live at live (including paused live streams), grey "<duration> behind live" without dot when behind, hidden while tuning.
        badge.hidden = badgeState === "hidden";
        const behind = typeof badgeState === "number";
        badge.classList.toggle("behind", behind);
        if (badgeState !== "hidden") {
            badge.textContent = behind ? translate("tv.live.atPosition", { duration: localizeNumerals(clockText(badgeState)) }) : translate("tv.player.live");
        }
        return timed ? program : undefined;
    };
}

/** LiveTVStreamView.swift:1268-1337. What was on, over the buttons of a live channel that stopped. */
export function mountStationBanner(station: LiveTVChannel, schedule: OnNow, base: string) {
    const element = el("div", "channel-banner");
    const copy = el("div", "channel-banner-copy");
    const progress = el("span", "live-tv-progress");
    element.append(stationLogo(station, base, element), copy);
    let drawn: readonly unknown[] = [];
    function update(): void {
        const item = schedule.item(station.id);
        const slot = item?.now;
        const program = slot?.program;
        const unlisted = program?.listing === "none";
        const zone = schedule.timezone;
        const state = [slot, item?.next, zone, shownLocale()];
        if (!copy.firstChild || state.some((value, index) => value !== drawn[index])) {
            drawn = state;
            const line = el("div", "channel-banner-line");
            line.append(el("bdi", "channel-station", displayName(station)));
            copy.replaceChildren(line);
            if (program && !unlisted) line.append(el("bdi", "channel-banner-range", timeRange(program, zone)));
            const title = unlisted ? translate("tv.guide.noListings") : slot && programTitle(slot);
            if (title && title !== station.name) copy.append(el("bdi", unlisted ? "channel-banner-title unlisted" : "channel-banner-title", title));
            if (program && !unlisted) {
                const facts = el("div", "channel-banner-facts");
                const mark = programMark(program);
                if (program.kind) facts.append(kindLabel(program.kind));
                if (mark) facts.append(el("span", "channel-banner-mark", translate(mark === "tv.program.live" ? "tv.program.liveBroadcast" : mark)));
                if (facts.firstChild) copy.append(facts);
            }
            if (!unlisted && item?.next && item.next.program.listing !== "none") {
                copy.append(el("div", "channel-banner-next", translate("tv.player.next", { title: isolated(programTitle(item.next)) })));
            }
            if (program && !unlisted) {
                const track = el("div", "channel-progress");
                track.append(progress);
                copy.append(track);
            }
        }
        if (program) updateClock(program, schedule.now, progress, undefined);
    }
    return { element, update };
}

export function stationRow(station: LiveTVChannel, current: LiveTVChannel, base: string, select: (station: LiveTVChannel) => void) {
    const button = el("button", "channel-station-row");
    button.type = "button";
    button.dataset.focus = "station:" + station.id;
    if (station.id === current.id) button.setAttribute("aria-current", "true");
    const text = el("span", "channel-station-copy");
    const stationLine = el("span", "channel-station-line");
    const remaining = el("span", "channel-remaining");
    if (station.number) stationLine.append(el("bdi", "channel-number", station.number));
    stationLine.append(el("bdi", "channel-station", station.name));
    if (station.favorite) {
        const star = el("span", "live-tv-star");
        star.setAttribute("aria-label", translate("tv.guide.favorites"));
        stationLine.append(star);
    }
    stationLine.append(remaining);
    const fixed = station.unplayable || station.id === current.id;
    if (fixed) remaining.textContent = translate(station.unplayable ? "tv.live.unplayable" : "tv.player.watching");
    if (station.unplayable) button.classList.add("unplayable");
    const programLine = el("span", "channel-program-line");
    const link = el("span", "channel-schedule-link", translate("home.addRow.sectionSchedule"));
    link.append(menuIcon("chevron-right"));
    programLine.append(link);
    let previous: LiveTVOnNowProgram | undefined;
    let heading: HTMLElement | undefined;
    const track = el("span", "channel-progress");
    const progress = el("span", "live-tv-progress");
    track.append(progress);
    text.append(stationLine, programLine, track);
    button.append(stationLogo(station, base, button), text);
    button.addEventListener("click", () => select(station));
    const update = (slot: LiveTVOnNowProgram | undefined, time: number, hasSchedule: boolean, zone: ScheduleZone): void => {
        const program = slot?.program;
        const unlisted = program?.listing === "none";
        const match = station.matched;
        const later = match?.by === "upcoming" && match.start !== undefined && match.title;
        link.hidden = !hasSchedule;
        if (!heading || slot !== previous) {
            const title = later ? scheduleStart(match.start!, () => zone, time) + " · " + match.title
                : unlisted ? translate("tv.guide.noListings") : slot ? programTitle(slot)
                : station.mode === "live" ? translate("tv.player.live") : translate("tv.guide.nothingScheduled");
            heading?.remove();
            heading = markedHeading("channel-station-title", title === station.name ? translate("tv.player.live") : title, unlisted || later ? undefined : program);
            programLine.prepend(heading);
            previous = slot;
            track.hidden = !program || unlisted || !!later;
        }
        if (program && !unlisted && !later) updateClock(program, time, progress, fixed ? undefined : remaining);
        else if (!fixed) remaining.textContent = "";
    };
    return { button, update };
}
