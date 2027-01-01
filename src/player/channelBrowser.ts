import type { Clock } from "../api/clock.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import { PROGRAM_KINDS, type LiveTVChannel } from "../contracts/v2/liveTV.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { terms } from "../ui/liveTVGuide.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import { kindName } from "../ui/liveTVView.ts";
import { menuIcon } from "../ui/navigationIcon.ts";
import { el } from "../ui/screen.ts";
import type { ChannelHistory } from "./channelHistory.ts";
import { ChannelPages, lostTV, type ChannelChoice } from "./channelPages.ts";
import { stationRow } from "./channelPresentation.ts";
import { channelPreview } from "./channelPreview.ts";

type Menu = "main" | "type" | "collections" | "groups";
type Scope = Extract<ChannelChoice, { kind: "group" | "collection" }>;

function scopeName(choice: ChannelChoice): string {
    switch (choice.kind) {
        case "search": return translate("search.title");
        case "recent": return translate("setup.recent");
        case "favorites": return translate("tv.guide.favorites");
        case "all": return translate("tv.player.allChannels");
        default: return choice.name;
    }
}

function vertical(column: HTMLElement, delta: number): void {
    const buttons = Array.from(column.querySelectorAll("button"));
    const index = buttons.findIndex(button => button === document.activeElement);
    const next = buttons[index + delta];
    if (!next) return;
    next.focus({ preventScroll: true });
    if (next.offsetTop < column.scrollTop) column.scrollTop = next.offsetTop;
    if (next.offsetTop + next.offsetHeight > column.scrollTop + column.clientHeight) {
        column.scrollTop = next.offsetTop + next.offsetHeight - column.clientHeight;
    }
}

interface ChannelBrowserOptions {
    schedule: OnNow;
    base: string;
    current: LiveTVChannel;
    complete: readonly LiveTVChannel[] | undefined;
    history: ChannelHistory;
    tip: boolean;
    choice: ChannelChoice;
    select(station: LiveTVChannel): void;
    close(): void;
}

export function mountChannelBrowser(root: HTMLElement, session: NativeSession, clock: Clock, options: ChannelBrowserOptions) {
    const { schedule, base, current, history, tip, choice, select, close } = options;
    let { complete } = options;
    const drawer = el("div", "channel-drawer");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-label", translate("tv.player.channels"));
    const head = el("h1", "");
    const label = el("span", "channel-scope-name");
    const input = el("input", "live-search-input");
    input.placeholder = translate("search.title");
    input.setAttribute("aria-label", input.placeholder);
    input.dataset.focus = "browser:search-input";
    const type = el("span", "channel-type");
    head.append(menuIcon("filter"), label, input, type, menuIcon("chevron-right"));
    const list = el("div", "channel-stations");
    const space = el("div", "channel-space");
    list.append(space);
    const explanation = el("div", "channel-explanation");
    explanation.setAttribute("role", "status");
    const message = el("button", "live-option channel-result");
    const menu = el("div", "channel-menu");
    menu.hidden = true;
    const hint = el("div", "channel-tip", translate("tv.player.holdTip"));
    hint.hidden = !tip;
    const preview = channelPreview(session, clock, schedule, current, select);
    drawer.append(head, list, explanation, message, menu, preview.column);
    root.append(drawer, preview.preview, hint);
    const pages = new ChannelPages(session, clock, schedule, history, paint);
    let menuRead = new AbortController();
    const mounted = new Map<string, ReturnType<typeof stationRow>>();
    let index = -1;
    let pane: Menu | undefined;
    let groups: Scope[] = [];
    let moreGroups: string | undefined;
    const groupCursors = new Set<string>();
    let collections: Scope[] = [];
    let scopeIndex = 0;
    let favorites = !!complete?.some(item => item.favorite);
    let recent = !!complete?.some(item => !item.unplayable && history.ids.includes(item.id));
    const asked = new Set<string>();

    function choose(next: ChannelChoice, delay = 0, around?: string): void {
        pane = undefined;
        menu.hidden = true;
        index = -1;
        const search = next.kind === "search";
        input.hidden = !search;
        label.hidden = search;
        type.textContent = next.programKind ? kindName(next.programKind) : "";
        if (search && document.activeElement !== input) input.value = next.text;
        pages.choose(next, around, complete, delay);
    }

    input.oninput = () => {
        const text = terms(input.value);
        if (pages.choice.kind === "search" && pages.choice.text === text) return;
        choose({ kind: "search", text, programKind: pages.choice.programKind }, 250);
    };

    function showMenu(open: Menu, focus?: string, position?: number): void {
        pane = open;
        menu.hidden = false;
        menu.replaceChildren();
        const active = pages.choice;
        const programKind = active.programKind;
        const add = (id: string, title: string, action: () => void, icon?: string) => {
            const button = el("button", "live-option");
            button.dataset.focus = "browser:" + id;
            if (icon) button.append(menuIcon(icon));
            button.append(el("bdi", "", title));
            button.onclick = action;
            menu.append(button);
        };
        if (open === "type") {
            add("any", translate("web.tv.typeFilter.all"), () => choose({ ...active, programKind: undefined }));
            for (const kind of PROGRAM_KINDS) add(kind, kindName(kind), () => choose({ ...active, programKind: kind }));
            focus ??= programKind ?? "any";
        } else if (open === "collections" || open === "groups") {
            const entries = open === "groups" ? groups : collections;
            const id = (item: Scope) => item.kind === "group" ? item.name : item.id;
            const selected = active.kind === "group" || active.kind === "collection" ? id(active) : undefined;
            scopeIndex = position ?? Math.max(0, entries.findIndex(item => id(item) === selected));
            focus = id(entries[scopeIndex]!);
            for (const entry of entries.slice(Math.max(0, scopeIndex - 12), scopeIndex + 13)) {
                add(id(entry), entry.name, () => choose({ ...entry, programKind }));
            }
            if (open === "groups" && moreGroups && groups.length - scopeIndex <= 6) void readGroups(moreGroups);
        } else {
            add("search", translate("search.title"), () => {
                choose({ kind: "search", text: active.kind === "search" ? active.text : "", programKind });
                input.focus();
            }, "search");
            if (recent) {
                add("recent", translate("setup.recent"), () => choose({ kind: "recent", programKind }), "clock");
            }
            if (favorites) add("favorites", translate("tv.guide.favorites"), () => choose({ kind: "favorites", programKind }), "star");
            add("all", translate("tv.player.allChannels"), () => choose({ kind: "all", programKind }), "guide");
            add("type", translate("web.tv.typeFilter.label"), () => showMenu("type"), "filter");
            if (collections.length) add("collections", translate("tv.collections.title"), () => showMenu("collections"), "Collections");
            if (groups.length) add("groups", translate("tv.player.groups"), () => showMenu("groups"), "Browse");
            if (!hint.hidden) add("hide", translate("tv.player.hideTips"), () => {
                history.hideTip();
                hint.hidden = true;
                returnToList();
            });
            focus ??= active.kind === "group" ? "groups" : active.kind === "collection" ? "collections" : active.kind;
        }
        const buttons = Array.from(menu.querySelectorAll("button"));
        const target = buttons.find(button => button.dataset.focus === "browser:" + focus) ?? buttons[0];
        target?.focus({ preventScroll: true });
        if (target) menu.scrollTop = target.offsetTop - menu.clientHeight / 2;
    }

    function redrawMenu(): void {
        if (pane === "main") showMenu("main", (document.activeElement as HTMLElement | null)?.dataset.focus?.slice(8));
    }

    function readMenu(): void {
        const { signal } = menuRead;
        function request<T>(key: string, load: () => Promise<T>, apply: (value: T) => void): void {
            if (asked.has(key)) return;
            asked.add(key);
            void load().then(value => {
                if (signal.aborted) return;
                apply(value);
                redrawMenu();
            }, error => {
                if (signal.aborted) return;
                asked.delete(key);
                if (lostTV(error)) schedule.refused();
            });
        }
        if (!recent && history.ids.length) {
            request("recent", () => history.list(session, schedule, signal), items => {
                recent = items.length > 0;
                if (!recent) asked.delete("recent");
            });
        }
        if (!complete) {
            request("favorites", () => session.call({ ...liveTV.onNow(undefined, { favorites_only: true }, 1), signal, profileScoped: true }),
                page => { favorites = page.items.length > 0; });
        }
        request("collections", () => session.call({ ...liveTV.collections(), signal, profileScoped: true }), page => {
            collections = page.items.filter(item => !item.hidden && item.count > 0).map(item => ({ ...item, kind: "collection" }));
        });
        if (!asked.has("groups")) void readGroups(moreGroups);
    }

    async function readGroups(cursor?: string): Promise<void> {
        const { signal } = menuRead;
        asked.add("groups");
        moreGroups = undefined;
        try {
            const page = await session.call({ ...liveTV.groups(cursor), signal, profileScoped: true });
            if (signal.aborted) return;
            const found = new Map(groups.map(group => [group.name.toLowerCase(), group]));
            for (const group of page.items) if (group.count > 0) found.set(group.name.toLowerCase(), { ...group, kind: "group" });
            const next = page.page?.nextCursor;
            if (next && !groupCursors.has(next)) {
                groupCursors.add(next);
                if (found.size === groups.length) return void readGroups(next);
                moreGroups = next;
            }
            groups = [...found.values()];
            if (pane === "groups") showMenu("groups", undefined, scopeIndex);
            else redrawMenu();
        } catch (error) {
            if (signal.aborted) return;
            moreGroups = cursor;
            if (!groups.length) asked.delete("groups");
            if (lostTV(error)) schedule.refused();
        }
    }

    // Keep a screen of rows on each side. A prepend changes the row's offset and scroll by the same amount.
    function paint(delta = 0): void {
        const { stations, state, choice } = pages;
        label.textContent = scopeName(choice);
        const previous = index;
        const focused = stations.findIndex(station => station.id === pages.anchor);
        index = stations.length ? Math.max(0, focused) : -1;
        const station = stations[index];
        if (focused < 0) preview.column.hidden = true;
        const atList = !pane && preview.column.hidden && document.activeElement !== input;
        message.hidden = !!station && state.phase !== "failed";
        explanation.textContent = station || state.phase === "loading" ? ""
            : translate(state.phase === "failed" ? "tv.onNow.loadFailed" : choice.programKind ? "web.tv.typeFilter.empty.title"
                : choice.kind === "search" ? "search.empty" : "tv.guide.empty.title");
        if (!message.hidden) {
            const failed = state.phase === "failed";
            const loading = state.phase === "loading";
            message.dataset.focus = "browser:" + (failed ? "retry" : loading ? "loading" : "clear");
            message.textContent = translate(failed ? "common.retry" : loading ? "tv.onNow.loading"
                : choice.programKind ? "web.tv.typeFilter.all" : "tv.player.allChannels");
            message.onclick = () => {
                if (failed) pages.retry();
                else if (!loading) choose(choice.programKind ? { ...choice, programKind: undefined } : { kind: "all" });
            };
            message.classList.toggle("channel-retry-edge", !!station);
        }
        const near = stations.slice(Math.max(0, index - 9), index + 10);
        const kept = new Set(near.map(item => item.id));
        for (const [id, row] of mounted) if (!kept.has(id)) {
            row.button.remove();
            mounted.delete(id);
        }
        const height = 121;
        space.style.height = Math.max(0, stations.length * height - 4) + "px";
        const now = schedule.now;
        for (const [i, item] of near.entries()) {
            let entry = mounted.get(item.id);
            if (!entry) {
                entry = stationRow(item, current, base, select);
                mounted.set(item.id, entry);
                space.append(entry.button);
            }
            entry.button.style.top = (Math.max(0, index - 9) + i) * height + "px";
            entry.update(pages.rows.get(item.id)?.now, now);
        }
        pages.anchor = station?.id ?? pages.anchor;
        preview.rest(station, station && pages.rows.get(station.id));
        if (!station) {
            if (atList) message.focus();
            return;
        }
        const button = mounted.get(station.id)!.button;
        // A minute tick must not take focus off Retry at the end of the list.
        if (atList && (message.hidden || document.activeElement !== message)) button.focus({ preventScroll: true });
        const top = button.offsetTop;
        if (previous < 0) list.scrollTop = top - list.clientHeight / 2;
        else if (!delta && focused >= 0) list.scrollTop += (index - previous) * height;
        else if (top < list.scrollTop + 90) list.scrollTop = top - 90;
        else if (top + button.offsetHeight > list.scrollTop + list.clientHeight - 90) {
            list.scrollTop = top + button.offsetHeight - list.clientHeight + 90;
        }
    }

    function returnToList(): void {
        pane = undefined;
        menu.hidden = true;
        preview.column.hidden = true;
        paint();
    }

    function key(key: RemoteKey): void {
        const delta = key === "up" ? -1 : key === "down" ? 1 : 0;
        if (pane) {
            if (delta && (pane === "groups" || pane === "collections")) {
                const entries = pane === "groups" ? groups : collections;
                if (entries[scopeIndex + delta]) showMenu(pane, undefined, scopeIndex + delta);
            } else if (delta) vertical(menu, delta);
            else if (key === "right") returnToList();
            else if (key === "back" || key === "left") {
                if (pane !== "main") showMenu("main", pane);
                else returnToList();
            }
        } else if (!preview.column.hidden) {
            if (key === "left" || key === "back") returnToList();
            else if (delta) vertical(preview.column, delta);
        } else if (key === "back" || key === "ime_cancel") close();
        else if (key === "left") {
            showMenu("main");
            readMenu();
        } else if (document.activeElement === input) {
            if (key === "down" || key === "ime_done" || key === "enter") {
                input.blur();
                paint();
            }
        } else if (document.activeElement === message && pages.stations.length) {
            if (delta) {
                message.blur();
                paint();
            }
        } else if (key === "right" && pages.stations.length) preview.open();
        else if (delta) {
            const next = pages.stations[index + delta];
            if (next) {
                pages.anchor = next.id;
                paint(delta);
                pages.near(index, delta);
            } else if (pages.state.phase === "failed" && pages.state.read.edge === (delta < 0 ? "before" : "after")) message.focus();
            else if (delta < 0 && !input.hidden) input.focus();
            else pages.near(index, delta);
        }
    }

    choose(choice, 0, current.id);
    return {
        key,
        refresh() {
            complete = undefined;
            menuRead.abort();
            menuRead = new AbortController();
            asked.clear();
            groups = [];
            groupCursors.clear();
            moreGroups = undefined;
            collections = [];
            recent = favorites = false;
            if (pane) {
                showMenu("main");
                readMenu();
            }
            if (pages.choice.kind === "recent") pages.choose(pages.choice, pages.anchor);
            else {
                preview.refresh();
                pages.refresh();
            }
        },
        get choice() { return pages.choice; },
        destroy() {
            menuRead.abort();
            pages.stop();
            preview.stop();
            drawer.remove();
            hint.remove();
            preview.preview.remove();
        },
    };
}
