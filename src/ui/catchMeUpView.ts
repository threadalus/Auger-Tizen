// Catch Me Up over a title page: Play at the side, and the season so far in a column beside it.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion):
// iosApp/iosApp/tvOS/Screens/Companion/TVCatchMeUpPanel.swift and iosApp/iosApp/Screens/Companion/CompanionText.swift.
//
// Left from any stop goes to Play, and Right goes back to the stop the viewer left. Back closes a subtitle line, then a
// stop, then the panel. Text that comes later never moves focus.
import type { WatchRecapSentence } from "../contracts/v2/watchCompanion.ts";
import { isolated } from "../i18n/direction.ts";
import { translate } from "../i18n/translate.ts";
import { companionButton, companionSymbol, lastSeasonMeta, lastSeasonTitle, quote, recapNotice, statusLine, time, translationRow, waitRows } from "../player/companionText.ts";
import { chevronForwardIcon, playIcon } from "../player/playerIcons.ts";
import type { RecapKind } from "../player/recapReader.ts";
import type { FocusItem, View, Zone } from "./browseFocus.ts";
import { type CatchMeUpRecap, type CatchMeUpStop, type CatchMeUpTitle } from "./catchMeUp.ts";
import { episodeCode } from "./episodeLabel.ts";
import { el } from "./screen.ts";

const PLAY = "catch-me-up-play";
const stopKey = (id: string): string => `stop:${id}`;
/** Panels already on screen, so that only the first drawing fades in. */
const drawn = new WeakSet<CatchMeUpRecap>();

/** "Before you resume S01E04 at 12:46", or what the page's title starts from the beginning. */
function subtitle({ code, name, resumeSeconds }: CatchMeUpTitle): string | undefined {
    const at = resumeSeconds === undefined ? undefined : time(resumeSeconds);
    if (code === undefined) return at === undefined ? undefined : translate("watchCompanion.catchMeUp.subtitleResumeMovie", { time: at });
    if (at !== undefined) return translate("watchCompanion.catchMeUp.subtitleResumeEpisode", { code, time: at });
    return name.trim() === "" ? translate("watchCompanion.catchMeUp.subtitleEpisode", { code }) : translate("watchCompanion.catchMeUp.subtitleEpisodeWithTitle", { code, title: isolated(name) });
}

function headingOf(stop: CatchMeUpStop, recap: CatchMeUpRecap): string {
    const episode = String(stop.number ?? "");
    if (stop.kind === "last_season") return lastSeasonTitle(recap.reader.section("last_season"));
    if (stop.kind === "episode") {
        const name = stop.name?.trim() ?? "";
        // The server's own title for an unmatched episode.
        if (name === "" || name === `Episode ${episode}`) return translate("watchCompanion.catchMeUp.episode", { episode });
        return translate("watchCompanion.catchMeUp.episodeTitled", { episode, title: isolated(name) });
    }
    const point = recap.reader.soFarPoint;
    if (point === undefined) return translate("watchCompanion.tabs.soFar");
    return stop.number === undefined ? translate("watchCompanion.catchMeUp.soFarMovie", { time: time(point) }) : translate("watchCompanion.catchMeUp.currentEpisode", { episode, time: time(point) });
}

/** `summary` in parts that each fit on the screen, where a taller row could not be read to its end. A letter of Chinese, Japanese or Korean is as wide as two others. */
export function summaryParts(summary: readonly string[]): readonly string[] {
    const width = (text: string): number => Array.from(text).reduce((sum, letter) => sum + (letter.codePointAt(0)! >= 0x1100 ? 2 : 1), 0);
    const parts: string[][] = [];
    for (const sentence of summary) {
        const last = parts.at(-1);
        if (last !== undefined && last.length < 3 && width([...last, sentence].join("")) <= 700) last.push(sentence);
        else parts.push([sentence]);
    }
    return parts.map(part => part.join(" "));
}

function citedCaption(sentence: WatchRecapSentence, stop: CatchMeUpStop): string {
    const at = time(sentence.line?.startSeconds ?? 0);
    const season = sentence.episode?.season ?? stop.season, number = sentence.episode?.number ?? stop.number;
    return season === undefined || number === undefined ? at : translate("watchCompanion.catchMeUp.citedLine", { code: episodeCode(season, number), time: at });
}

/** `playLabel` and `play` are the page's own Play. */
export function catchMeUpView(page: View, recap: CatchMeUpRecap, playLabel: string, play: () => void, close: () => void): View {
    const { reader } = recap;
    const items: FocusItem[] = [];
    const rows = el("div", "companion-rows catch-me-up-rows");
    const open = recap.openStop;
    rows.dataset.scrollKey = open?.id ?? "timeline";

    const row = (key: string, className: string, act?: () => void): HTMLButtonElement => {
        const element = companionButton(key, `companion-row ${className}`, act);
        items.push({ key, element });
        return element;
    };
    const text = (value: string): HTMLElement => el("span", "companion-text", isolated(value));

    const retry = (kind: RecapKind): HTMLElement => {
        const element = companionButton(`retry:${kind}`, "companion-pill companion-pill-on companion-retry", () => {
            // The button goes as the recap is asked for again.
            playButton.focus();
            reader.retry(kind);
        });
        element.textContent = translate("shell.errorView.tryAgain");
        items.push({ key: `retry:${kind}`, element });
        return element;
    };

    function notice(kind: RecapKind, status = reader.status(kind), waiting = 2): HTMLElement[] {
        const found = recapNotice(status, kind);
        if (found === undefined) return [];
        if (found.wait !== undefined) return [waitRows(found.title, found.wait === "first_read", translate("watchCompanion.state.preparingHelp"), waiting)];
        return [statusLine(found.title, "companion-notice"), ...(found.canRetry ? [retry(kind)] : [])];
    }

    function translation(kind: RecapKind): void {
        const { nodes, button } = translationRow(reader, kind, "original");
        rows.append(...nodes);
        if (button !== undefined) items.push({ key: "original", element: button });
    }

    function currentStatus(): HTMLElement[] {
        if (reader.writesSoFarUpTo !== undefined) return [statusLine(translate("watchCompanion.soFar.writingUpTo", { time: time(reader.writesSoFarUpTo) }), "catch-me-up-note")];
        return reader.newerSoFarFailed ? [statusLine(translate("watchCompanion.state.failed"), "catch-me-up-note")] : [];
    }

    /** What the current stop says while it has no text. The help under a wait stands once, with the first of two. */
    function currentNotice(): HTMLElement[] {
        const found = recapNotice(reader.status("so_far"), "so_far");
        if (found === undefined) return [];
        if (found.wait === undefined) return [statusLine(found.title, "companion-notice")];
        const earlier = recap.previouslyStatus;
        return [waitRows(found.title, found.wait === "first_read", earlier === "loading" || earlier === "writing" ? undefined : translate("watchCompanion.state.preparingHelp"), 2)];
    }

    /** Every stop takes focus, since focus is what scrolls to it. */
    function timelineStop(stop: CatchMeUpStop, last: boolean): void {
        const current = stop.kind === "current";
        const opens = stop.kind === "last_season" || stop.sentences.length > 0;
        const act = opens ? () => recap.openStopWith(stop.id) : undefined;
        // Where the viewer stopped is one row, since opening it shows the same text.
        const parts = current ? [stop.summary.join(" ")].filter(part => part !== "") : summaryParts(stop.summary);
        const node = el("div", "catch-me-up-stop");
        const mark = el("span", ["catch-me-up-mark", current ? "catch-me-up-mark-current" : "", last ? "catch-me-up-mark-last" : ""].filter(Boolean).join(" "));
        mark.setAttribute("aria-hidden", "true");
        const copy = el("div", "catch-me-up-copy");
        const first = row(stopKey(stop.id), "catch-me-up-row", act);
        const summary = el("span", "companion-row-copy");
        summary.append(el("span", "catch-me-up-heading", headingOf(stop, recap)));
        if (current) summary.append(...currentStatus());
        if (stop.kind === "last_season") {
            const meta = lastSeasonMeta(reader.section("last_season"), false);
            if (meta !== undefined) summary.append(text(meta));
        } else if (parts[0] !== undefined) summary.append(text(parts[0]));
        else if (current) summary.append(...currentNotice());
        if (current) summary.classList.add("catch-me-up-current");
        first.append(summary);
        if (opens) first.append(companionSymbol(chevronForwardIcon(), "companion-forward"));
        copy.append(first);
        parts.slice(1).forEach((part, index) => {
            const more = row(`part:${stop.id}:${index + 1}`, "catch-me-up-row", act);
            more.append(text(part));
            copy.append(more);
        });
        if (current && reader.status("so_far") === "retry") copy.append(retry("so_far"));
        node.append(mark, copy);
        rows.append(node);
    }

    function timeline(): void {
        const { stops } = recap;
        const status = recap.previouslyStatus;
        const lastSeason = stops.filter(stop => stop.kind === "last_season"), rest = stops.filter(stop => stop.kind !== "last_season");
        for (const stop of lastSeason) timelineStop(stop, rest.length === 0);
        if (status !== undefined) {
            const about = el("div", stops.length === 0 ? "catch-me-up-notice" : "catch-me-up-notice catch-me-up-notice-beside");
            about.append(...notice("previously", status, stops.length === 0 ? 3 : 2));
            rows.append(about);
        }
        for (const [index, stop] of rest.entries()) timelineStop(stop, index === rest.length - 1);
        if (stops.length === 0 && status === undefined) {
            const about = el("div", "catch-me-up-notice");
            about.append(...notice("so_far"));
            rows.append(about);
        }
        // At most one of them is a button.
        for (const kind of recap.translatedKinds) translation(kind);
    }

    /** The longer read of one stop, a row for each sentence. */
    function read(stop: CatchMeUpStop): void {
        rows.append(el("h3", "catch-me-up-title", headingOf(stop, recap)));
        for (const [index, sentence] of stop.sentences.entries()) {
            const { line } = sentence;
            const shows = line !== undefined && recap.openLine === index;
            const node = row(`sentence:${index}`, "catch-me-up-sentence", line === undefined ? undefined : () => recap.toggleLine(index));
            const copy = el("span", "companion-row-copy");
            copy.append(text(sentence.text));
            node.append(copy);
            rows.append(node);
            if (line === undefined) continue;
            node.setAttribute("aria-expanded", String(shows));
            node.append(companionSymbol(chevronForwardIcon(), shows ? "companion-turn-up" : "companion-turn-down"));
            if (!shows) continue;
            const cited = el("div", "catch-me-up-cited");
            cited.append(el("span", "companion-caption", citedCaption(sentence, stop)), el("span", "companion-quote", quote(line.text)));
            rows.append(cited);
        }
        if (stop.kind === "episode") return;
        const kind = stop.kind === "current" ? "so_far" : "last_season";
        if (stop.sentences.length === 0) rows.append(...notice(kind));
        translation(kind);
    }

    const playButton = companionButton(PLAY, "companion-pill companion-pill-on catch-me-up-play", () => { close(); play(); });
    const symbol = companionSymbol(playIcon());
    playButton.append(symbol, el("span", "", playLabel));
    const side = el("div", "catch-me-up-side");
    side.append(el("h2", "catch-me-up-name", translate("watchCompanion.catchMeUp.action")));
    const before = subtitle(recap.title);
    if (before !== undefined) side.append(el("p", "catch-me-up-before", before));
    side.append(playButton, el("p", "catch-me-up-footnote", translate("watchCompanion.footer.plain")));
    if (open === undefined) timeline();
    else read(open);

    const panel = el("section", "catch-me-up");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", translate("watchCompanion.catchMeUp.action"));
    panel.append(side, rows);
    const scrim = el("div", drawn.has(recap) ? "catch-me-up-scrim" : "catch-me-up-scrim catch-me-up-enter");
    drawn.add(recap);
    scrim.append(panel);
    scrim.addEventListener("click", event => { if (event.target === scrim) close(); });
    // New text waits while the viewer is on the text it would replace. It can redraw the page, so it comes after the focus move.
    panel.addEventListener("focusin", event => {
        const key = (event.target as HTMLElement).dataset.focus ?? "";
        const stop = key.startsWith("sentence:") ? recap.openStop : recap.stops.find(({ id }) => key === stopKey(id) || key.startsWith(`part:${id}:`));
        queueMicrotask(() => recap.setReading(stop));
    });

    const list = `catch-me-up:${open === undefined ? "timeline" : `${open.id}:${recap.openings}`}`;
    // The remote's Left and Right already follow a mirrored page.
    const zones: Zone[] = [
        { id: "catch-me-up-side", layout: "column", items: [{ key: PLAY, element: playButton }], up: "catch-me-up-side", down: "catch-me-up-side", right: list },
        { id: list, layout: "column", items, up: list, down: list, left: "catch-me-up-side" },
    ];
    // Focus on text whose translation is on its way would hold it back.
    const translating = (["so_far", "previously", "last_season"] as const).some(kind => reader.translationNote(kind)?.state === "translating");
    const first = open !== undefined ? (open.sentences.length === 0 ? undefined : "sentence:0") : !translating && recap.hasText ? items[0]?.key : undefined;
    const prepare = (): void => {
        page.prepare?.();
        for (const node of page.content) { node.inert = true; node.setAttribute("aria-hidden", "true"); }
    };
    return {
        // A stop's view is named inside the timeline's, and that inside the page's, so FocusHost sees one visit throughout.
        name: `${page.name}:catch-me-up${open === undefined ? "" : `:${open.id}:${recap.openings}`}`, content: [...page.content, scrim], zones, prepare,
        focus: first === undefined ? { zone: "catch-me-up-side", key: PLAY } : { zone: list, key: first },
        back: () => {
            if (recap.openLine !== undefined) recap.toggleLine(recap.openLine);
            else if (open !== undefined) recap.openStopWith(undefined);
            else close();
        },
    };
}
