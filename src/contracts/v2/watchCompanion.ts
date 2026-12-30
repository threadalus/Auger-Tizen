// What Watch Companion's reads and its recap request answer, as far as the player and the title page use them.
import { boolean, integer, nonEmptyString, object, optionalString, string, WireError } from "./wire.ts";

const RECAP_STATES = ["not_started", "preparing", "ready", "empty", "failed", "off"] as const;
const TRANSLATION_STATES = ["not_started", "preparing", "ready", "failed"] as const;
const DIALOGUE_STATES = ["ready", "preparing", "failed", "no_subtitles"] as const;

/** A state this app does not know shows nothing rather than something wrong. */
function known<T extends string>(raw: string, states: readonly T[], unknown: T): T {
    return states.find(state => state === raw) ?? unknown;
}

function present(value: unknown): boolean { return value !== undefined && value !== null; }

function array(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) throw new WireError(path, "an array");
    return value;
}

function optionalInteger(row: ReturnType<typeof object>, key: string, path: string): number | undefined {
    return present(row[key]) ? integer(row, key, path) : undefined;
}

function seconds(row: ReturnType<typeof object>, key: string, path: string): number {
    const value = row[key];
    if (typeof value !== "number" || !Number.isFinite(value)) throw new WireError(`${path}.${key}`, "a finite number");
    return Math.min(Math.max(value, 0), 1_000_000);
}

function list<T>(value: unknown, path: string, decode: (entry: unknown, path: string) => T): T[] {
    return present(value) ? array(value, path).map((entry, index) => decode(entry, `${path}[${index}]`)) : [];
}

export interface WatchCompanionCapability {
    /** The last lines spoken can be read. Needs no AI provider. */
    readonly justSaid: boolean;
    /** The viewer may ask for AI recaps. A library can still have them off, which only a read of one of its titles tells. */
    readonly recaps: boolean;
}

export function decodeWatchCompanionCapability(value: unknown): WatchCompanionCapability {
    const path = "watch_companion_capability";
    const row = object(value, path);
    const available = string(row, "state", path) === "available" && boolean(row, "allowed", path);
    return { justSaid: boolean(row, "just_said", path) && available, recaps: boolean(row, "recaps", path) && available };
}

export interface WatchRecapEpisode { readonly id: string; readonly season: number; readonly number: number }

/** The subtitle line a sentence of a recap rests on. */
export interface WatchRecapLine { readonly text: string; readonly startSeconds: number }

/** One sentence. `line` is absent when it rests on an episode's description, `episode` on a recap of the video playing. */
export interface WatchRecapSentence {
    readonly text: string;
    readonly episode?: WatchRecapEpisode | undefined;
    readonly line?: WatchRecapLine | undefined;
}

export interface WatchRecapTranslation { readonly state: (typeof TRANSLATION_STATES)[number]; readonly language: string }

export interface WatchRecapSection {
    readonly state: (typeof RECAP_STATES)[number];
    /** Why an empty section is empty. */
    readonly reason: string | undefined;
    readonly retryAfterSeconds: number | undefined;
    readonly language: string | undefined;
    readonly translation: WatchRecapTranslation | undefined;
    readonly sentences: readonly WatchRecapSentence[];
    readonly range: { readonly season: number; readonly firstEpisode: number; readonly lastEpisode: number } | undefined;
    /** So far: the point its sentences stand for, in whole seconds. */
    readonly upToSeconds: number | undefined;
    /** So far: false while an earlier stored point stands in. */
    readonly exact: boolean | undefined;
}

function decodeEpisode(value: unknown, path: string): WatchRecapEpisode {
    const row = object(value, path);
    return { id: nonEmptyString(row, "id", path), season: integer(row, "season", path), number: integer(row, "number", path) };
}

function decodeSentence(value: unknown, path: string): WatchRecapSentence {
    const row = object(value, path);
    const line = present(row.line) ? object(row.line, `${path}.line`) : undefined;
    return {
        text: string(row, "text", path),
        ...(present(row.episode) ? { episode: decodeEpisode(row.episode, `${path}.episode`) } : {}),
        ...(line === undefined ? {} : { line: { text: string(line, "text", `${path}.line`), startSeconds: seconds(line, "start_seconds", `${path}.line`) } }),
    };
}

function decodeTranslation(row: ReturnType<typeof object>, path: string): WatchRecapTranslation | undefined {
    const translation = present(row.translation) ? object(row.translation, `${path}.translation`) : undefined;
    return translation && { state: known(string(translation, "state", `${path}.translation`), TRANSLATION_STATES, "failed"), language: string(translation, "language", `${path}.translation`) };
}

function decodeSection(value: unknown, path: string): WatchRecapSection {
    const row = object(value, path);
    const state = known(string(row, "state", path), RECAP_STATES, "off");
    const range = present(row.range) ? object(row.range, `${path}.range`) : undefined;
    const events = list(row.events, `${path}.events`, decodeSentence);
    return {
        state,
        reason: optionalString(row, "reason", path),
        retryAfterSeconds: optionalInteger(row, "retry_after_seconds", path),
        language: optionalString(row, "language", path),
        translation: decodeTranslation(row, path),
        sentences: state === "off" ? [] : events.length > 0 ? events : list(row.bullets, `${path}.bullets`, decodeSentence),
        range: range && { season: integer(range, "season", `${path}.range`), firstEpisode: integer(range, "first_episode", `${path}.range`), lastEpisode: integer(range, "last_episode", `${path}.range`) },
        upToSeconds: optionalInteger(row, "up_to_seconds", path),
        exact: present(row.exact) ? boolean(row, "exact", path) : undefined,
    };
}

/** What Play starts for the profile. Only a title page's read has it. */
export interface WatchCompanionTarget {
    readonly contentId: string;
    readonly fileId: string;
    readonly resumeSeconds: number;
    /** The profile stopped this title, or its season, some days ago. */
    readonly catchUpSuggested: boolean;
}

export interface WatchCompanionRead {
    readonly target: WatchCompanionTarget | undefined;
    readonly earlierAvailable: boolean;
    readonly previously: WatchRecapSection;
    readonly lastSeason: WatchRecapSection;
    readonly soFar: WatchRecapSection | undefined;
}

export function decodeWatchCompanion(value: unknown): WatchCompanionRead {
    const path = "watch_companion";
    const row = object(value, path);
    const target = present(row.target) ? object(row.target, `${path}.target`) : undefined;
    return {
        target: target && {
            contentId: nonEmptyString(target, "content_id", `${path}.target`), fileId: nonEmptyString(target, "file_id", `${path}.target`),
            resumeSeconds: seconds(target, "resume_seconds", `${path}.target`), catchUpSuggested: boolean(target, "catch_up_suggested", `${path}.target`),
        },
        earlierAvailable: present(row.earlier_available) && boolean(row, "earlier_available", path),
        previously: decodeSection(row.previously, `${path}.previously`),
        lastSeason: decodeSection(row.last_season, `${path}.last_season`),
        soFar: present(row.so_far) ? decodeSection(row.so_far, `${path}.so_far`) : undefined,
    };
}

/** One earlier episode: its stored events, else its description. */
export interface WatchEarlierEpisode {
    readonly episode: WatchRecapEpisode;
    /** The recapped episodes have one. */
    readonly title: string | undefined;
    readonly sentences: readonly WatchRecapSentence[];
    /** Where its events stand in the app's language, when they were written in another. */
    readonly translation: WatchRecapTranslation | undefined;
}
export interface WatchEarlierPage { readonly items: readonly WatchEarlierEpisode[]; readonly nextCursor: string | undefined }

export function decodeWatchCompanionEarlier(value: unknown): WatchEarlierPage {
    const path = "watch_companion_earlier";
    const row = object(value, path);
    const items = array(row.items, `${path}.items`).map((entry, index) => {
        const at = `${path}.items[${index}]`;
        const item = object(entry, at);
        const episode = decodeEpisode(item.episode, `${at}.episode`);
        const events = list(item.events, `${at}.events`, decodeSentence);
        const synopsis = optionalString(item, "synopsis", at);
        return { episode, title: optionalString(object(item.episode, `${at}.episode`), "title", `${at}.episode`), translation: decodeTranslation(item, at), sentences: (events.length > 0 || synopsis === undefined ? events : [{ text: synopsis }]).map(sentence => ({ ...sentence, episode })) };
    });
    const page = present(row.page) ? object(row.page, `${path}.page`) : undefined;
    return { items, nextCursor: page !== undefined && boolean(page, "has_more", `${path}.page`) ? nonEmptyString(page, "next_cursor", `${path}.page`) : undefined };
}

export interface WatchDialogueLines {
    readonly state: (typeof DIALOGUE_STATES)[number];
    readonly lines: readonly WatchRecapLine[];
    readonly language: string | undefined;
    /** The lines are in another language than the one asked for. */
    readonly fallback: boolean;
}

export function decodeWatchDialogueLines(value: unknown): WatchDialogueLines {
    const path = "watch_dialogue_lines";
    const row = object(value, path);
    return {
        state: known(string(row, "state", path), DIALOGUE_STATES, "failed"),
        lines: array(row.lines, `${path}.lines`).map((entry, index) => {
            const at = `${path}.lines[${index}]`;
            const line = object(entry, at);
            return { text: string(line, "text", at), startSeconds: seconds(line, "start_seconds", at) };
        }),
        language: optionalString(row, "language", path),
        fallback: present(row.fallback) && boolean(row, "fallback", path),
    };
}

export interface WatchRecapReceipt {
    readonly section: WatchRecapSection;
    /** How long the server asks to wait before reading again. */
    readonly retryAfterSeconds: number | undefined;
}

export function decodeWatchRecapReceipt(value: unknown, _status?: number, retryAfterSeconds?: number): WatchRecapReceipt {
    return { section: decodeSection(value, "watch_recap"), retryAfterSeconds };
}
