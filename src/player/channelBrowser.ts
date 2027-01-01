import type { Clock } from "../api/clock.ts";
import { liveTV } from "../api/liveTVOperations.ts";
import { PROGRAM_KINDS, type LiveTVChannel } from "../contracts/v2/liveTV.ts";
import { groupedCount } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { ApiError } from "../api/errors.ts";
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
type Scope = Extract<ChannelChoice, { kind: "group" | "collection" }> & { count: number };

const ROW_PITCH = 120;
const INLINE_NAMES = 10;
const icons = { search: "search", recent: "clock", favorites: "star", all: "channel-list", type: "filter",
    collections: "channel-collections", groups: "folder", hide: "xmark" };

function scopeKey(choice: ChannelChoice): string {
    if (choice.kind === "group") return "group:" + choice.name;
    if (choice.kind === "collection") return "collection:" + choice.id;
    return choice.kind;
}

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
    const margin = 44;
    if (next.offsetTop < column.scrollTop + margin) column.scrollTop = next.offsetTop - margin;
    if (next.offsetTop + next.offsetHeight + margin > column.scrollTop + column.clientHeight) {
        column.scrollTop = next.offsetTop + next.offsetHeight + margin - column.clientHeight;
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
    anchor?: string | undefined;
    select(station: LiveTVChannel): void;
    close(): void;
}

export function mountChannelBrowser(root: HTMLElement, session: NativeSession, clock: Clock, options: ChannelBrowserOptions) {
    const { schedule, base, current, history, tip, choice, select, close } = options;
    let { complete } = options;
    const drawer = el("div", "channel-drawer");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-label", translate("tv.player.channels"));
    const rail = el("div", "channel-rail");
    rail.setAttribute("aria-hidden", "true");
    const head = el("h1", "");
    const count = el("span", "channel-count");
    const label = el("span", "channel-scope-name");
    const input = el("input", "live-search-input");
    input.placeholder = translate("search.title");
    input.setAttribute("aria-label", input.placeholder);
    input.dataset.focus = "browser:search-input";
    head.append(label, count, input);
    const type = el("div", "channel-type");
    const typeName = el("span", "");
    type.append(menuIcon("filter"), typeName);
    const list = el("div", "channel-stations");
    const space = el("div", "channel-space");
    list.append(space);
    const explanation = el("div", "channel-explanation");
    explanation.setAttribute("role", "status");
    const message = el("button", "channel-result");
    const result = el("div", "channel-state");
    result.append(explanation, message);
    const menu = el("div", "channel-menu");
    menu.hidden = true;
    const hint = el("div", "channel-tip", translate("tv.player.holdTip"));
    hint.hidden = !tip;
    const preview = channelPreview(session, clock, schedule, current, base, select);
    drawer.append(rail, head, type, list, result, menu, preview.column);
    root.append(drawer, preview.preview, hint);
    const pages = new ChannelPages(session, clock, schedule, history, paint);
    let menuRead = new AbortController();
    const mounted = new Map<string, ReturnType<typeof stationRow> & { station: LiveTVChannel }>();
    let index = -1;
    let pane: Menu | undefined;
    let groups: Scope[] = [];
    let moreGroups: string | undefined;
    const groupCursors = new Set<string>();
    /** One fresh start for an expired cursor, until a later page answers. */
    let groupsRestarted = false;
    let collections: Scope[] = [];
    let scopeIndex = 0;
    let drawn: string | undefined;
    let favorites = current.favorite || !!complete?.some(item => item.favorite);
    let recent = history.ids.includes(current.id) && !current.unplayable || !!complete?.some(item => !item.unplayable && history.ids.includes(item.id));
    const asked = new Set<string>();

    function choose(next: ChannelChoice, delay = 0, around?: string): void {
        pane = undefined;
        menu.hidden = true;
        index = -1;
        const search = next.kind === "search";
        input.hidden = !search;
        label.hidden = count.hidden = search;
        head.classList.toggle("searching", search);
        type.hidden = !next.programKind;
        typeName.textContent = next.programKind ? kindName(next.programKind) : "";
        if (search && (document.activeElement !== input || pages.choice.kind !== "search")) input.value = next.text;
        pages.choose(next, around, complete, delay);
        drawRail();
    }

    function clearFilter(next: ChannelChoice): void {
        // An existing search or scope still reads its first page. Prefer the playing row if it is there.
        choose(next, 0, next.kind === "all" ? current.id : undefined);
        if (next.kind !== "all") pages.anchor = current.id;
    }

    input.oninput = () => {
        const text = terms(input.value);
        if (pages.choice.kind === "search" && pages.choice.text === text) return;
        choose({ kind: "search", text, programKind: pages.choice.programKind }, 250, text ? undefined : current.id);
    };

    function drawRail(): void {
        const choice = pages.choice;
        drawn = scopeKey(choice);
        rail.replaceChildren();
        function icon(key: keyof typeof icons, selected: boolean): void {
            const entry = el("div", "channel-rail-icon");
            if (selected) entry.setAttribute("aria-current", "true");
            entry.append(menuIcon(icons[key]));
            rail.append(entry);
        }
        icon("search", choice.kind === "search");
        if (recent) icon("recent", choice.kind === "recent");
        if (favorites) icon("favorites", choice.kind === "favorites");
        icon("all", choice.kind === "all");
        icon("type", !!choice.programKind);
        if (collections.length) {
            rail.append(el("hr", ""));
            icon("collections", choice.kind === "collection");
        }
        if (groups.length) {
            rail.append(el("hr", ""));
            icon("groups", choice.kind === "group");
        }
    }

    function showMenu(open: Menu, focus?: string, position?: number): void {
        pane = open;
        menu.hidden = false;
        menu.classList.toggle("channel-picker", open !== "main");
        menu.replaceChildren();
        const active = pages.choice;
        const programKind = active.programKind;
        const selected = scopeKey(active);
        const add = (id: string, title: string, action: () => void, icon?: keyof typeof icons) => {
            const button = el("button", "live-option");
            button.dataset.focus = "browser:" + id;
            if (icon) button.append(menuIcon(icons[icon]));
            button.append(el("bdi", "", title));
            if (open === "type" ? id === (programKind ?? "any") : id === selected) {
                button.setAttribute("aria-current", "true");
                if (open === "type") button.append(menuIcon("checkmark"));
            }
            button.onclick = action;
            menu.append(button);
            return button;
        };
        const nameRow = (entry: Scope) => {
            const button = add(scopeKey(entry), entry.name, () => choose({ ...entry, programKind }));
            if (open !== "main") button.append(el("span", "", groupedCount(entry.count)));
        };
        function section(key: "groups" | "collections", entries: Scope[]): void {
            if (!entries.length) return;
            menu.append(el("hr", ""), el("h2", "", translate(key === "groups" ? "tv.player.groups" : "tv.collections.title")));
            if (entries.length <= INLINE_NAMES && !(key === "groups" && moreGroups)) return entries.forEach(nameRow);
            const current = entries.find(entry => scopeKey(entry) === selected);
            if (current) nameRow(current);
            const button = add(key, translate(key === "groups" ? "tv.player.allGroups" : "tv.player.allCollections"), () => showMenu(key));
            if (key !== "groups" || !moreGroups) button.append(el("span", "", groupedCount(entries.length)));
            button.append(menuIcon("chevron-right"));
        }
        if (open === "type") {
            menu.append(el("h1", "", translate("web.tv.typeFilter.label")));
            add("any", translate("web.tv.typeFilter.all"), () => clearFilter({ ...active, programKind: undefined }));
            for (const kind of PROGRAM_KINDS) add(kind, kindName(kind), () => choose({ ...active, programKind: kind }));
            focus ??= programKind ?? "any";
        } else if (open === "collections" || open === "groups") {
            const entries = open === "groups" ? groups : collections;
            const heading = el("h1", "", translate(open === "groups" ? "tv.player.allGroups" : "tv.player.allCollections"));
            if (open !== "groups" || !moreGroups) heading.append(el("span", "channel-count", groupedCount(entries.length)));
            menu.append(heading);
            scopeIndex = position ?? Math.max(0, entries.findIndex(item => scopeKey(item) === selected));
            focus = scopeKey(entries[scopeIndex]!);
            entries.slice(Math.max(0, scopeIndex - 12), scopeIndex + 13).forEach(nameRow);
            if (open === "groups" && moreGroups && groups.length - scopeIndex <= 6) void readGroups(moreGroups);
        } else {
            add("search", translate("search.title"), () => {
                input.hidden = false;
                input.focus({ preventScroll: true });
                choose({ kind: "search", text: active.kind === "search" ? active.text : "", programKind }, 0, current.id);
            }, "search");
            if (recent) add("recent", translate("setup.recent"), () => choose({ kind: "recent", programKind }), "recent");
            if (favorites) add("favorites", translate("tv.guide.favorites"), () => choose({ kind: "favorites", programKind }), "favorites");
            add("all", translate("tv.player.allChannels"), () => clearFilter({ kind: "all", programKind }), "all");
            const kinds = add("type", translate("web.tv.typeFilter.label"), () => showMenu("type"), "type");
            if (programKind) kinds.append(el("span", "", kindName(programKind)));
            kinds.append(menuIcon("chevron-right"));
            section("collections", collections);
            section("groups", groups);
            if (!hint.hidden) {
                menu.append(el("hr", ""));
                add("hide", translate("tv.player.hideTips"), () => {
                    history.hideTip();
                    hint.hidden = true;
                    returnToList();
                }, "hide");
            }
            focus ??= selected;
        }
        const buttons = Array.from(menu.querySelectorAll("button"));
        const target = buttons.find(button => button.dataset.focus === "browser:" + focus) ?? buttons[0];
        target?.focus({ preventScroll: true });
        if (target) menu.scrollTop = target.offsetTop - menu.clientHeight / 2;
    }

    function redrawMenu(): void {
        drawRail();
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
        if (pane === "main" && !recent && history.ids.length) {
            request("recent", () => history.list(session, schedule, signal), items => {
                recent = items.length > 0;
                if (!recent) asked.delete("recent");
            });
        }
        if (pane === "main" && !complete) {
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
            if (cursor) groupsRestarted = false;
            const next = page.page?.nextCursor;
            if (next && !groupCursors.has(next)) {
                groupCursors.add(next);
                if (found.size === groups.length) return void readGroups(next);
                moreGroups = next;
            }
            groups = [...found.values()];
            if (pane === "groups") {
                drawRail();
                showMenu(groups.length ? "groups" : "main", undefined, Math.min(scopeIndex, groups.length - 1));
            } else redrawMenu();
        } catch (error) {
            if (signal.aborted) return;
            if (cursor && !groupsRestarted && error instanceof ApiError && error.problemId === "invalid_cursor") {
                groups = [];
                groupCursors.clear();
                groupsRestarted = true;
                return void readGroups();
            }
            moreGroups = cursor;
            if (!groups.length) asked.delete("groups");
            if (lostTV(error)) schedule.refused();
        }
    }

    // Keep a screen of rows on each side. A prepend changes the row's offset and scroll by the same amount.
    function paint(delta = 0): void {
        const { stations, state, choice } = pages;
        label.textContent = scopeName(choice);
        // A collection that is gone falls back to every channel.
        if (drawn !== scopeKey(choice)) drawRail();
        const total = pages.count;
        count.textContent = total === undefined ? "" : groupedCount(total);
        const previous = index;
        const focused = stations.findIndex(station => station.id === pages.anchor);
        index = stations.length ? Math.max(0, focused) : -1;
        const station = stations[index];
        if (focused < 0) preview.column.hidden = true;
        const atList = !pane && preview.column.hidden && document.activeElement !== input;
        result.hidden = !!station && state.phase !== "failed";
        list.hidden = !station;
        explanation.textContent = station || state.phase === "loading" ? ""
            : translate(state.phase === "failed" ? "tv.onNow.loadFailed" : choice.programKind ? "web.tv.typeFilter.empty.title"
                : choice.kind === "all" ? "tv.guide.empty.title" : "search.empty");
        if (!result.hidden) {
            const failed = state.phase === "failed";
            const loading = state.phase === "loading";
            message.dataset.focus = "browser:" + (failed ? "retry" : loading ? "loading" : "clear");
            message.textContent = translate(failed ? "common.retry" : loading ? "tv.onNow.loading"
                : choice.programKind ? "web.tv.typeFilter.all" : "tv.player.allChannels");
            message.onclick = () => {
                if (failed) pages.retry();
                else if (!loading) clearFilter(choice.programKind ? { ...choice, programKind: undefined } : { kind: "all" });
            };
            result.classList.toggle("channel-retry-edge", !!station);
            message.classList.toggle("channel-clear-type", !!choice.programKind && !failed && !loading);
        }
        const near = stations.slice(Math.max(0, index - 9), index + 10);
        const kept = new Set(near.map(item => item.id));
        for (const [id, row] of mounted) if (!kept.has(id)) {
            row.button.remove();
            mounted.delete(id);
        }
        space.style.height = Math.max(0, stations.length * ROW_PITCH - 4) + "px";
        const now = schedule.now;
        for (const [i, item] of near.entries()) {
            let entry = mounted.get(item.id);
            if (entry && entry.station !== item && JSON.stringify(entry.station) !== JSON.stringify(item)) {
                entry.button.remove();
                entry = undefined;
            }
            if (!entry) {
                entry = { ...stationRow(item, current, base, select), station: item };
                mounted.set(item.id, entry);
                space.append(entry.button);
            }
            entry.button.style.top = (Math.max(0, index - 9) + i) * ROW_PITCH + "px";
            const row = pages.rows.get(item.id);
            entry.update(row?.now, now, !!row?.next && row.next.program.listing !== "none", schedule.timezone);
        }
        pages.anchor = station?.id ?? pages.anchor;
        const resting = station && document.activeElement !== input ? station : current;
        preview.rest(resting, pages.rows.get(resting.id) ?? schedule.item(resting.id));
        if (!station) {
            if (atList) message.focus();
            return;
        }
        const button = mounted.get(station.id)!.button;
        // A minute tick must not take focus off Retry at the end of the list.
        if (atList && (result.hidden || document.activeElement !== message)) button.focus({ preventScroll: true });
        const top = button.offsetTop;
        if (previous < 0) {
            list.scrollTop = top - (list.clientHeight - button.offsetHeight) / 2;
        }
        else if (!delta && focused >= 0) list.scrollTop += (index - previous) * ROW_PITCH;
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
            if (key === "down" || key === "ime_done") {
                input.blur();
                paint();
            }
        } else if (document.activeElement === message && pages.stations.length) {
            if (delta < 0 && !input.hidden && pages.state.phase === "failed" && pages.state.read.edge === "before") input.focus();
            else if (delta) {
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

    choose(choice, 0, options.anchor ?? current.id);
    readMenu();
    return {
        key,
        refresh() {
            complete = undefined;
            menuRead.abort();
            menuRead = new AbortController();
            asked.clear();
            groups = [];
            groupCursors.clear();
            groupsRestarted = false;
            moreGroups = undefined;
            collections = [];
            favorites = false;
            recent = history.ids.includes(current.id) && !current.unplayable;
            drawRail();
            if (pane) showMenu("main");
            readMenu();
            preview.refresh();
            if (pages.choice.kind === "recent") pages.choose(pages.choice, pages.anchor);
            else pages.refresh();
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
