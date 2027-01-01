import type { GuideCell, GuideRow, LiveTVChannel } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import type { FocusItem, View } from "./browseFocus.ts";
import { actionButton, artwork } from "./browseViews.ts";
import { remoteKey } from "./keys.ts";
import type { LiveBrowse, Selection } from "./liveTVBrowse.ts";
import { destination, STEP, type GuideWindow } from "./liveTVGuide.ts";
import { guideTimes, scheduleStart, scheduleTime, type ScheduleZone } from "./liveTVTime.ts";
import { episodeLine, facts, guideTint, kindLabel, kindName, markedHeading, programMark, programTitle, stationInitials, stationLogo } from "./liveTVView.ts";
import { menuIcon } from "./navigationIcon.ts";
import { reducedMotion } from "./performanceMode.ts";
import { el } from "./screen.ts";

const WIDTH = 1420;
const VISIBLE = 6;
const px = (interval: number) => interval * 270 / STEP;
const current = (cell: GuideCell | undefined, now: number) => !!cell && cell.start <= now && cell.end > now;

function title(cell?: GuideCell): string {
    if (cell?.count) return translate("tv.guide.shortPrograms", { count: cell.count });
    if (cell?.program?.listing === "none") return translate("tv.guide.noListings");
    return cell?.program?.title ?? translate("tv.guide.nothingScheduled");
}

function position(node: HTMLElement, x: number): void {
    node.style[textIsRightToLeft() ? "right" : "left"] = x + "px";
}

export function programPanel(store: LiveBrowse, selection: Selection, base: string,
    options: { detail: true; description: string | undefined } | { detail: false; rest: () => void }): HTMLElement {
    const { detail } = options;
    const description = detail ? options.description : undefined;
    const { cell, slot, channel, zone, next } = selection;
    const now = store.now;
    const panel = el("div", detail ? "guide-detail" : "guide-hero");
    const copy = el("div", "guide-copy");
    panel.append(copy);
    const info = el("div", "guide-info");
    const listed = !!(slot || cell?.count);
    const times = detail ? el("div", "guide-info") : info;
    if (listed && current(cell, now)) times.append(el("span", "guide-air", translate("tv.guide.onNow")));
    const name = el("bdi", "guide-name", [channel.number, channel.name].filter(Boolean).join(" "));
    info.append(name);
    if (channel.unplayable) info.append(el("span", "", translate("tv.live.unplayable")));
    if (listed && cell) {
        const from = slot?.program.startAt ?? cell.start, to = slot?.program.endAt ?? cell.end;
        times.append(el("span", "guide-times", translate("tv.time.range", {
            start: isolated(scheduleStart(from, zone, now, false)), end: isolated(scheduleTime(to, zone(to))),
        })));
        if (detail && current(cell, now)) {
            const track = el("div", "guide-elapsed");
            const progress = el("span", "live-tv-progress");
            progress.style.width = (now - from) * 100 / (to - from) + "%";
            track.append(progress);
            panel.append(track);
        }
    }
    const program = slot?.program;
    copy.append(info, markedHeading("guide-title", title(cell), program?.isLive && !current(cell, now) ? { ...program, isLive: false } : program));
    const metadata = slot && facts(slot, "expanded");
    if (metadata || program?.kind) {
        const line = el("div", "guide-metadata");
        if (program?.kind) line.append(kindLabel(program.kind));
        if (metadata) line.append(el("bdi", "guide-facts", metadata));
        copy.append(line);
    }
    if (detail && listed) copy.append(times);
    const overview = el("bdi", "guide-overview", description || slot?.summary?.overview || program?.description || "");
    if (!listed && !cell?.program && !next && channel.mode === "scheduled" && current(cell, now)) {
        overview.textContent = translate("tv.player.nothingPlaying.body");
    } else if (!listed && detail) overview.textContent = translate(cell?.program ? "tv.detail.noListingsBody" : "tv.detail.nothingScheduledBody");
    const body = detail ? panel : copy;
    body.append(overview);
    if (next) body.append(el("div", "guide-next", translate("tv.onNow.next", {
        time: scheduleTime(next.program.startAt, zone(next.program.startAt)), title: isolated(programTitle(next)),
    })));
    const picture = (text?: string) => {
        if (text) overview.textContent = text;
        if (info.querySelector(".live-tv-logo")) return;
        const image = slot?.summary?.backdropUrl || program?.imageUrl || slot?.summary?.posterUrl;
        const art = artwork("guide-art", image || channel.logoUrl, base, channel.callsign || channel.name);
        if (!image || image === slot?.summary?.posterUrl) art.classList.add("contain");
        if (!detail || slot) copy.after(art);
        const logo = stationLogo(channel, base, panel);
        name.before(logo);
    };
    if (detail) picture();
    else store.previewHero(selection, text => { picture(text); options.rest(); });
    return panel;
}

// Keep the switch focused during the return. A new view or focus move cancels the claim.
export function glideToStart(grid: HTMLElement, moving: boolean, draw: (remaining: number) => void, enter: () => void, interrupted: () => void): void {
    if (!moving || reducedMotion()) return enter();
    const origin = document.activeElement;
    let moved = false;
    origin?.addEventListener("blur", () => { moved = true; }, { once: true });
    const start = performance.now();
    const frame = (now: number) => {
        if (!grid.isConnected) return;
        if (grid.contains(document.activeElement)) return interrupted();
        const progress = Math.max(0, Math.min(1, (now - start) / 550));
        draw(1 - progress * progress * (3 - 2 * progress));
        if (progress < 1) requestAnimationFrame(frame);
        else if (!moved && document.activeElement === origin) enter();
    };
    frame(start);
}

export function guideGrid(store: LiveBrowse, page: GuideWindow, base: string, watch: (channel: LiveTVChannel) => void): View {
    const lower = page.total === undefined ? 0 : -page.offset;
    const upper = page.total === undefined ? page.items.length : page.total - page.offset;
    let index = !store.place.channel && page.total !== undefined
        ? Math.max(lower, Math.min(upper - 1, store.place.index - page.offset))
        : destination(page.items, store.place, page.offset);
    const now = store.now;
    const times = guideTimes(page.start, page.end, page.zone);
    const saved = store.place.ahead && (store.place.instant ?? Infinity) <= now ? undefined : store.place.instant;
    let instant = saved !== undefined && saved >= page.start && saved < page.end ? saved : now >= page.start && now < page.end ? now : page.start;
    let program = !!store.place.program;
    const top = store.place.top === undefined ? index - 2 : store.place.top - page.offset;
    let first = Math.max(lower, index - VISIBLE + 1, Math.min(top, index, upper - VISIBLE));
    const x = px(instant - page.start);
    const previous = store.place.left;
    let left = previous !== undefined && previous <= x && x < previous + WIDTH ? previous
        : instant - page.start < 4 * STEP ? 0 : Math.min(px(page.end - page.start) - WIDTH, px(instant - page.start - STEP));
    const hero = el("div", "guide-header");
    const ruler = el("div", "guide-ruler");
    const time = actionButton("time", "", () => store.open({ kind: "time" }));
    time.element.className = "live-pill guide-time";
    const ticks = el("div", "guide-ticks");
    ruler.append(time.element, ticks);
    const grid = el("div", "guide-grid");
    grid.setAttribute("aria-label", translate("tv.guide.gridLabel"));
    const marker = el("div", "guide-now");
    grid.append(marker);
    const items: FocusItem[] = [];
    const rows = new Map<number, { element: HTMLElement; items: FocusItem[]; loadLogo: (() => void) | undefined }>();
    const at = (row: GuideRow) => row.cells.find(cell => current(cell, instant))!;
    const key = (row: GuideRow, cell?: GuideCell) => cell ? "program:" + row.channel.id + ":" + cell.start : "channel:" + row.channel.id;
    const target = () => {
        const row = page.items[index];
        return row ? key(row, program ? at(row) : undefined) : "unread:" + (index + page.offset);
    };
    function moveMarker(time: number): void {
        const x = px(time - page.start) - left;
        marker.hidden = x < 0 || x >= WIDTH || time >= page.end;
        position(marker, 340 + x);
    }
    const setTime = () => {
        ticks.textContent = "";
        const start = page.start + left * STEP / 270;
        time.element.textContent = start <= now && now < start + STEP ? translate("tv.guide.now") : scheduleStart(start, page.zone, now, false);
        time.element.prepend(menuIcon("clock"));
        for (let tick = page.start; tick < page.end; tick += STEP) {
            const x = px(tick - page.start) - left;
            if (x < 0 || x >= WIDTH) continue;
            const text = times.tick(tick, STEP);
            const label = el("span", text.length > 16 ? "guide-tick dated" : "guide-tick", text);
            position(label, x);
            ticks.append(label);
        }
        moveMarker(store.now);
    };

    function remember(i: number, channel?: string): void {
        index = i;
        store.place = { ...(channel ? { channel } : {}), index: page.offset + index, program, instant,
            ahead: instant > store.now, top: first + page.offset, left };
        updateHero();
        void store.nearEdge(index);
    }

    function makeRow(row: GuideRow | undefined, i: number) {
        const element = el("div", "guide-row");
        grid.insertBefore(element, grid.children[i - first + 1] ?? null);
        if (!row) {
            const item = actionButton("unread:" + (i + page.offset), translate("tv.guide.loading"), () => {});
            item.element.className = "guide-cell guide-unread";
            item.element.addEventListener("focus", () => remember(i));
            element.append(item.element);
            return { element, items: [item], loadLogo: undefined };
        }
        const { channel } = row;
        const button = (cell?: GuideCell): FocusItem => {
            const selected = () => store.selection(row, cell ?? row.cells.find(entry => current(entry, store.now)));
            const details = () => store.open({ kind: "details", selection: selected() });
            const item = actionButton(key(row, cell), "", () => cell && !current(cell, store.now) ? details() : watch(channel));
            item.element.dataset.channel = channel.id;
            item.element.addEventListener("focus", () => {
                program = !!cell;
                if (cell && !current(cell, instant)) instant = current(cell, store.now) ? store.now : cell.start;
                remember(i, channel.id);
            });
            return { ...item, play: () => watch(channel), quickAction: () => store.open({ kind: "menu", selection: selected() }) };
        };
        const station = button();
        station.element.className = "guide-station" + (channel.unplayable ? " unplayable" : "");
        const logo = el("div", "live-tv-logo", stationInitials(channel));
        const loadLogo = () => logo.replaceWith(stationLogo(channel, base, station.element));
        const name = el("div", "guide-label");
        if (channel.number) name.append(el("bdi", "", channel.number));
        name.append(el("bdi", "", channel.name));
        station.element.append(logo, name);
        if (channel.favorite) station.element.append(el("span", "live-tv-star"));
        element.append(station.element);
        const stops = [station];
        for (const cell of row.cells) {
            const x = px(cell.start - page.start) - left, end = px(cell.end - page.start) - left;
            if (end <= 0 || x >= WIDTH) continue;
            const item = button(cell);
            const width = Math.min(WIDTH, end) - Math.max(0, x);
            const isNow = current(cell, now);
            item.element.className = "guide-cell" + (isNow ? " airing" : "") + (!cell.program && !cell.count ? " gap" : "");
            position(item.element, 343 + Math.max(x, 0));
            item.element.style.width = Math.max(1, width - 6) + "px";
            const label = title(cell);
            const p = cell.program?.listing === "none" ? undefined : cell.program;
            const line = p && episodeLine(p.seasonNumber, p.episodeNumber, p.subtitle, "expanded");
            const tint = guideTint(store.guideColor === "type" ? p?.kind : undefined,
                store.guideColor === "channel" && (p || cell.count) ? channel.color : undefined, isNow);
            if (tint) item.element.style.setProperty("--guide-tint", tint);
            const mark = programMark(p, isNow);
            const range = times.range(cell.program?.startAt ?? cell.start, cell.program?.endAt ?? cell.end);
            const spoken = cell.count ? "tv.guide.spoken.cellShortPrograms" : !cell.program ? "tv.guide.spoken.cellNothingScheduled"
                : isNow ? "tv.guide.spoken.cellOnNow" : "tv.guide.spoken.cell";
            item.element.setAttribute("aria-label", translate(spoken, {
                channel: isolated([channel.number, channel.name].filter(Boolean).join(" ")),
                title: isolated([label, p?.kind && kindName(p.kind), mark && translate(mark), line].filter(Boolean).join(", ")),
                start: isolated(range.start), end: isolated(range.end),
            }));
            if (width >= 110) {
                const text = el("div", "guide-label");
                text.append(markedHeading("guide-program", label, p?.isLive && !isNow ? { ...p, isLive: false } : p));
                if (line) text.append(el("bdi", "guide-subtitle", line));
                item.element.append(text);
            }
            element.append(item.element);
            stops.push(item);
        }
        return { element, items: stops, loadLogo };
    }

    function updateHero(): void {
        const row = page.items[index];
        hero.textContent = "";
        if (!row) return store.stopPreview();
        const cell = program ? at(row) : row.cells.find(entry => current(entry, store.now)) ?? at(row);
        hero.append(programPanel(store, store.selection(row, cell), base, {
            detail: false,
            rest() {
                for (const row of rows.values()) {
                    row.loadLogo?.();
                    row.loadLogo = undefined;
                }
            },
        }));
    }

    function draw(movedTime: boolean, top = first): void {
        if (movedTime) setTime();
        items.length = 0;
        for (const [i, row] of rows) {
            if (movedTime || i < first || i >= first + VISIBLE) {
                row.element.remove();
                rows.delete(i);
            }
        }
        for (let i = first; i < first + VISIBLE && i < upper; i++) {
            const row = rows.get(i) ?? makeRow(page.items[i], i);
            rows.set(i, row);
            row.element.style.top = (i - top) * 84 + "px";
            items.push(...row.items);
        }
    }

    grid.addEventListener("keyup", () => store.hold.reset());
    grid.addEventListener("keydown", event => {
        const direction = remoteKey(event);
        if (direction !== "up" && direction !== "down") store.hold.reset();
        if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") return;
        event.preventDefault();
        const row = page.items[index];
        const oldLeft = left;
        if (direction === "up" || direction === "down") {
            if (index === lower && direction === "up") {
                if (index + page.offset === 0) time.element.focus({ preventScroll: true });
                return;
            }
            const step = store.hold.move(direction === "down" ? 1 : -1, event.repeat && !reducedMotion(), store.clock.now(), VISIBLE);
            index = Math.max(lower, Math.min(upper - 1, index + step));
            first = Math.max(index - VISIBLE + 1, Math.min(first, index));
        } else if (!row) return;
        else if (!program) {
            if (direction === "left") return;
            program = true;
        } else {
            const next = row.cells[row.cells.indexOf(at(row)) + (direction === "left" ? -1 : 1)];
            if (!next && direction === "right") return;
            program = !!next;
            if (next) instant = current(next, store.now) ? store.now : next.start;
        }
        const x = px(instant - page.start);
        if (x < left || x >= left + WIDTH || (direction === "right" && row && px(at(row).end - page.start) > left + WIDTH)) {
            left = Math.max(0, Math.min(px(page.end - page.start) - WIDTH, Math.floor((x - 270) / 270) * 270));
        }
        draw(oldLeft !== left);
        items.find(item => item.key === target())?.element.focus({ preventScroll: true });
    });
    store.glide = from => {
        const top = Math.min(from.top ?? 0, 12, Math.max(0, upper - VISIBLE));
        const horizontal = from.left ?? 0;
        glideToStart(grid, top > 0 || horizontal > 0, remaining => {
            first = Math.ceil(top * remaining);
            left = horizontal * remaining;
            draw(horizontal > 0, top * remaining);
        }, () => items[0]?.element.focus({ preventScroll: true }), () => {
            // Stop on whole rows and half hours. Going back keeps a cell cut off on the left.
            // Moving the time rebuilds the cells, so focus the chosen one again.
            const half = Math.floor(left / 270) * 270;
            const shifted = half !== left;
            left = half;
            draw(shifted);
            if (shifted) (items.find(item => item.key === target()) ?? items[0])?.element.focus({ preventScroll: true });
        });
    };
    if (!store.panel) store.tick = () => {
        const time = store.now;
        for (const i of rows.keys()) {
            if (page.items[i]?.cells.some(cell => current(cell, time) !== current(cell, now))) {
                store.paint();
                return;
            }
        }
        moveMarker(time);
    };
    draw(true);
    updateHero();
    return {
        name: "live:guide", content: [hero, ruler, grid], back: undefined,
        zones: [{ id: "time", layout: "row", items: [time], down: "channels" },
            { id: "channels", layout: "row", items, get entry() { return target(); } }],
        focus: { zone: "channels", key: target() },
    };
}
