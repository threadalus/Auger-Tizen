// The words and pieces around a recap that the player's panel and the title page's Catch Me Up share.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion):
// iosApp/iosApp/Screens/Companion/CompanionText.swift, RecapWaiting.swift and tvOS/Screens/Companion/TVCompanionStyles.swift.
import type { WatchRecapSection } from "../contracts/v2/watchCompanion.ts";
import { isolated } from "../i18n/direction.ts";
import { localizeNumerals } from "../i18n/format.ts";
import { type MessageKey, textLanguage, translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { clockText } from "./playerText.ts";
import type { RecapKind, RecapReader, RecapStatus } from "./recapReader.ts";
import { languageName } from "./trackLabels.ts";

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
export function quote(text: string): string {
    const [open, close] = QUOTES[textLanguage()] ?? ["“", "”"];
    return `${open}${isolated(text.trim())}${close}`;
}

export const time = (seconds: number): string => localizeNumerals(clockText(seconds));

/** What a recap says while it has no text. Undefined when it has. */
export interface RecapNotice {
    readonly title: string;
    /** The text is on its way. The first read usually answers at once, so its wait holds back a moment. */
    readonly wait?: "first_read" | "writing";
    readonly canRetry: boolean;
}

export function recapNotice(status: RecapStatus, kind: RecapKind): RecapNotice | undefined {
    switch (status) {
        case "ready": return undefined;
        case "loading": return { title: translate(WRITING[kind]), wait: "first_read", canRetry: false };
        case "writing": return { title: translate(WRITING[kind]), wait: "writing", canRetry: false };
        case "too_early": return { title: translate("watchCompanion.soFar.tooEarly"), canRetry: false };
        case "empty": return { title: translate(EMPTY[kind]), canRetry: false };
        case "no_subtitles": return { title: translate("watchCompanion.justSaid.noSubtitles"), canRetry: false };
        case "off": return { title: translate("watchCompanion.state.off"), canRetry: false };
        case "failed":
        case "retry": return { title: translate("watchCompanion.state.failed"), canRetry: status === "retry" };
    }
}

export function lastSeasonTitle(section: WatchRecapSection | undefined): string {
    return section?.range === undefined ? translate("watchCompanion.lastSeason.title") : translate("detail.season", { number: String(section.range.season) });
}

export function lastSeasonMeta(section: WatchRecapSection | undefined, open: boolean): string | undefined {
    const range = section?.range;
    if (range === undefined) return undefined;
    const count = Math.max(1, range.lastEpisode - range.firstEpisode + 1);
    return open ? translate("watchCompanion.lastSeason.expandedMeta", { count }) : translate("watchCompanion.lastSeason.collapsedMeta", { count });
}

export function companionButton(id: string, className: string, act?: () => void): HTMLButtonElement {
    const node = el("button", className);
    node.type = "button";
    node.tabIndex = -1;
    node.dataset.focus = id;
    if (act !== undefined) node.addEventListener("click", act);
    return node;
}

export function companionSymbol(svg: string, className = ""): HTMLElement {
    const node = el("span", `companion-symbol ${className}`.trim());
    node.setAttribute("aria-hidden", "true");
    node.innerHTML = svg;
    return node;
}

/** A line of its own that says how the recap stands. */
export function statusLine(text: string, className = "companion-status"): HTMLElement {
    const node = el("p", className, text);
    node.setAttribute("role", "status");
    return node;
}

/** A text on its way: what is being done for it, over rows that hold its place. */
export function waitRows(title: string, firstRead: boolean, help?: string, rows = 3): HTMLElement {
    const node = el("div", firstRead ? "companion-wait companion-wait-first" : "companion-wait");
    const words = el("div", "companion-wait-words");
    words.setAttribute("role", "status");
    words.append(el("p", "companion-wait-title", title));
    if (help !== undefined) words.append(el("p", "companion-wait-help", help));
    node.append(words);
    for (let row = 0; row < rows; row++) {
        const bars = el("div", "companion-wait-row");
        bars.setAttribute("aria-hidden", "true");
        bars.append(el("span", "companion-wait-bar"), el("span", "companion-wait-bar"), el("span", "companion-wait-bar"));
        node.append(bars);
    }
    return node;
}

/** How a recap stands in the app's language. With a translation it is one button that switches to the original and back, so focus stays on it. */
export function translationRow(recap: RecapReader, kind: RecapKind, id: string): { readonly nodes: readonly HTMLElement[]; readonly button?: HTMLButtonElement } {
    const note = recap.translationNote(kind);
    if (note === undefined) return { nodes: [] };
    if (note.state === "translating" || note.state === "failed") return { nodes: [statusLine(translate(note.state === "failed" ? "watchCompanion.translation.failed" : "watchCompanion.translation.translating"))] };
    const original = note.state === "original";
    const button = companionButton(id, "companion-row companion-original", () => recap.showOriginal(!original));
    button.setAttribute("aria-busy", String(recap.loadsOriginal));
    if (note.state === "translated") button.append(el("span", "companion-original-from", translate("watchCompanion.translation.from", { language: languageName(note.from) ?? note.from })));
    button.append(el("span", "companion-original-switch", translate(original ? "watchCompanion.translation.showTranslation" : "watchCompanion.translation.showOriginal")));
    return { nodes: recap.originalFailed ? [button, statusLine(translate("watchCompanion.translation.originalFailed"))] : [button], button };
}
