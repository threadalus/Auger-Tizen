import type { Clock } from "../api/clock.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVChannel, LiveTVOnNowItem, LiveTVOnNowProgram } from "../contracts/v2/liveTV.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { at, type OnNow } from "../ui/liveTVOnNow.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { kindLabel, programTitle } from "../ui/liveTVView.ts";
import { el } from "../ui/screen.ts";
import { lostTV } from "./channelPages.ts";
import { timeRange } from "./channelPresentation.ts";

// TVLiveTVChannelBrowser.swift:65-116,959-1034. The watched channel already has a five-slot read.
export function channelPreview(session: NativeSession, clock: Clock, schedule: OnNow, current: LiveTVChannel,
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

    function show(slot?: LiveTVOnNowProgram): void {
        preview.replaceChildren();
        if (!station) return;
        const program = slot?.program;
        const heading = el("div", "channel-preview-name");
        heading.append(el("bdi", "", station.name));
        if (program && program.listing !== "none") {
            heading.append(el("span", "", timeRange(program, schedule.timezone)));
            if (program.kind) heading.append(kindLabel(program.kind));
        }
        preview.append(heading, el("bdi", "channel-preview-title", title(slot)));
        const description = program?.description || slot?.summary?.overview;
        if (program?.listing !== "none" && description) preview.append(el("bdi", "channel-preview-detail", description));
    }

    function title(slot?: LiveTVOnNowProgram): string {
        if (slot?.program.listing === "none") return translate("tv.guide.noListings");
        return slot ? programTitle(slot) : translate(station?.mode === "live" ? "tv.player.live" : "tv.guide.nothingScheduled");
    }

    function draw(): void {
        const time = schedule.now;
        const item = detail ? at(detail, time) : row;
        if (column.hidden || !station) return show(item?.now);
        const was = column.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
        const channel = station;
        const later = (item?.upcoming ?? (item?.next ? [item.next] : []))
            .filter(slot => slot.program.startAt > time && slot.program.listing !== "none").slice(0, 5);
        column.replaceChildren(el("h1", "", channel.name));
        for (const [index, slot] of [item?.now, ...later].entries()) {
            const button = el("button", "live-option");
            button.dataset.focus = index && slot ? "schedule:" + slot.program.id : "schedule:now";
            const when = index && slot ? scheduleTime(slot.program.startAt, schedule.timezone, false) : translate("tv.guide.onNow");
            button.append(el("span", "", when), el("bdi", "", title(slot)));
            button.onfocus = () => show(slot);
            if (!index) button.onclick = () => select(channel);
            column.append(button);
        }
        if (failed) {
            const retry = el("button", "live-option", translate("common.retry"));
            retry.dataset.focus = "schedule:retry";
            retry.onclick = () => void read(channel.id);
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
            draw();
        },
        open() {
            if (!station) return;
            column.hidden = false;
            if (!pending && !row?.upcoming && (station.id !== current.id || !schedule.refreshWatched)) void read(station.id);
            draw();
        },
    };
}
