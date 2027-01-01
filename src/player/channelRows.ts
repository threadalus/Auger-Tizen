import { liveTV } from "../api/liveTVOperations.ts";
import type { LiveTVOnNowItem } from "../contracts/v2/liveTV.ts";
import { isolated } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import { physicalKey } from "../ui/keys.ts";
import { tvListing, type Filter } from "../ui/liveTVBrowse.ts";
import { at } from "../ui/liveTVOnNow.ts";
import { stationLogo, updateClock } from "../ui/liveTVView.ts";
import { el } from "../ui/screen.ts";
import { heldSelect, isFreshSelect, swallowSelect } from "../ui/selectRelease.ts";
import { lostTV } from "./channelPages.ts";
import { channelTitle, mountChannelPanel } from "./channelPanel.ts";
import type { ChannelPresentation } from "./channelPresentation.ts";
import { transportChannelsIcon } from "./playerIcons.ts";
import type { ShelfRow } from "./playerShelf.ts";
import { shelfName } from "./shelfName.ts";

type Scope = Extract<Filter, { kind: "group" | "collection" }>;

async function neighbours({ session, schedule, station }: ChannelPresentation, signal: AbortSignal) {
    const current = schedule.item(station.id)?.channel ?? station;
    let scope: Scope;
    if (current.group) scope = { kind: "group", name: current.group };
    else {
        const page = await session.call({ ...liveTV.collections(false), profileScoped: true, signal });
        const collection = page.items.find(item => !item.hidden && item.channelIds.includes(station.id));
        if (!collection || signal.aborted) return;
        scope = { kind: "collection", name: collection.name, id: collection.id };
    }
    const page = await schedule.channelPage(tvListing(scope, ""), signal, undefined, station.id);
    const index = page.items.findIndex(item => item.channel.id === station.id);
    if (index < 0) return;
    const first = Math.max(0, index - 10);
    const items = page.items.slice(first, index + 11).filter(item => !item.channel.unplayable);
    if (items.length > 1) return { scope, items, earlier: first + (page.offset ?? 0) > 0 };
}

function row(): ShelfRow {
    return { element: el("div", "shelf-strip"), label: "", cards: [] };
}

export function mountChannelRows(section: HTMLElement, context: ChannelPresentation, dismiss: () => void, refresh: () => void) {
    const { session, schedule, history, station, clock } = context;
    const recent = row();
    const more = row();
    const rows = [recent, more];
    let saved: LiveTVOnNowItem[] = [];
    let nearby: Awaited<ReturnType<typeof neighbours>>;
    let pending: AbortController | undefined;
    const marks = new Map<string, boolean>();
    let cancelHold: (() => void) | undefined;
    /** The guide changed and is being read again, so nothing may be shown from before. */
    let stale = false;
    let shown = false;
    let reloadAt = 0;

    const panel = mountChannelPanel(section, context, {
        restore: refresh,
        remove(id) {
            history.remove(id);
            saved = saved.filter(item => item.channel.id !== id);
            draw();
            void load();
        },
        revoke(id) {
            panel.close();
            history.forget(id);
            saved = saved.filter(item => item.channel.id !== id);
            if (nearby) nearby.items = nearby.items.filter(item => item.channel.id !== id);
            draw();
        },
        favorite(id, favorite) {
            marks.set(id, favorite);
            history.mark(id, favorite);
            schedule.favorite(id, favorite);
            draw();
        },
    });

    function buttonFor(id: string): HTMLButtonElement {
        const button = el("button", "shelf-card shelf-channel");
        button.type = "button";
        button.tabIndex = -1;
        button.dataset.focus = id;
        return button;
    }

    function card(item: LiveTVOnNowItem, isRecent: boolean) {
        const { channel } = item;
        const watching = channel.id === station.id;
        const button = buttonFor((isRecent ? "recent:" : "more:") + channel.id);
        button.setAttribute("aria-current", String(watching));
        const stationLine = el("span", "shelf-station");
        const label = el("span", "shelf-station-label");
        const heading = el("span", "shelf-station-name");
        heading.append(shelfName(channel.name));
        if (channel.favorite) {
            const star = el("span", "live-tv-star");
            star.setAttribute("aria-label", translate("tv.guide.favorites"));
            heading.append(star);
        }
        label.append(heading);
        if (channel.number) label.append(el("bdi", "shelf-channel-number", channel.number));
        stationLine.append(stationLogo(channel, context.base, button), label);
        const title = shelfName();
        const track = el("span", "channel-progress");
        const progress = el("span", "live-tv-progress");
        const remaining = el("span", "shelf-channel-time");
        track.append(progress);
        button.append(stationLine, title, track, remaining);

        function tick() {
            const slot = at(item, schedule.now);
            const program = slot.now?.program;
            const text = channelTitle(slot);
            if (title.firstChild!.textContent !== text) title.firstChild!.textContent = text;
            track.hidden = !program || program.listing === "none";
            if (watching) remaining.textContent = translate("tv.player.watching");
            else if (track.hidden) remaining.textContent = "";
            if (program && !track.hidden) updateClock(program, schedule.now, progress, watching ? undefined : remaining);
        }

        button.onclick = () => watching ? dismiss() : context.select(channel);
        button.onkeydown = event => {
            if (physicalKey(event) !== "enter" || !isFreshSelect()) return;
            cancelHold?.();
            cancelHold = clock.schedule(() => {
                if (heldSelect()?.element !== button || document.activeElement !== button) return;
                swallowSelect();
                panel.show(at(item, schedule.now), isRecent);
            }, 500);
        };
        button.onblur = button.onkeyup = () => cancelHold?.();
        tick();
        return { button, tick };
    }

    function listCard(scope: Scope, anchor: string, side: string) {
        const button = buttonFor("more-list:" + side);
        button.classList.add("shelf-channel-list");
        const icon = el("span", "");
        icon.innerHTML = transportChannelsIcon();
        button.append(icon, el("span", "", translate("tv.player.allChannels")), el("bdi", "", scope.name));
        button.onclick = () => {
            dismiss();
            context.browse(scope, anchor);
        };
        return { button };
    }

    // A star set while a read was out outlives its older answer.
    function marked(item: LiveTVOnNowItem): LiveTVOnNowItem {
        const favorite = marks.get(item.channel.id);
        return favorite === undefined ? item : { ...item, channel: { ...item.channel, favorite } };
    }

    let cards: ReturnType<typeof card>[] = [];
    let redraw = false;
    function draw() {
        redraw = false;
        saved = saved.map(marked);
        if (nearby) nearby.items = nearby.items.map(marked);
        recent.label = translate("tv.player.recentChannels");
        const previous = saved.map(item => card(item, true));
        recent.cards = previous;
        const adjacent = nearby && nearby.items.length > 1 ? nearby.items.map(item => card(item, false)) : [];
        cards = [...previous, ...adjacent];
        const choices: ShelfRow["cards"][number][] = [...adjacent];
        if (nearby && adjacent.length) {
            const { scope, items, earlier } = nearby;
            more.label = translate("tv.player.moreIn", { name: isolated(scope.name) });
            if (earlier) choices.unshift(listCard(scope, items[0]!.channel.id, "before"));
            choices.push(listCard(scope, items[items.length - 1]!.channel.id, "after"));
            more.start = Math.max(0, choices.findIndex(choice => choice.button.getAttribute("aria-current") === "true"));
        }
        more.cards = choices;
        for (const entry of rows) entry.element.replaceChildren(...entry.cards.map(item => item.button));
        if (shown) refresh();
    }

    // LiveTVPlayerRows.swift:120-147. What a failed read leaves out stays as it was, and is asked for again soon.
    async function load() {
        pending?.abort();
        pending = new AbortController();
        const { signal } = pending;
        reloadAt = schedule.now + 15000;
        marks.clear();
        let whole = true;
        const failed = (error: unknown): void => {
            whole = false;
            if (!signal.aborted && lostTV(error)) schedule.refused();
        };
        const [previous, group] = await Promise.all([
            history.read(session, schedule, signal, station.id, 7).catch(error => void failed(error)),
            neighbours(context, signal).catch(error => {
                failed(error);
                return nearby;
            }),
        ]);
        if (signal.aborted || session.authoritySignal.aborted) return;
        if (previous && (previous.whole || previous.items.length)) saved = previous.items;
        nearby = group;
        if (whole && previous?.whole) {
            const now = schedule.now;
            const ends = [...saved, ...group?.items ?? []].map(item => item.now?.program.endAt ?? Infinity);
            reloadAt = Math.min(now + 600000, ...ends.filter(end => end > now));
        }
        // New cards under a held Select would turn the hold into a tap.
        if (heldSelect()) redraw = true;
        else draw();
    }

    function hide() {
        shown = false;
        cancelHold?.();
        panel.close();
    }

    context.onGuideChange(ready => {
        if (ready) {
            stale = false;
            if (shown) void load();
        } else if (pending) {
            pending.abort();
            pending = undefined;
            stale = true;
            panel.close();
            saved = [];
            nearby = undefined;
            draw();
        }
    });

    return {
        rows, panel, hide,
        update() {
            shown = true;
            if (redraw && !heldSelect()) draw();
            if (!stale && (!pending || schedule.now >= reloadAt && !panel.open)) void load();
            for (const card of cards) card.tick();
        },
        destroy() {
            hide();
            pending?.abort();
            context.onGuideChange(undefined);
            panel.destroy();
        },
    };
}
