import { PROGRAM_KINDS, type ProgramKind, type LiveTVChannel, type LiveTVOnNowItem } from "../contracts/v2/liveTV.ts";
import { isolated } from "../i18n/direction.ts";
import { integerText } from "../i18n/numbers.ts";
import { translate } from "../i18n/translate.ts";
import { warningTriangleIcon } from "../player/playerIcons.ts";
import type { FocusItem, View, Zone } from "./browseFocus.ts";
import type { RouteHandlers } from "./browseRoutes.ts";
import { MENU_OPEN_CLASS, placePopover, popoverRowButton } from "./actionPopover.ts";
import { actionButton } from "./browseViews.ts";
import { remoteKey } from "./keys.ts";
import { emptyState } from "./libraryStates.ts";
import type { LiveBrowse, Selection } from "./liveTVBrowse.ts";
import { destination, STEP, terms } from "./liveTVGuide.ts";
import { glideToStart, guideGrid, programPanel } from "./liveTVGrid.ts";
import { scheduleStart } from "./liveTVTime.ts";
import { kindLabel, kindName, stationLogo, tile } from "./liveTVView.ts";
import { menuIcon } from "./navigationIcon.ts";
import { el } from "./screen.ts";

type Watch = (channel: LiveTVChannel) => void;

function scopeName(store: LiveBrowse): string {
    const filter = store.filter;
    const name = "name" in filter ? filter.name : translate(filter.kind === "all" ? "tv.guide.all" : "tv.guide.favorites");
    if (!filter.programKind) return name;
    return kindName(filter.programKind) + (filter.kind === "all" ? "" : " · " + name);
}

function pill(key: string, text: string, run: () => void, selected = false, icon?: string): FocusItem {
    const item = actionButton(key, "", run);
    item.element.className = "live-pill";
    item.element.setAttribute("aria-pressed", String(selected));
    if (icon) item.element.append(menuIcon(icon));
    item.element.append(el("bdi", "", text));
    return item;
}

function onNowView(store: LiveBrowse, rows: readonly LiveTVOnNowItem[], base: string, watch: Watch): View {
    const schedule = store.onNow;
    const grid = el("div", "live-tv-grid");
    grid.dataset.scrollKey = "live-on-now";
    const card = (row: LiveTVOnNowItem, index: number) => {
        const item = tile(row, schedule.now, schedule.timezone, base, () => watch(row.channel));
        item.element.addEventListener("focus", () => {
            store.place = { channel: row.channel.id, index };
            if (index > 0 && index >= items.length - 8) schedule.more();
        });
        const selection = (): Selection => {
            const slot = schedule.item(row.channel.id) ?? row;
            const program = slot.now?.program;
            return { channel: row.channel, cell: program && { start: program.startAt, end: program.endAt, program },
                slot: program?.listing === "none" ? undefined : slot.now, next: slot.next, zone: () => schedule.timezone };
        };
        return { ...item, quickAction: () => { store.place.top = grid.scrollTop; store.open({ kind: "menu", selection: selection() }); } };
    };
    const items = rows.map(card);
    const cards = items.map(item => item.element);
    grid.append(...cards);
    grid.addEventListener("focusout", event => {
        if (!grid.contains(event.relatedTarget as Node | null)) store.place.top = grid.scrollTop;
    });
    store.glide = from => {
        const top = Math.min(from.top ?? 0, cards[20]?.offsetTop ?? grid.scrollHeight);
        glideToStart(grid, top > 0, remaining => { grid.scrollTop = top * remaining; }, () => {
            grid.scrollTop = 0;
            cards[0]?.focus({ preventScroll: true });
        }, () => {
            // Down during the return enters the first card, which is still above the picture.
            if (document.activeElement === cards[0]) grid.scrollTop = 0;
        });
    };
    const entry = items[destination(rows, store.place, 0)]!.key;
    return {
        name: "live:onNow", content: [grid],
        zones: [{ id: "channels", layout: "grid", columns: 4, items }],
        focus: { zone: "channels", key: entry }, back: undefined,
        afterPlace: () => {
            grid.scrollTop = store.place.top ?? 0;
            schedule.observe(cards, (instant, shown) => {
                for (const item of items) {
                    if (!shown || shown.has(item.element.dataset.channel!)) item.tick?.(instant);
                }
            }, additions => {
                const more = additions.map((row, i) => card(row, items.length + i));
                items.push(...more);
                const elements = more.map(item => item.element);
                cards.push(...elements);
                grid.append(...elements);
                return elements;
            });
        },
    };
}

function listing(store: LiveBrowse, base: string, watch: Watch): View {
    if (store.view === "guide" && store.guide?.items.length) return guideGrid(store, store.guide, base, watch);
    const cards = store.view === "onNow" ? store.onNow.rows : [];
    if (cards.length) return onNowView(store, cards, base, watch);
    const guide = store.view === "guide";
    const empty = el("div", guide ? "live-tv-state guide" : "live-tv-state");
    empty.setAttribute("role", "status");
    const failed = store.readFailed;
    const retry = failed || store.retryReset ? actionButton("retry", translate("common.retry"), () => store.retry()) : undefined;
    const message = failed ? guide ? "tv.guide.loadFailed" : "tv.onNow.loadFailed"
        : store.checking ? "tv.search.checkingPrograms"
        : !store.loaded ? guide ? "tv.guide.loading" : "tv.onNow.loading"
        : store.filter.programKind && !store.query ? "web.tv.typeFilter.empty.title"
        : store.query || store.filter.kind === "group" ? "search.empty"
        : store.filter.kind === "favorites" ? "tv.guide.emptyFavorites.title"
        : store.filter.kind === "collection" ? "tv.guide.emptyCollection.title" : "tv.guide.empty.title";
    if (message === "web.tv.typeFilter.empty.title") {
        empty.append(emptyState("tv", translate(message), translate("web.tv.typeFilter.empty.body")));
    } else if (message === "tv.guide.emptyFavorites.title") {
        empty.append(emptyState("star", translate(message), translate("tv.guide.emptyFavorites.hint")));
    } else if (message === "tv.guide.emptyCollection.title") {
        empty.append(emptyState("square.stack.3d.up", translate(message), translate("tv.guide.emptyCollection.body")));
    } else if (message === "search.empty") {
        const text = scopeName(store) + (store.query ? " · " + isolated(store.query) : "");
        empty.append(emptyState("magnifyingglass", translate(message), text));
    } else empty.append(el("h1", "", translate(message)));
    if (retry) empty.append(retry.element);
    else if (store.loaded && !store.filtered) empty.append(el("p", "", translate("tv.guide.empty.body")));
    return { name: "live:state", content: [empty], back: undefined,
        focus: retry ? { zone: "actions", key: retry.key } : store.loaded && store.filtered ? { zone: "views", key: "clear" } : { zone: "nav", key: "live" },
        zones: retry ? [{ id: "actions", layout: "row", items: [retry] }] : [] };
}

function search(store: LiveBrowse, base: string, watch: Watch): View {
    const panel = store.panel;
    if (panel?.kind !== "search") throw new Error("Missing search");
    const close = () => store.close({ zone: "views", key: "search-live" });
    const input = panel.input ??= el("input", "live-search-input");
    input.placeholder = translate("tv.player.channels");
    input.setAttribute("aria-label", translate("search.title"));
    if (input.value !== panel.text) input.value = panel.text;
    input.dataset.focus = "live-query";
    input.oninput = () => {
        panel.text = input.value;
        store.search(panel);
        store.paint();
    };
    input.onkeydown = event => {
        const key = remoteKey(event);
        if (panel.pending && terms(panel.text) && key === "down") {
            event.preventDefault();
            event.stopPropagation();
        } else if (key === "ime_cancel") close();
        else if (key === "ime_done") event.preventDefault();
    };
    const results = el("div", "live-search");
    const header = el("div", "live-search-header");
    header.append(el("h1", "", translate("tv.title")));
    const controls: FocusItem[] = [];
    const update = (everywhere: boolean) => {
        panel.everywhere = everywhere;
        store.search(panel);
        store.paint();
    };
    if (store.filter.kind !== "all" || store.filter.programKind) controls.push(
        pill("within", scopeName(store), () => update(false), !panel.everywhere,
            !panel.everywhere ? "checkmark" : store.filter.kind === "favorites" ? "star.fill" : "filter"),
        pill("everywhere", translate("tv.guide.all"), () => update(true), panel.everywhere, panel.everywhere ? "checkmark" : "Collections"));
    if (panel.text) controls.push(pill("clear-query", translate("settings.search.clear"), () => {
        panel.text = "";
        update(panel.everywhere);
        input.focus({ preventScroll: true });
    }, false, "xmark"));
    controls.push(pill("cancel", translate("common.cancel"), close));
    header.append(...controls.map(item => item.element));
    results.append(header);
    const zones: Zone[] = [{ id: "query", layout: "row", items: [{ key: "live-query", element: input }] },
        { id: "search-controls", layout: "row", items: controls }];
    const zone = store.guide?.zone ?? (() => store.onNow.timezone);
    const matches = { channels: [] as LiveTVOnNowItem[], now: [] as LiveTVOnNowItem[], later: [] as LiveTVOnNowItem[] };
    for (const item of panel.items ?? []) {
        const match = item.channel.matched;
        const kind = match?.by === "upcoming" && match.start !== undefined && match.title ? "later" : match?.by === "program" ? "now" : "channels";
        if (matches[kind].length < 24) matches[kind].push(item);
    }
    for (const id of ["channels", "now", "later"] as const) {
        if (!matches[id].length) continue;
        const row = el("div", "browse-row live-search-row");
        row.dataset.section = id;
        const items = matches[id].map(item => {
            const { channel } = item;
            const later = channel.matched;
            if (id === "later" && later?.start !== undefined) {
                const time = later.start;
                const found = actionButton("later:" + channel.id, "", () => store.showMatch(channel, time, panel.everywhere));
                found.element.className = "live-later";
                const name = el("div", "live-tv-name");
                name.append(stationLogo(channel, base, found.element), el("bdi", "", [channel.number, channel.name].filter(Boolean).join(" ")));
                found.element.append(el("span", "", scheduleStart(time, zone, store.now)),
                    el("bdi", "live-tv-heading", later.title), name);
                return found;
            }
            const card = tile(item, store.now, zone(store.now), base, () => watch(channel));
            card.element.classList.add("live-search-card");
            return card;
        });
        if (panel.pending) for (const item of items) item.element.setAttribute("disabled", "");
        row.append(...items.map(item => item.element));
        results.append(el("h2", "", translate(id === "channels" ? "tv.player.channels" : id === "now" ? "tv.guide.onNow" : "tv.guide.later")), row);
        if (!panel.pending) zones.push({ id: "results-" + id, layout: "row", items });
    }
    if (panel.failed) {
        const retry = pill("retry-search", translate("common.retry"), () => { store.search(panel); store.paint("enter"); });
        results.append(retry.element);
        zones.push({ id: "retry-search", layout: "row", items: [retry] });
    } else if (!panel.items?.length) {
        if (panel.pending || panel.partial) results.append(el("h2", "", translate(panel.pending ? "tv.onNow.loading" : "tv.search.checkingPrograms")));
        else results.append(emptyState("magnifyingglass", translate("search.empty")));
    }
    const apply = pill("apply-search", translate(store.view === "guide" ? "tv.guide.guide" : "tv.view.onNow"),
        () => store.choose(store.view, panel.everywhere ? { kind: "all" } : store.filter, terms(panel.text)),
        false, store.view === "guide" ? "guide" : "Browse");
    apply.element.append(menuIcon("chevron-right"));
    results.append(apply.element);
    zones.push({ id: "apply", layout: "row", items: [apply] });
    return { name: "live:search", content: [input, results], zones, focus: { zone: "query", key: "live-query" }, back: close };
}

const colorNames = { type: "web.tv.guide.colorBy.type", channel: "web.tv.guide.colorBy.channel", none: "web.tv.guide.colorBy.none" } as const;

function dialog(store: LiveBrowse, handlers: RouteHandlers, watch: Watch): View {
    const panel = store.panel!;
    const base = handlers.context.baseUrl;
    if (panel.kind === "search") return search(store, base, watch);
    if (panel.kind === "menu") {
        const { selection } = panel;
        const { channel } = selection;
        const close = () => store.close();
        const scrim = el("div", "card-actions-scrim card-menu-scrim live-menu-scrim");
        for (const type of ["click", "contextmenu"]) scrim.addEventListener(type, event => {
            if (event.target !== scrim) return;
            event.preventDefault();
            event.stopPropagation();
            close();
        });
        const menu = el("div", "action-popover card-menu");
        menu.setAttribute("role", "menu");
        menu.setAttribute("aria-label", selection.slot?.program.title ?? channel.name);
        const list = el("div", "action-popover-list");
        const buttons: HTMLButtonElement[] = [];
        if (selection.slot) {
            buttons.push(popoverRowButton({
                key: "details",
                title: translate("tv.menu.details"),
                icon: "info.circle",
                role: "menuitem",
                rowClass: "card-menu-row",
                labelClass: "card-menu-label",
                iconClass: "card-menu-icon",
                onSelect: () => store.open({ kind: "details", selection }),
            }));
        }
        buttons.push(popoverRowButton({
            key: "favorite",
            title: translate(channel.favorite ? "tv.menu.removeFavorite" : "tv.menu.addFavorite"),
            icon: channel.favorite ? "star.slash" : "star",
            role: "menuitem",
            rowClass: "card-menu-row",
            labelClass: "card-menu-label",
            iconClass: "card-menu-icon",
            onSelect: () => {
                store.close();
                void store.mark("favorites", channel.id, !channel.favorite);
            },
        }));
        list.append(...buttons);
        menu.append(list);
        scrim.append(menu);
        const items: FocusItem[] = buttons.map(element => ({ key: element.getAttribute("data-focus") ?? "", element }));
        return { name: "live:menu", content: [scrim], zones: [{ id: "live-panel", layout: "column", items }],
            focus: { zone: "live-panel", key: items[0]!.key }, back: close };
    }
    const overlay = el("div", "live-cover " + panel.kind);
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    const body = el("div", "live-panel");
    const list = el("div", "browse-panel-list live-choices");
    list.dataset.scrollKey = panel.kind === "filters" && panel.picker ? panel.picker : panel.kind;
    const items: FocusItem[] = [];
    const close = () => {
        if (panel.kind === "time") store.close({ zone: "time", key: "time" });
        else if (panel.kind === "filters" && panel.picker) {
            const key = panel.picker;
            delete panel.picker;
            store.paint({ zone: "live-panel", key });
        } else if (panel.kind === "collections" || (panel.kind === "filters" && !store.hasRows)) store.close({ zone: "views", key: "scope" });
        else store.close();
    };
    let selected: string | undefined;
    const add = (key: string, label: string | HTMLElement, action: () => void, active = false, icon?: string) => {
        const item = actionButton(key, "", action);
        item.element.className = "live-option";
        if (icon) item.element.append(menuIcon(icon));
        const name = el("bdi", "");
        name.append(label);
        item.element.append(name);
        if (active) {
            selected = key;
            item.element.setAttribute("aria-current", "true");
            item.element.append(menuIcon("checkmark"));
        }
        items.push(item);
        list.append(item.element);
        return item.element;
    };
    if (panel.kind === "time") {
        if (store.guide && store.guide.zone(store.guide.start) !== undefined) body.append(el("h2", "", store.guide.timezone));
        add("now", translate("tv.guide.now"), () => store.showTime(0), false, "clock");
        if (store.shift(-6 * STEP) < store.guide!.start) add("earlier", translate("tv.guide.earlier"), () => store.showTime(-6 * STEP));
        if (store.shift(6 * STEP) > store.guide!.start) add("later", translate("tv.guide.later"), () => store.showTime(6 * STEP));
        add("cancel", translate("common.cancel"), close);
    } else if (panel.kind === "filters" && panel.picker === "program-kind") {
        body.append(el("h2", "", translate("web.tv.typeFilter.label")));
        const choose = (programKind?: ProgramKind) => {
            if (programKind === store.filter.programKind) close();
            else store.choose(store.view, { ...store.filter, programKind });
        };
        add("kind:all", translate("web.tv.typeFilter.all"), () => choose(), !store.filter.programKind);
        for (const kind of PROGRAM_KINDS) add("kind:" + kind, kindLabel(kind), () => choose(kind), kind === store.filter.programKind);
    } else if (panel.kind === "filters" && panel.picker === "guide-color") {
        body.append(el("h2", "", translate("web.tv.guide.colorBy.label")));
        for (const color of ["type", "channel", "none"] as const) {
            add("color:" + color, translate(colorNames[color]), () => { store.setGuideColor(color); close(); }, color === store.guideColor);
        }
    } else if (panel.kind === "filters") {
        body.append(el("h2", "", translate("tv.guide.filterLabel")));
        const filter = store.filter;
        const { programKind } = filter;
        const pick = (picker: "program-kind" | "guide-color") => {
            panel.picker = picker;
            store.paint("enter");
        };
        add("program-kind", translate("web.tv.typeFilter.label"), () => pick("program-kind"))
            .append(programKind ? kindLabel(programKind) : el("span", "", translate("web.tv.typeFilter.all")), menuIcon("chevron-right"));
        add("guide-color", translate("web.tv.guide.colorBy.label"), () => pick("guide-color"))
            .append(el("span", "", translate(colorNames[store.guideColor])), menuIcon("chevron-right"));
        if (!store.scheduledOnly) {
            add("all", translate("tv.guide.all"), () => store.choose(store.view, { kind: "all", programKind }), filter.kind === "all", "Browse");
            add("favorites", translate("tv.guide.favorites"), () => store.choose(store.view, { kind: "favorites", programKind }), filter.kind === "favorites", "star");
        }
        for (const { name, id, hidden } of panel.collections) {
            if (!hidden) add("collection:" + id, name, () => store.choose(store.view, { kind: "collection", id, name, programKind }), filter.kind === "collection" && filter.id === id, "Collections");
        }
        const group = (name: string, count: number | undefined, active: boolean) => {
            const option = add("group:" + name, name, () => store.choose(store.view, { kind: "group", name, programKind,
                ...(count === undefined ? {} : { count }) }), active, "monitor");
            if (count !== undefined) option.append(el("span", "", integerText(count)));
        };
        const chosen = filter.kind === "group" ? filter.name.toLowerCase() : undefined;
        if (filter.kind === "group") {
            const current = panel.groups.find(item => item.name.toLowerCase() === chosen);
            group(filter.name, current?.count ?? filter.count, true);
        }
        for (const { name, count } of panel.groups) if (name.toLowerCase() !== chosen) group(name, count, false);
        if (panel.failed || panel.cursor) add("more", translate(panel.failed ? "common.retry" : "detail.more"), () => void store.filters());
        if (!panel.failed && !panel.loading) add("collections", translate("tv.collections.title"), () => store.open({ ...panel, kind: "collections" }), false, "Collections");
    } else if (panel.kind === "collections") {
        body.append(el("h1", "", translate("tv.collections.title")), el("p", "", translate("tv.collections.description")));
        if (!panel.collections.length) body.append(el("p", "", translate("tv.collections.empty")));
        for (const collection of panel.collections) {
            const item = add("hide:" + collection.id, collection.name, () => void store.mark("hidden-collections", collection.id, !collection.hidden));
            item.setAttribute("role", "switch");
            item.setAttribute("aria-checked", String(!collection.hidden));
            item.append(el("span", "", translate("tv.collections.channelCount", { count: collection.count })));
            item.append(collection.hidden ? el("span", "", translate("tv.collections.hidden")) : menuIcon("checkmark"));
        }
        add("done", translate("common.done"), close);
    } else if (panel.kind === "details") {
        const { selection } = panel;
        const { channel, cell } = selection;
        const airing = cell && cell.start <= store.now && store.now < cell.end;
        body.append(programPanel(store, selection, base, { detail: true, description: panel.description }));
        if (airing) add("watch", translate("tv.menu.watch"), () => {
            if (cell.start <= store.now && store.now < cell.end) watch(channel);
        }, false, "play");
        add("favorite", translate(channel.favorite ? "tv.menu.removeFavorite" : "tv.menu.addFavorite"),
            () => void store.mark("favorites", channel.id, !channel.favorite), false, channel.favorite ? "star.fill" : "star");
        if (panel.library) {
            const id = panel.library;
            add("library", translate("tv.detail.openInLibrary"), () => handlers.context.open({ kind: "item", id, title: selection.slot?.program.title ?? channel.name }), false, "Collections");
        }
    }
    body.append(list);
    overlay.append(body);
    return { name: "live:" + list.dataset.scrollKey, content: [overlay], zones: [{ id: "live-panel", layout: "column", items }],
        focus: { zone: "live-panel", key: selected ?? items[0]!.key }, back: close };
}

export function liveTVView(store: LiveBrowse, handlers: RouteHandlers): View {
    const view = liveContent(store, handlers);
    if (!store.warning) return view;
    const notice = el("p", "player-alert player-alert-notice live-warning");
    notice.setAttribute("role", "alert");
    const mark = el("span", "player-alert-mark player-alert-warning");
    mark.innerHTML = warningTriangleIcon();
    notice.append(mark, el("span", "player-alert-title", translate(store.warning)));
    return { ...view, content: [...view.content, notice] };
}

function liveContent(store: LiveBrowse, handlers: RouteHandlers): View {
    const base = handlers.context.baseUrl;
    const watch = (channel: LiveTVChannel) => handlers.playChannel?.({ channel, base, ...store.scheduleForPlayer() });
    if (store.panel && !["filters", "time", "menu"].includes(store.panel.kind)) return dialog(store, handlers, watch);
    const view = listing(store, base, watch);
    const bar = el("div", "live-tv-title");
    const choices = el("div", "live-switch");
    choices.setAttribute("aria-label", translate("tv.view.label"));
    const controls = [
        pill("guide", translate("tv.guide.guide"), () => store.choose("guide"), store.view === "guide", "guide"),
        pill("onNow", translate("tv.view.onNow"), () => store.choose("onNow"), store.view === "onNow", "Browse"),
    ];
    choices.append(...controls.map(item => item.element));
    bar.append(choices);
    if (store.filtered) controls.push(pill("clear", translate(store.query ? "settings.search.clear" : "filters.clear"), () => store.clearFilter(), false, "xmark"));
    const filter = store.filter;
    if (store.scheduledOnly) {
        controls.push(pill("all", translate("tv.guide.all"), () => store.choose(store.view, { kind: "all" }), !store.filtered),
            pill("favorites", translate("tv.guide.favorites"), () => store.choose(store.view, { kind: "favorites", programKind: filter.programKind }), filter.kind === "favorites", "star.fill"));
    }
    const scope = store.scheduledOnly && filter.kind !== "collection"
        ? filter.programKind ? kindName(filter.programKind) : translate("web.tv.typeFilter.label") : scopeName(store);
    controls.push(pill("scope", scope, () => store.open({ kind: "filters", groups: [], collections: [], loading: false, failed: false }),
        !!filter.programKind || filter.kind === "collection" || (!store.scheduledOnly && filter.kind !== "all"),
        !store.scheduledOnly && filter.kind === "favorites" ? "star.fill" : "filter"));
    if (!store.scheduledOnly) controls.push(pill("search-live", store.query || translate("search.title"),
        () => store.open({ kind: "search", text: store.query, everywhere: false }), !!store.query, "search"));
    if ((store.readFailed || store.retryReset) && store.hasRows) controls.push(pill("retry", translate("common.retry"), () => store.retry()));
    bar.append(...controls.slice(2).map(item => item.element));
    if (store.checking && store.hasRows) {
        const checking = el("span", "live-checking", translate("tv.search.checkingPrograms"));
        checking.setAttribute("role", "status");
        bar.append(checking);
    }
    if (store.panel) {
        const panel = store.panel;
        const cover = dialog(store, handlers, watch);
        const behind = el("div", "live-behind");
        behind.setAttribute("aria-hidden", "true");
        behind.inert = true;
        behind.append(bar, ...view.content);
        if (panel.kind === "menu") {
            return {
                ...cover,
                content: [behind, ...cover.content],
                afterPlace: () => {
                    cover.afterPlace?.();
                    if (store.view === "onNow") {
                        const grid = behind.querySelector<HTMLElement>(".live-tv-grid");
                        if (grid !== null) grid.scrollTop = store.place.top ?? 0;
                    }
                    const key = panel.anchorKey ?? `channel:${panel.selection.channel.id}`;
                    const anchor = Array.from(behind.querySelectorAll<HTMLElement>("[data-focus]")).find(node => node.getAttribute("data-focus") === key);
                    anchor?.classList.add(MENU_OPEN_CLASS);
                    const menu = cover.content[0]?.querySelector<HTMLElement>(".action-popover");
                    const list = menu?.querySelector<HTMLElement>(".action-popover-list") ?? undefined;
                    if (menu !== null && menu !== undefined) placePopover(menu, anchor, list, cover.zones[0]?.items.length);
                },
            };
        }
        return { ...cover, content: [behind, ...cover.content] };
    }
    const active = controls[store.view === "guide" ? 0 : 1]!.element;
    const channels = view.zones.find(zone => zone.id === "channels");
    bar.addEventListener("keydown", event => {
        if (remoteKey(event) !== "down" || !channels) return;
        event.preventDefault();
        const item = channels.items.find(item => item.key === (channels.entry ?? "channel:" + store.place.channel)) ?? channels.items[0];
        item?.element.focus({ preventScroll: true });
    });
    return { ...view, content: [bar, ...view.content], zones: [{ id: "views", layout: "row", items: controls, entry: store.view }, ...view.zones],
        back: () => {
            if (!channels?.items.some(item => document.activeElement === item.element) && !document.activeElement?.classList.contains("guide-time")) return false;
            active.focus({ preventScroll: true });
            return true;
        } };
}
