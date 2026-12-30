// Watch Companion over the player, above the timeline: the section pills, the rows below them and a footnote.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion):
// - iosApp/iosApp/tvOS/Screens/Companion/TVCompanionReader.swift and TVCompanionStyles.swift
// - iosApp/iosApp/Screens/Companion/CompanionText.swift
//
// Focus opens on the section that shows and goes on into its text when that comes without a wait. Text that comes later
// never moves it. Moving along the pills loads nothing. Select does.
import type { WatchRecapSection, WatchRecapSentence } from "../contracts/v2/watchCompanion.ts";
import { isolated } from "../i18n/direction.ts";
import { localizeNumerals } from "../i18n/format.ts";
import { type MessageKey, textLanguage, translate } from "../i18n/translate.ts";
import { episodeCode } from "../ui/episodeLabel.ts";
import { el } from "../ui/screen.ts";
import { chevronBackwardIcon, chevronForwardIcon, playIcon, transportQuoteIcon, transportSparklesIcon } from "./playerIcons.ts";
import { clockText } from "./playerText.ts";
import { EARLIEST_POINT, isOffered, type RecapKind, type RecapReader } from "./recapReader.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import { languageName } from "./trackLabels.ts";
import { transportButton } from "./transportRow.ts";
import { type CompanionSection, type EarlierEpisodes, WatchCompanion, type WatchCompanionHost } from "./watchCompanion.ts";

/** How long a section's text may take and still count as there at once. */
const TEXT_LIMIT_MS = 450;

const TABS: Readonly<Record<CompanionSection, MessageKey>> = {
    previously: "watchCompanion.tabs.previously",
    so_far: "watchCompanion.tabs.soFar",
    just_said: "watchCompanion.tabs.justSaid",
};
const WRITING: Readonly<Record<RecapKind, MessageKey>> = {
    so_far: "watchCompanion.state.preparingSoFar",
    previously: "watchCompanion.state.preparingPreviously",
    last_season: "watchCompanion.state.preparingLastSeason",
};
const EMPTY: Readonly<Record<RecapKind, MessageKey>> = {
    so_far: "watchCompanion.state.nothingSoFar",
    previously: "watchCompanion.state.nothingEarlier",
    last_season: "watchCompanion.state.noEarlierSeason",
};

/** CLDR's quotation marks (`Locale.quotationBeginDelimiter`), which the engine does not expose. Every other shipped language uses “ ”. */
const QUOTES: Readonly<Record<string, readonly [string, string]>> = {
    ar: ["”", "“"], cs: ["„", "“"], de: ["„", "“"], es: ["«", "»"], fi: ["”", "”"], fr: ["«", "»"], hr: ["„", "”"], it: ["«", "»"], ja: ["「", "」"],
    nb: ["«", "»"], nl: ["‘", "’"], pl: ["„", "”"], ru: ["«", "»"], sv: ["”", "”"], uk: ["«", "»"], "zh-Hant": ["「", "」"],
};
function quote(text: string): string {
    const [open, close] = QUOTES[textLanguage()] ?? ["“", "”"];
    return `${open}${isolated(text.trim())}${close}`;
}

const time = (seconds: number): string => localizeNumerals(clockText(seconds));

/** "E2 · 21:04", or with its season for a row of Last season. */
function rowLabel({ episode, line }: WatchRecapSentence, showsSeason: boolean): string {
    if (episode === undefined) return line === undefined ? "" : time(line.startSeconds);
    const season = String(episode.season), number = String(episode.number);
    if (line === undefined) return showsSeason ? episodeCode(episode.season, episode.number, "caption") : translate("calendar.episodeShort", { episode: number });
    const at = time(line.startSeconds);
    return showsSeason
        ? translate("watchCompanion.bullet.seasonEpisodeTime", { season, episode: number, time: at })
        : translate("watchCompanion.bullet.episodeTime", { episode: number, time: at });
}

/** Where an opened line comes from. Undefined for this video's own lines, whose row already names the time. */
function citedLine({ episode, line }: WatchRecapSentence, showsSeason: boolean): string | undefined {
    if (episode === undefined || line === undefined) return undefined;
    const cited = { episode: String(episode.number), time: time(line.startSeconds) };
    return showsSeason
        ? translate("watchCompanion.bullet.citedLineSeason", { ...cited, season: String(episode.season) })
        : translate("watchCompanion.bullet.citedLine", cited);
}

/** The line beside the tabs: which episodes, or up to where. */
function scopeText(companion: WatchCompanion): string {
    if (companion.section === "just_said") {
        const at = time(companion.justSaidPoint);
        const language = companion.justSaidLanguage;
        return language === undefined
            ? translate("watchCompanion.justSaid.scope", { time: at })
            : translate("watchCompanion.justSaid.scopeFallback", { time: at, language: languageName(language) ?? language });
    }
    if (companion.section === "so_far") {
        const point = companion.recap?.soFarPoint ?? 0;
        if (point < EARLIEST_POINT) return "";
        return translate(companion.isMovie ? "watchCompanion.soFar.scopeMovie" : "watchCompanion.soFar.scopeEpisode", { time: time(point) });
    }
    const { earlier } = companion;
    const episodes = earlier?.episodes.map(item => item.episode) ?? companion.recap?.sentences("previously").flatMap(sentence => sentence.episode ?? []) ?? [];
    const season = episodes[0]?.season;
    if (season === undefined) return "";
    const numbers = episodes.map(episode => episode.number);
    const first = String(Math.min(...numbers)), last = String(Math.max(...numbers));
    if (earlier !== undefined) return first === last ? translate("watchCompanion.previously.earlierScopeEpisode", { episode: first }) : translate("watchCompanion.previously.earlierScopeRange", { first, last });
    return first === last
        ? translate("watchCompanion.previously.scopeEpisode", { season: String(season), episode: first })
        : translate("watchCompanion.previously.scopeRange", { season: String(season), first, last });
}

function footnoteText(companion: WatchCompanion): string {
    if (companion.section === "just_said") {
        if (companion.justSaid.state !== "lines" || companion.justSaid.lines.length === 0) return "";
        return translate(companion.canSeek ? "watchCompanion.justSaid.hint" : "watchCompanion.justSaid.guestNote");
    }
    if (companion.section === "so_far" && !companion.canSeek) return `${translate("watchCompanion.footer.plain")} ${translate("watchCompanion.justSaid.guestNote")}`;
    const kinds: readonly RecapKind[] = companion.section === "so_far" ? ["so_far"] : ["previously", "last_season"];
    const hasText = companion.earlier !== undefined || kinds.some(kind => (companion.recap?.sentences(kind).length ?? 0) > 0);
    return translate(hasText ? "watchCompanion.footer.checkLine" : "watchCompanion.footer.plain");
}

/** The panel is in the player only while it is open. */
export interface CompanionPanel {
    /** Catch Up in the transport row, or Just said where the library writes no recaps. */
    readonly button: HTMLButtonElement;
    readonly isOpen: boolean;
    open(): void;
    close(): void;
    /** Follows the playback on screen, and the button with it. */
    update(): void;
    /** Draws the panel afresh, as when a language lands. */
    draw(): void;
    key(key: string): void;
    /** True once after the panel closed: focus goes back to the button. */
    takeReturn(): boolean;
    destroy(): void;
}

export function mountCompanionPanel(player: HTMLElement, host: WatchCompanionHost & { open(): void; changed(): void }): CompanionPanel {
    const companion = new WatchCompanion(host, () => {
        draw();
        host.changed();
    });
    const trigger = transportButton("companion", () => host.open(), true);
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.hidden = true;
    const element = el("div", "player-hud");
    const panel = el("section", "player-menu companion");
    panel.setAttribute("role", "dialog");
    const tabs = el("div", "companion-tabs");
    tabs.setAttribute("role", "group");
    const scope = el("p", "companion-scope");
    const header = el("div", "companion-header");
    header.append(tabs, scope);
    const rows = el("div", "companion-rows");
    const footnote = el("p", "companion-footnote");
    panel.append(header, rows, footnote);
    element.append(panel);

    let drawnOpening = 0;
    /** Until when text moves focus. Undefined once the viewer pressed a key. */
    let textDeadline: number | undefined;
    let drawnCanSeek = false;
    let wasOpen = false;
    let wasPaging = false;
    let returning = false;

    const tabId = (section: CompanionSection): string => `companion-tab-${section}`;
    const focusedId = (): string | undefined => document.activeElement instanceof HTMLElement && panel.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
    const find = (id: string): HTMLButtonElement | undefined => Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(node => node.dataset.focus === id);

    function button(id: string, className: string, act?: () => void): HTMLButtonElement {
        const node = el("button", className);
        node.type = "button";
        node.tabIndex = -1;
        node.dataset.focus = id;
        if (act !== undefined) node.addEventListener("click", act);
        return node;
    }

    function symbol(svg: string, className = ""): HTMLElement {
        const node = el("span", `companion-symbol ${className}`.trim());
        node.setAttribute("aria-hidden", "true");
        node.innerHTML = svg;
        return node;
    }

    /** One sentence of a recap. Select shows the subtitle line it rests on. So far adds the way to that moment below it. */
    function sentenceRows(sentences: readonly WatchRecapSentence[], prefix: string, showsSeason: boolean, canJump = false): void {
        for (const [index, sentence] of sentences.entries()) {
            const id = `companion-${prefix}-${index}`;
            const { line } = sentence;
            const open = line !== undefined && companion.openRow === id;
            const node = button(id, open ? "companion-row companion-row-open" : "companion-row", line === undefined ? undefined : () => companion.toggleRow(id));
            const copy = el("span", "companion-row-copy");
            if (line === undefined && sentence.episode !== undefined) copy.append(el("span", "companion-caption", translate("watchCompanion.bullet.episodeDescription")));
            copy.append(el("span", "companion-text", isolated(sentence.text)));
            if (open) {
                const cited = el("span", "companion-cited");
                const caption = citedLine(sentence, showsSeason);
                if (caption !== undefined) cited.append(el("span", "companion-caption", caption));
                cited.append(el("span", "companion-quote", quote(line.text)));
                copy.append(cited);
            }
            node.append(el("span", showsSeason ? "companion-label companion-label-season" : "companion-label", rowLabel(sentence, showsSeason)), copy);
            if (line !== undefined) {
                node.setAttribute("aria-expanded", String(open));
                node.append(symbol(chevronForwardIcon(), open ? "companion-turn-up" : "companion-turn-down"));
            }
            if (open && canJump) {
                const jump = button("companion-jump", "companion-pill companion-pill-on companion-jump", () => companion.playFrom(line.startSeconds));
                labelWithSymbol(jump, playIcon(), translate("watchCompanion.soFar.jump", { time: time(line.startSeconds) }), { size: 43, gap: 11 });
                const opened = el("div", "companion-opened");
                opened.append(node, jump);
                rows.append(opened);
            } else rows.append(node);
        }
    }

    function status(text: string): void {
        const node = el("p", "companion-status", text);
        node.setAttribute("role", "status");
        rows.append(node);
    }

    function message(text: string): void {
        const node = el("p", "companion-notice", text);
        node.setAttribute("role", "status");
        rows.append(node);
    }

    /** A text on its way: what is being done for it, over rows that hold its place. The first read usually answers at once, so its wait holds back a moment. */
    function waiting(title: string, firstRead: boolean, help?: string): void {
        const node = el("div", firstRead ? "companion-wait companion-wait-first" : "companion-wait");
        const words = el("div", "companion-wait-words");
        words.setAttribute("role", "status");
        words.append(el("p", "companion-wait-title", title));
        if (help !== undefined) words.append(el("p", "companion-wait-help", help));
        node.append(words);
        for (let row = 0; row < 3; row++) {
            const bars = el("div", "companion-wait-row");
            bars.setAttribute("aria-hidden", "true");
            bars.append(el("span", "companion-wait-bar"), el("span", "companion-wait-bar"), el("span", "companion-wait-bar"));
            node.append(bars);
        }
        rows.append(node);
    }

    function notice(recap: RecapReader, kind: RecapKind): void {
        const state = recap.status(kind);
        switch (state) {
            case "ready": return;
            case "loading":
            case "writing": return waiting(translate(WRITING[kind]), state === "loading", translate("watchCompanion.state.preparingHelp"));
            case "too_early": return message(translate("watchCompanion.soFar.tooEarly"));
            case "empty": return message(translate(EMPTY[kind]));
            case "no_subtitles": return message(translate("watchCompanion.justSaid.noSubtitles"));
            case "off": return message(translate("watchCompanion.state.off"));
            case "failed": return message(translate("watchCompanion.state.failed"));
            case "retry": {
                message(translate("watchCompanion.state.failed"));
                // The button goes as the recap is asked for again.
                const again = button("companion-retry", "companion-pill companion-pill-on companion-retry", () => {
                    find(tabId(companion.section))?.focus();
                    recap.retry(kind);
                });
                again.textContent = translate("shell.errorView.tryAgain");
                rows.append(again);
            }
        }
    }

    function translation(recap: RecapReader, kind: RecapKind): void {
        const note = recap.translationNote(kind);
        if (note === undefined) return;
        status(note.state === "translated" ? translate("watchCompanion.translation.from", { language: languageName(note.from) ?? note.from })
            : translate(note.state === "failed" ? "watchCompanion.translation.failed" : "watchCompanion.translation.translating"));
    }

    function wideRow(id: string, label: string, act: () => void): HTMLButtonElement {
        const node = button(id, "companion-row companion-row-wide", act);
        node.append(el("span", "companion-wide-label", label));
        rows.append(node);
        return node;
    }

    function lastSeason(recap: RecapReader, section: WatchRecapSection): void {
        const open = companion.isLastSeasonOpen;
        const { range } = section;
        const row = wideRow("companion-last-season", range === undefined ? translate("watchCompanion.lastSeason.title") : translate("detail.season", { number: String(range.season) }), () => companion.toggleLastSeason());
        row.setAttribute("aria-expanded", String(open));
        if (range !== undefined) {
            const count = Math.max(1, range.lastEpisode - range.firstEpisode + 1);
            row.append(el("span", "companion-meta", open ? translate("watchCompanion.lastSeason.expandedMeta", { count }) : translate("watchCompanion.lastSeason.collapsedMeta", { count })));
        }
        row.append(symbol(chevronForwardIcon(), open ? "companion-turn-up" : "companion-turn-down"));
        if (!open) return;
        sentenceRows(recap.sentences("last_season"), "last_season", true);
        notice(recap, "last_season");
        translation(recap, "last_season");
    }

    function previously(recap: RecapReader): void {
        const season = recap.section("last_season");
        const showsSeason = season !== undefined && isOffered(season);
        sentenceRows(recap.sentences("previously"), "previously", false);
        if (recap.status("previously") !== "empty" || !showsSeason) notice(recap, "previously");
        translation(recap, "previously");
        if (showsSeason) lastSeason(recap, season);
        if (recap.hasEarlierEpisodes) wideRow("companion-earlier", translate("watchCompanion.previously.earlierButton"), () => companion.showEarlier()).append(symbol(chevronForwardIcon(), "companion-forward"));
    }

    function earlierPages(earlier: EarlierEpisodes): void {
        wideRow("companion-back", translate("watchCompanion.previously.backToRecap"), () => companion.closeEarlier()).prepend(symbol(chevronBackwardIcon(), "companion-backward"));
        for (const { episode, sentences } of earlier.episodes) sentenceRows(sentences, episode.id, false);
        if (earlier.episodes.length === 0) {
            if (earlier.loading) waiting(translate("watchCompanion.previously.earlierLoading"), true);
            else if (!earlier.failed) status(translate("watchCompanion.previously.earlierEmpty"));
        }
        if (earlier.failed) status(translate("watchCompanion.previously.earlierFailed"));
        // Stays while the next page loads: it holds the viewer's focus.
        if (earlier.nextCursor !== undefined || earlier.failed) {
            wideRow("companion-more", translate(earlier.loading ? "watchCompanion.previously.earlierLoading" : earlier.failed ? "shell.errorView.tryAgain" : "watchCompanion.previously.earlierButton"), () => companion.showMoreEarlier());
        }
    }

    function justSaid(): void {
        const said = companion.justSaid;
        if (said.state === "loading") return waiting(translate("watchCompanion.justSaid.preparing"), true);
        if (said.state !== "lines") return message(translate(said.state === "failed" ? "watchCompanion.justSaid.failed" : "watchCompanion.justSaid.noSubtitles"));
        if (said.lines.length === 0) return message(translate("watchCompanion.justSaid.empty"));
        for (const [index, line] of said.lines.entries()) {
            const at = time(line.startSeconds);
            const label = el("span", "companion-label", at), copy = el("span", "companion-row-copy companion-text", quote(line.text));
            if (companion.canSeek) {
                // A second of lead-in, so the line is not cut off.
                const node = button(`companion-line-${index}`, "companion-row companion-line", () => companion.playFrom(line.startSeconds - 1));
                node.setAttribute("aria-label", translate("watchCompanion.justSaid.replayAria", { time: at, line: line.text }));
                node.append(label, copy, symbol(playIcon()));
                rows.append(node);
            } else {
                // A guest only reads, and a few lines need no scrolling.
                const node = el("div", "companion-row companion-line");
                node.append(label, copy);
                rows.append(node);
            }
        }
    }

    /** Where the text starts, or the newest line, which is the one the viewer missed. */
    function entryRow(): HTMLButtonElement | undefined {
        if (companion.section === "just_said") return companion.justSaid.state === "lines" ? find(`companion-line-${companion.justSaid.lines.length - 1}`) : undefined;
        return find(`companion-${companion.section}-0`) ?? find("companion-last-season");
    }

    /** Text is not swapped under the viewer's focus. Last season's text waits only for its own rows. */
    function noteReading(): void {
        if (!companion.isOpen || companion.section === "just_said") return;
        const id = focusedId();
        companion.recap?.setReading(companion.section, id !== undefined && !id.startsWith("companion-tab-"));
        const row = id?.startsWith("companion-previously-") || id?.startsWith("companion-last_season-") ? id : companion.openRow;
        if (companion.section === "previously") companion.recap?.setReading("last_season", row?.startsWith("companion-last_season-") === true);
    }

    function drawTrigger(): void {
        const kind = companion.button;
        trigger.hidden = kind === undefined;
        if (kind === undefined) return;
        // The symbol's own SF Symbol frame, which sets the pill's width.
        trigger.style.setProperty("--player-symbol-size", kind === "recaps" ? "29px" : "34px");
        labelWithSymbol(trigger, kind === "recaps" ? transportSparklesIcon() : transportQuoteIcon(), translate(kind === "recaps" ? "watchCompanion.button" : "watchCompanion.tabs.justSaid"));
    }

    function draw(): void {
        drawTrigger();
        const open = companion.isOpen;
        trigger.setAttribute("aria-expanded", String(open));
        if (!open) {
            if (wasOpen) returning = true;
            element.remove();
            wasOpen = false;
            textDeadline = undefined;
            wasPaging = false;
            return;
        }
        if (!element.isConnected) player.append(element);
        const held = focusedId();
        const opened = !wasOpen || companion.opening !== drawnOpening;
        wasOpen = true;
        drawnOpening = companion.opening;
        drawnCanSeek = companion.canSeek;
        panel.setAttribute("aria-label", translate("watchCompanion.title"));
        tabs.setAttribute("aria-label", translate("watchCompanion.tabs.label"));
        tabs.replaceChildren(...companion.sections.map(section => {
            const current = section === companion.section;
            const node = button(tabId(section), current ? "companion-pill companion-pill-on" : "companion-pill", () => companion.select(section));
            node.textContent = translate(TABS[section]);
            node.setAttribute("aria-pressed", String(current));
            return node;
        }));
        scope.textContent = scopeText(companion);
        footnote.textContent = footnoteText(companion);
        rows.replaceChildren();
        const { recap, earlier } = companion;
        if (companion.section === "just_said") justSaid();
        else if (recap !== undefined && companion.section === "so_far") {
            if (recap.writesSoFarUpTo !== undefined) status(translate("watchCompanion.soFar.writingUpTo", { time: time(recap.writesSoFarUpTo) }));
            else if (recap.newerSoFarFailed) status(translate("watchCompanion.state.failed"));
            sentenceRows(recap.sentences("so_far"), "so_far", false, companion.canSeek);
            notice(recap, "so_far");
            translation(recap, "so_far");
        } else if (earlier !== undefined) earlierPages(earlier);
        else if (recap !== undefined) previously(recap);
        placeFocus(held, opened);
        noteReading();
    }

    function placeFocus(held: string | undefined, opened: boolean): void {
        const tab = find(tabId(companion.section));
        if (opened) {
            rows.scrollTop = 0;
            textDeadline = host.clock.now() + TEXT_LIMIT_MS;
        }
        const { earlier } = companion;
        const paging = earlier !== undefined;
        let target = opened || held === undefined ? tab : find(held);
        // The button that turned the page is gone with it.
        if (!opened && paging !== wasPaging) target = find(paging ? "companion-back" : "companion-earlier") ?? tab;
        else if (target === undefined) {
            // The button that asked for the last page goes with it. The page starts where the viewer left off.
            const next = held === "companion-more" ? earlier?.episodes[earlier.newest] : undefined;
            target = (next === undefined ? undefined : find(`companion-${next.episode.id}-0`)) ?? (paging ? find("companion-back") : undefined) ?? tab;
        }
        wasPaging = paging;
        if (textDeadline !== undefined && companion.hasTextToEnter) {
            if (host.clock.now() < textDeadline) target = entryRow() ?? target;
            textDeadline = undefined;
        }
        if (target !== document.activeElement) target?.focus();
    }

    function key(pressed: string): void {
        // Focus is the viewer's from here on.
        textDeadline = undefined;
        const active = document.activeElement;
        if (pressed === "enter") {
            if (active instanceof HTMLButtonElement && panel.contains(active)) active.click();
            return;
        }
        if (pressed === "back") {
            // Back closes the subtitle line, then the older page, then the panel. From the jump it goes to its sentence.
            const row = companion.openRow;
            if (row !== undefined) {
                find(row)?.focus();
                companion.toggleRow(row);
            } else if (companion.earlier !== undefined) companion.closeEarlier();
            else companion.close();
            return;
        }
        const pills = Array.from(tabs.querySelectorAll("button"));
        const pill = pills.findIndex(node => node === active);
        if (pressed === "left" || pressed === "right") {
            if (pill >= 0) pills[pill + (pressed === "left" ? -1 : 1)]?.focus();
        } else if (pressed === "up" || pressed === "down") {
            const list = Array.from(rows.querySelectorAll("button"));
            const at = list.findIndex(node => node === active);
            if (pressed === "down") (pill >= 0 ? list[0] : list[at + 1])?.focus();
            else if (pill < 0) (at > 0 ? list[at - 1] : find(tabId(companion.section)))?.focus();
        }
        noteReading();
    }

    return {
        button: trigger,
        get isOpen() { return companion.isOpen; },
        open: () => companion.open(),
        close: () => companion.close(),
        update() {
            companion.update();
            drawTrigger();
            // A room can hand the viewer its transport, or take it away.
            if (companion.isOpen && companion.canSeek !== drawnCanSeek) draw();
        },
        draw,
        key,
        takeReturn() {
            const value = returning;
            returning = false;
            return value;
        },
        destroy: () => companion.destroy(),
    };
}
