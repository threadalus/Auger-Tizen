import type { Clock } from "../api/clock.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowProgram } from "../contracts/v2/liveTV.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { at, type OnNow } from "../ui/liveTVOnNow.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { runtimeText } from "../ui/cardPresentation.ts";
import { menuIcon } from "../ui/navigationIcon.ts";
import { programTitle, stationLogo } from "../ui/liveTVView.ts";
import { el } from "../ui/screen.ts";
import { lostTV } from "./channelPages.ts";
import { timeRange } from "./channelPresentation.ts";

// TVLiveTVChannelBrowser.swift:65-116,959-1034. The watched channel already has a five-slot read.
export function channelPreview(session: NativeSession, clock: Clock, schedule: OnNow, current: LiveTVChannel, base: string,
    select: (station: LiveTVChannel) => void) {
    const preview = el("div", "channel-preview");
    const column = el("div", "channel-schedule");
    column.hidden = true;
    let station: LiveTVChannel | undefined;
    let row: LiveTVOnNowItem | undefined;
    let detail: LiveTVOnNowItem | undefined;
    let cancel: (() => void) | undefined;
    let pending: AbortController | undefined;
    let failed = false;
    let description: { id: string; text?: string | undefined; stop(): void } | undefined;

    function describe(slot?: LiveTVOnNowProgram): string | undefined {
        const program = slot?.program;
        const text = program?.description || slot?.summary?.overview;
        const missing = station?.mode === "live" && program && program.listing !== "none" && !text;
        if (missing && description?.id === program.id) return description.text;
        description?.stop();
        description = undefined;
        if (!missing) return text;
        const controller = new AbortController();
        const { signal } = controller;
        const cancelRead = clock.schedule(() => {
            void session.call({ ...liveTV.program(program.id, program.channelId), signal, profileScoped: true }).then(full => {
                if (signal.aborted || !description) return;
                description.text = full.description;
                draw();
            }, error => {
                if (!signal.aborted && lostTV(error)) schedule.refused();
            });
        }, 400);
        description = { id: program.id, stop() { cancelRead(); controller.abort(); } };
        return undefined;
    }

    function show(slot: LiveTVOnNowProgram | undefined, next?: LiveTVOnNowProgram[]): void {
        preview.replaceChildren();
        if (!station) return;
        const program = slot?.program;
        const heading = el("div", "channel-preview-name");
        heading.append(el("bdi", "", station.name));
        if (program && program.listing !== "none") heading.append(" · ", timeRange(program, schedule.timezone));
        preview.append(el("bdi", "channel-preview-title", title(slot)), heading);
        const text = describe(slot);
        if (program?.listing !== "none" && text) preview.append(el("bdi", "channel-preview-detail", text));
        if (!next?.length) return;
        const upcoming = el("div", "channel-preview-next");
        for (const { program } of next.slice(0, 2)) {
            upcoming.append(el("span", "", scheduleTime(program.startAt, schedule.timezone, false)), el("bdi", "", program.title));
        }
        preview.append(el("div", "channel-preview-label", translate("home.addRow.sectionSchedule")), upcoming);
    }

    function title(slot?: LiveTVOnNowProgram): string {
        if (slot?.program.listing === "none") return translate("tv.guide.noListings");
        return slot ? programTitle(slot) : translate(station?.mode === "live" ? "tv.player.live" : "tv.guide.nothingScheduled");
    }

    function draw(): void {
        const time = schedule.now;
        const item = detail ? at(detail, time) : row;
        const later = (item?.upcoming ?? (item?.next ? [item.next] : []))
            .filter(slot => slot.program.startAt > time && slot.program.listing !== "none").slice(0, 5);
        if (column.hidden || !station) return show(item?.now, later);
        const was = column.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
        const channel = station;
        const heading = el("h1", "channel-schedule-name");
        const back = el("span", "channel-schedule-back");
        back.append(menuIcon("chevron-right"));
        heading.append(back, stationLogo(channel, base, heading), el("bdi", "", channel.name));
        column.replaceChildren(heading);
        for (const [index, slot] of [item?.now, ...later].entries()) {
            const button = el("button", "live-option");
            button.dataset.focus = index && slot ? "schedule:" + slot.program.id : "schedule:now";
            const when = index && slot ? scheduleTime(slot.program.startAt, schedule.timezone, false) : translate("tv.guide.onNow");
            button.append(el("span", "", when), el("bdi", "", title(slot)));
            if (slot && slot.program.listing !== "none") {
                const { startAt, endAt } = slot.program;
                const duration = runtimeText(index ? Math.floor((endAt - startAt) / 60000) : Math.ceil((endAt - time) / 60000));
                if (duration) button.append(el("span", "", index ? duration : translate("tv.progress.timeLeft", { time: duration })));
            }
            button.onfocus = () => show(slot, index ? undefined : later);
            if (!index) button.onclick = () => select(channel);
            column.append(button);
        }
        if (failed || channel.id === current.id && schedule.watchFailed) {
            const retry = el("button", "live-option", translate("common.retry"));
            retry.dataset.focus = "schedule:retry";
            retry.onclick = () => {
                if (channel.id === current.id && schedule.refreshWatched) {
                    if (schedule.watchFailed) void schedule.refreshWatched();
                } else void read(channel.id);
            };
            column.append(retry);
        }
        const buttons = Array.from(column.querySelectorAll("button"));
        (buttons.find(button => button.dataset.focus === was) ?? buttons[0])?.focus({ preventScroll: true });
    }

    async function read(id: string): Promise<void> {
        cancel?.();
        pending?.abort();
        pending = new AbortController();
        const signal = pending.signal;
        failed = false;
        try {
            const result = await session.call({ ...liveTV.watched(id), profileScoped: true, signal });
            if (signal.aborted) return;
            const item = result.items.find(entry => entry.channel.id === id);
            if (!item) throw new Error("Unexpected TV station");
            detail = item;
            const end = item.now?.program.endAt ?? item.next?.program.startAt;
            if (end !== undefined) cancel = clock.schedule(() => void read(id), Math.max(15000, end - schedule.now + 1000));
        } catch (error) {
            if (signal.aborted) return;
            if (lostTV(error)) return schedule.refused();
            failed = true;
        }
        draw();
    }

    function stop(): void {
        description?.stop();
        description = undefined;
        cancel?.();
        pending?.abort();
        pending = undefined;
        detail = undefined;
        station = undefined;
        failed = false;
    }

    return {
        preview, column, stop,
        refresh() {
            description?.stop();
            description = undefined;
            if (station && station.id !== current.id && (pending || !column.hidden)) void read(station.id);
        },
        rest(next: LiveTVChannel | undefined, item: LiveTVOnNowItem | undefined) {
            if (next?.id !== station?.id) {
                stop();
                if (next && next.id !== current.id && !item?.now) {
                    cancel = clock.schedule(() => void read(next.id), 400);
                }
            }
            station = next;
            row = item;
            // The player's own read takes over once the channel plays.
            if (next?.id === current.id && schedule.refreshWatched && (detail || failed || pending)) {
                cancel?.();
                pending?.abort();
                pending = detail = undefined;
                failed = false;
            }
            draw();
        },
        open() {
            if (!station) return;
            column.hidden = false;
            if (station.id === current.id && schedule.refreshWatched) {
                if (schedule.watchFailed) void schedule.refreshWatched();
            } else if (!pending && !row?.upcoming) void read(station.id);
            draw();
        },
    };
}
