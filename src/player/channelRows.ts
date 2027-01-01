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
    let cancelHold: (() => void) | undefined;
    let dirty = false;
    let reloadAt = Infinity;

    const panel = mountChannelPanel(section, context, {
        restore: refresh,
        remove(id) {
            history.remove(id);
            saved = saved.filter(item => item.channel.id !== id);
            draw();
        },
        revoke(id) {
            panel.close();
            saved = saved.filter(item => item.channel.id !== id);
            if (nearby) nearby.items = nearby.items.filter(item => item.channel.id !== id);
            draw();
        },
        favorite(id, favorite) {
            const mark = (item: LiveTVOnNowItem) => item.channel.id === id ? { ...item, channel: { ...item.channel, favorite } } : item;
            saved = saved.map(mark);
            if (nearby) nearby.items = nearby.items.map(mark);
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

    let cards: ReturnType<typeof card>[] = [];
    function draw() {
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
        refresh();
    }

    async function load() {
        pending?.abort();
        pending = new AbortController();
        const { signal } = pending;
        const [items, group] = await Promise.all([
            history.list(session, schedule, signal, station.id),
            neighbours(context, signal).catch(() => undefined),
        ]);
        if (signal.aborted) return;
        saved = items;
        nearby = group;
        const now = schedule.now;
        const ends = [...items, ...group?.items ?? []].map(item => item.now?.program.endAt ?? Infinity);
        reloadAt = Math.min(now + 600000, ...ends.filter(end => end > now));
        draw();
    }

    function reset() {
        cancelHold?.();
        pending?.abort();
        pending = undefined;
        dirty = false;
        reloadAt = Infinity;
        panel.close();
        saved = [];
        nearby = undefined;
        cards = [];
        for (const entry of rows) {
            entry.cards = [];
            entry.element.replaceChildren();
        }
    }

    context.onGuideChange(ready => {
        if (!ready && pending && (cards.length || history.ids.some(id => id !== station.id) || reloadAt === Infinity)) {
            reset();
            dirty = true;
            refresh();
        } else if (ready && dirty) {
            dirty = false;
            void load();
        }
    });

    return {
        rows, panel, reset,
        update() {
            if (dirty) return;
            if (!pending || schedule.now >= reloadAt && !panel.open) {
                reloadAt = Infinity;
                void load();
            }
            for (const card of cards) card.tick();
        },
        destroy() {
            context.onGuideChange(undefined);
            panel.destroy();
        },
    };
}
