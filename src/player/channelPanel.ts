import { ApiError } from "../api/errors.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVOnNowItem } from "../contracts/v2/liveTV.ts";
import { translate } from "../i18n/translate.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { at } from "../ui/liveTVOnNow.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { episodeLine, programTitle, stationLogo } from "../ui/liveTVView.ts";
import { menuIcon } from "../ui/navigationIcon.ts";
import { el } from "../ui/screen.ts";
import { lostTV } from "./channelPages.ts";
import { stationName, timeRange, type ChannelPresentation } from "./channelPresentation.ts";
import { closeIcon, starFillIcon, transportPlayIcon } from "./playerIcons.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import { transportButton } from "./transportRow.ts";

export function channelTitle(item: LiveTVOnNowItem): string {
    if (item.now?.program.listing === "none") return translate("tv.guide.noListings");
    return item.now ? programTitle(item.now) : translate(item.channel.mode === "live" ? "tv.player.live" : "tv.guide.nothingScheduled");
}

export function mountChannelPanel(section: HTMLElement, context: ChannelPresentation, actions: {
    restore(): void;
    remove(id: string): void;
    revoke(id: string): void;
    favorite(id: string, marked: boolean): void;
}) {
    const { session, schedule, base } = context;
    const panel = el("div", "shelf-channel-panel");
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    const body = el("div", "shelf-channel-body");
    const about = el("div", "shelf-about");
    const buttons = el("div", "shelf-actions");
    body.append(about, buttons);
    panel.append(body);
    section.append(panel);
    let read: AbortController | undefined;

    function describe(item: LiveTVOnNowItem, description?: string): void {
        const { channel, now, next, upcoming } = item;
        const program = now?.program;
        const station = el("div", "shelf-station");
        station.append(stationLogo(channel, base, station), stationName(channel));
        panel.setAttribute("aria-label", channel.name);
        about.replaceChildren(station, el("h2", "", channelTitle(item)));
        if (program && program.listing !== "none") {
            const episode = episodeLine(program.seasonNumber, program.episodeNumber, program.subtitle, "expanded");
            if (episode) about.append(el("div", "shelf-airing-episode", episode));
            about.append(el("div", "shelf-airing", [timeRange(program, schedule.timezone), now?.summary?.year ?? program.year,
                now?.summary?.contentRating ?? program.rating].filter(Boolean).join(" · ")));
            const overview = description || program.description || now?.summary?.overview;
            if (overview) about.append(el("p", "", overview));
        }
        const following = (upcoming ?? (next ? [next] : []))
            .filter(slot => slot.program.startAt > schedule.now && slot.program.listing !== "none").slice(0, 2);
        if (following.length) about.append(el("h3", "", translate("home.addRow.sectionSchedule")));
        const list = el("div", "shelf-airings");
        for (const { program } of following) {
            const row = el("div", "shelf-airing-next");
            row.append(el("span", "", scheduleTime(program.startAt, schedule.timezone)), el("bdi", "", program.title));
            list.append(row);
        }
        about.append(list);
    }

    async function readSchedule(listed: LiveTVOnNowItem, signal: AbortSignal): Promise<void> {
        const { id, mode } = listed.channel;
        let item = listed;
        try {
            if (id === context.station.id) item = schedule.item(id) ?? listed;
            else {
                const page = await session.call({ ...liveTV.watched(id), signal, profileScoped: true });
                if (signal.aborted) return;
                const fresh = page.items.find(row => row.channel.id === id);
                if (!fresh || fresh.channel.unplayable) return actions.revoke(id);
                item = at(fresh, schedule.now);
            }
        } catch (error) {
            if (signal.aborted) return;
            if (lostTV(error)) return schedule.refused();
            if (error instanceof ApiError && error.status === 404) return actions.revoke(id);
        }
        describe(item);
        const program = item.now?.program;
        if (mode !== "live" || !program || program.listing === "none" || program.description) return;
        try {
            const full = await session.call({ ...liveTV.program(program.id, id), signal, profileScoped: true });
            if (!signal.aborted && schedule.now < program.endAt) describe(item, full.description);
        } catch { /* Keep the guide overview. */ }
    }

    function close(): void {
        read?.abort();
        read = undefined;
        panel.hidden = true;
        section.querySelector(".shelf-held")?.classList.remove("shelf-held");
        about.replaceChildren();
        buttons.replaceChildren();
    }

    function show(item: LiveTVOnNowItem, recent: boolean): void {
        const { channel } = item;
        const id = channel.id;
        read = new AbortController();
        const { signal } = read;
        describe(item);
        if (id !== context.station.id) {
            const watch = transportButton("channel-panel:watch", () => {
                close();
                context.select(channel);
            }, true);
            labelWithSymbol(watch, transportPlayIcon(), translate("tv.detail.watch"));
            buttons.append(watch);
        }
        let marked = channel.favorite;
        const favorite = transportButton("channel-panel:favorite", async () => {
            if (favorite.hasAttribute("aria-disabled")) return;
            favorite.setAttribute("aria-disabled", "true");
            try {
                // Leaving the panel does not take the change back (TVPlayerChannelPanel.swift:156).
                await session.call({ ...liveTV.mark("favorites", id, !marked), signal: session.authoritySignal, profileScoped: true });
                marked = !marked;
                actions.favorite(id, marked);
                label();
            } catch { /* A refused change keeps the confirmed mark. */ }
            finally { favorite.removeAttribute("aria-disabled"); }
        }, true);
        function label(): void {
            labelWithSymbol(favorite, marked ? starFillIcon() : menuIcon("star").outerHTML,
                translate(marked ? "tv.menu.removeFavorite" : "tv.menu.addFavorite"));
        }
        label();
        buttons.append(favorite);
        if (recent) {
            const remove = transportButton("channel-panel:remove", () => {
                close();
                actions.remove(id);
            }, true);
            labelWithSymbol(remove, closeIcon(), translate("tv.player.removeRecent"));
            buttons.append(remove);
        }
        document.activeElement?.classList.add("shelf-held");
        panel.hidden = false;
        buttons.querySelector("button")!.focus();
        void readSchedule(item, signal);
    }

    return {
        show, close,
        get open() { return !panel.hidden; },
        key(key: RemoteKey) {
            const choices = Array.from(buttons.querySelectorAll("button"));
            const index = choices.findIndex(button => button === document.activeElement);
            if (key === "back") {
                close();
                actions.restore();
            } else if (key === "enter") choices[index]?.click();
            else if (key === "left" || key === "right") {
                const delta = key === "left" ? -1 : 1;
                choices[index + (section.dir === "rtl" ? -delta : delta)]?.focus();
            }
        },
        destroy() { close(); panel.remove(); },
    };
}
