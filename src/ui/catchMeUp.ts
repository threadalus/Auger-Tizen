// Catch Me Up on a title page: whether it is offered for what Play starts, and the recap it opens.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion)
// iosApp/iosApp/Screens/Companion/CatchMeUpOffers.swift and CatchMeUpModel.swift.
//
// Checking whether to offer it only reads. Opening it asks for the recaps it shows that are not written, once each, and Try
// Again asks for one of them again. Nothing else does: Apple also asks when the viewer opens Last season or an episode.
import { type Clock, sleep } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { watchCompanionOperations as watch } from "../api/watchCompanionOperations.ts";
import type { WatchEarlierEpisode, WatchRecapSentence } from "../contracts/v2/watchCompanion.ts";
import { shownLanguage } from "../i18n/language.ts";
import { busySeconds, isAbout, isOffered, lossOf, type RecapKind, RecapReader, type RecapStatus, recapsAreOff } from "../player/recapReader.ts";
import type { AuthorizedSpec, NativeSession } from "../session/session.ts";

/** The movie or episode Play starts, and the file it starts. */
export interface CatchMeUpTitle {
    readonly contentId: string;
    readonly fileId: string;
    readonly isMovie: boolean;
    readonly season: number | undefined;
    readonly episode: number | undefined;
    /** "S01E04", or the air date for a series named by date. */
    readonly code: string | undefined;
    /** "S1·E4", as the page's menus write it. */
    readonly menuCode: string | undefined;
    readonly name: string;
    /** Where Play resumes. */
    readonly resumeSeconds: number | undefined;
    /** False when the position was saved on another cut: Play starts this one at 0, and a recap up to that point would tell more of it than the viewer has seen. */
    readonly savedPositionApplies: boolean;
    /** The saved position and watched state, which change what there is to recap. */
    readonly watched: string;
}

/** Focus running along the episodes changes the title with every step. */
const READ_DELAY_MS = 350;
const RETRY_SECONDS = 3;
/** How long stored text may take and still be there as the panel opens, so that focus starts on it. */
const TEXT_LIMIT_MS = 450;
const TICK_MS = 25;
const aborted = (): ApiError => new ApiError({ kind: "aborted" });

export interface CatchMeUpHost {
    readonly session: NativeSession;
    readonly clock: Clock;
    /** Undefined while the page does not know the file, and for what has no recap. */
    title(): CatchMeUpTitle | undefined;
    show(): void;
    close(): void;
    changed(): void;
}

export class CatchMeUp {
    private readonly host: CatchMeUpHost;
    private started = false;
    /** The title the answer below is about, with the profile it was read for. */
    private key: string | undefined;
    private readonly answers = new Map<string, boolean>();
    /** Whether the server writes recaps for this profile, read as the page opens. */
    private writesRecaps: Promise<boolean> = Promise.resolve(false);
    private visit: AbortController | undefined;
    private off = false;
    private reading: AbortController | undefined;
    /** Read before its panel shows. */
    private opening: { readonly recap: CatchMeUpRecap; readonly task: AbortController } | undefined;
    private shown: CatchMeUpRecap | undefined;

    constructor(host: CatchMeUpHost) { this.host = host; }

    /** Never for another title than Play starts at this moment. */
    get offered(): boolean {
        const title = this.host.title();
        return title !== undefined && !this.off && this.answers.get(this.keyOf(title)) === true;
    }

    /** The episode it is offered for. */
    get menuCode(): string | undefined { return this.host.title()?.menuCode; }

    /** The recap on screen. */
    get recap(): CatchMeUpRecap | undefined { return this.shown; }

    start(): void {
        if (this.started) return;
        this.started = true;
        const { signal } = this.visit = new AbortController();
        this.writesRecaps = this.ask(watch.capability, signal).then(capability => capability?.recaps === true);
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.visibility);
        this.follow();
    }

    /** The page left the screen, or its profile is gone. */
    stop(): void {
        this.started = false;
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.visibility);
        this.visit?.abort();
        this.reading?.abort();
        this.close();
        this.key = undefined;
        this.answers.clear();
        this.off = false;
    }

    /** Follows what Play starts. Another episode, file or profile ends the work for the one before. */
    follow(): void {
        if (!this.started) return;
        const title = this.host.title();
        const active = this.shown ?? this.opening?.recap;
        if (active !== undefined && title !== undefined && active.isFor(title, this.host.session.authorityGeneration)) return;
        if (this.shown !== undefined) return this.host.close();
        this.close();
        const key = title === undefined ? undefined : this.keyOf(title);
        if (key === this.key) return;
        this.key = key;
        this.reading?.abort();
        if (title === undefined || key === undefined || this.off || this.answers.has(key) || title.season === 0) return;
        void this.read(title, key, (this.reading = new AbortController()).signal);
    }

    /** The viewer chose it. The panel opens on its text when that is stored. */
    open(): void {
        const title = this.host.title();
        if (!this.started || title === undefined || !this.offered || this.shown !== undefined || this.opening !== undefined) return;
        const { session, clock } = this.host;
        const recap = new CatchMeUpRecap(title, session, clock, () => { if (this.shown === recap) this.host.changed(); });
        const task = new AbortController();
        this.opening = { recap, task };
        void (async () => {
            for (let waited = 0; waited < TEXT_LIMIT_MS && !recap.reader.hasAnswered; waited += TICK_MS) await sleep(clock, TICK_MS, task.signal, aborted);
            this.opening = undefined;
            this.shown = recap;
            this.host.show();
        })().catch(() => undefined);
    }

    /** Ends the recap and what it still reads. What it found out about the title decides whether it is offered again. */
    close(): void {
        this.opening?.task.abort();
        this.opening?.recap.destroy();
        this.opening = undefined;
        const recap = this.shown;
        if (recap === undefined) return;
        this.shown = undefined;
        if (!recap.hasSomething) this.answers.set(this.keyOf(recap.title), false);
        recap.destroy();
    }

    private keyOf(title: CatchMeUpTitle): string {
        return JSON.stringify([this.host.session.authorityGeneration, title.contentId, title.fileId, title.savedPositionApplies, title.watched]);
    }

    private readonly visibility = (): void => {
        const reader = (this.shown ?? this.opening?.recap)?.reader;
        if (document.hidden) reader?.suspend();
        else reader?.resume();
    };

    private async read(title: CatchMeUpTitle, key: string, signal: AbortSignal): Promise<void> {
        try { await sleep(this.host.clock, READ_DELAY_MS, signal, aborted); } catch { return; }
        if (!await this.writesRecaps || signal.aborted) return;
        const answer = await this.ask(() => watch.companion({ contentId: title.contentId, fileId: title.fileId, titlePage: true, appLanguage: shownLanguage() }), signal);
        if (answer === undefined) return;
        if (recapsAreOff(answer)) { this.off = true; return; }
        const something = isOffered(answer.previously) || isOffered(answer.lastSeason) || (title.savedPositionApplies && isOffered(answer.soFar));
        const offered = isAbout(answer.target, title) && answer.target.catchUpSuggested && something;
        this.answers.set(key, offered);
        if (offered) this.host.changed();
    }

    /** Sends a free read until the server answers. The page is as it was until then. Undefined when it refused, or nobody waits any more. */
    private async ask<T>(spec: () => AuthorizedSpec<T>, signal: AbortSignal): Promise<T | undefined> {
        const { session, clock } = this.host;
        try {
            for (let failures = 0; ; failures++) {
                try {
                    const answer = await session.call({ ...spec(), signal });
                    return signal.aborted ? undefined : answer;
                } catch (error) {
                    if (signal.aborted || lossOf(error) !== undefined || (error instanceof ApiError && error.status === 422)) return undefined;
                    await sleep(clock, Math.max(Math.min((failures + 1) * RETRY_SECONDS, 60), busySeconds(error) ?? 0) * 1000, signal, aborted);
                }
            }
        } catch { return undefined; }
    }
}

/** One stop on the timeline. */
export interface CatchMeUpStop {
    readonly id: string;
    /** `current` is where the viewer stopped. */
    readonly kind: "last_season" | "episode" | "current";
    readonly season: number | undefined;
    readonly number: number | undefined;
    readonly name?: string | undefined;
    /** What the timeline says of it. */
    readonly summary: readonly string[];
    /** The longer read behind it. Empty when there is none. */
    readonly sentences: readonly WatchRecapSentence[];
}

export const LAST_SEASON_STOP = "last-season";
export const CURRENT_STOP = "current";
const KIND_OF: Readonly<Record<CatchMeUpStop["kind"], RecapKind>> = { last_season: "last_season", episode: "previously", current: "so_far" };

/** The recaps of one title: the season's earlier episodes, oldest first, then the title itself up to where the viewer stopped. */
export class CatchMeUpRecap {
    readonly title: CatchMeUpTitle;
    readonly reader: RecapReader;
    private readonly session: NativeSession;
    private readonly generation: number;
    private readonly changed: () => void;
    private episodes: readonly WatchEarlierEpisode[] = [];
    private hasEpisodes = false;
    /** Whether `episodes` are as written. Undefined until they were read. */
    private episodesOriginal: boolean | undefined;
    private openId: string | undefined;
    private line: number | undefined;
    private opened = 0;

    constructor(title: CatchMeUpTitle, session: NativeSession, clock: Clock, changed: () => void) {
        this.title = title;
        this.session = session;
        this.generation = session.authorityGeneration;
        this.changed = changed;
        this.reader = new RecapReader({
            session, clock, changed,
            source: () => title,
            afterRead: signal => this.readEpisodes(signal),
            lost: () => {
                this.episodes = [];
                changed();
            },
        });
        // Opening it is the one time that asks for what is missing. The server says which of these the title has.
        this.reader.want([...(title.savedPositionApplies ? ["so_far" as const] : []), ...(title.isMovie ? [] : ["previously" as const, "last_season" as const])]);
    }

    destroy(): void { this.reader.destroy(); }

    isFor(title: CatchMeUpTitle, generation: number): boolean {
        return generation === this.generation && title.contentId === this.title.contentId && title.fileId === this.title.fileId;
    }

    /** False once the server said that there is nothing to recap here, or that the viewer may not. */
    get hasSomething(): boolean {
        if (this.reader.isLost) return false;
        return this.reader.section("previously") === undefined || (["so_far", "previously", "last_season"] as const).some(kind => isOffered(this.reader.section(kind)));
    }

    // --- the timeline ---

    get stops(): readonly CatchMeUpStop[] { return [...this.lastSeasonStop(), ...this.episodeStops(), ...this.currentStop()]; }

    /** The stop whose longer read shows. */
    get openStop(): CatchMeUpStop | undefined { return this.openId === undefined ? undefined : this.stops.find(stop => stop.id === this.openId); }

    /** Counts the times the viewer opened a stop. Each opening starts at its first sentence. */
    get openings(): number { return this.opened; }

    openStopWith(id: string | undefined): void {
        if (id !== undefined) this.opened++;
        this.openId = id;
        this.line = undefined;
        this.changed();
    }

    /** The sentence whose subtitle line shows. */
    get openLine(): number | undefined { return this.line; }

    toggleLine(index: number): void {
        this.line = this.line === index ? undefined : index;
        this.changed();
    }

    /** The viewer is on the text of this stop, or on none. It stays as it is meanwhile. */
    setReading(stop: CatchMeUpStop | undefined): void {
        const on = stop === undefined ? undefined : KIND_OF[stop.kind];
        for (const kind of ["so_far", "previously", "last_season"] as const) this.reader.setReading(kind, kind === on);
    }

    get hasText(): boolean { return this.stops.some(stop => stop.summary.length > 0 || stop.sentences.length > 0); }

    /** The earlier episodes while they have nothing to read. Undefined when they have, or when there are none. */
    get previouslyStatus(): RecapStatus | undefined {
        if (this.title.isMovie) return undefined;
        const status = this.reader.status("previously");
        if (status === "ready") return this.hasEpisodes ? undefined : "loading";
        // On a season's first episode Last season stands in for it. A video without subtitles says that instead.
        if (status === "empty") return this.stops.length === 0 && this.reader.status("so_far") !== "no_subtitles" ? "empty" : undefined;
        return status;
    }

    /** The recaps that speak for the translation of the timeline. One can still be translating, or have failed, beside one that is translated. */
    get translatedKinds(): readonly RecapKind[] {
        const notes = (["previously", "so_far"] as const).map(kind => ({ kind, state: this.reader.translationNote(kind)?.state }));
        return [notes.find(note => note.state === "translating"), notes.find(note => note.state === "failed"), notes.find(note => note.state === "translated" || note.state === "original")]
            .flatMap(note => note === undefined ? [] : [note.kind]);
    }

    private lastSeasonStop(): CatchMeUpStop[] {
        const section = this.reader.section("last_season");
        if (!isOffered(section)) return [];
        return [{ id: LAST_SEASON_STOP, kind: "last_season", season: section?.range?.season, number: undefined, summary: [], sentences: this.reader.sentences("last_season") }];
    }

    /** The episodes the recap cites and the ones it read but left out. */
    private episodeStops(): CatchMeUpStop[] {
        if (this.title.isMovie || this.reader.status("previously") !== "ready" || !this.hasEpisodes) return [];
        const cited = new Map<string, WatchRecapSentence[]>();
        const stops = new Map<string, CatchMeUpStop>();
        for (const sentence of this.reader.sentences("previously")) {
            const { episode } = sentence;
            if (episode === undefined) continue;
            cited.set(episode.id, [...cited.get(episode.id) ?? [], sentence]);
            stops.set(episode.id, { id: episode.id, kind: "episode", season: episode.season, number: episode.number, summary: [], sentences: [] });
        }
        for (const { episode, title } of this.episodes) stops.set(episode.id, { id: episode.id, kind: "episode", season: episode.season, number: episode.number, name: title, summary: [], sentences: [] });
        return Array.from(stops.values(), stop => {
            const own = this.episodes.find(item => item.episode.id === stop.id);
            const summary = cited.get(stop.id) ?? [];
            // Reading an episode never asks for its translation, so until there is one the recap's own sentences, which are translated, stand in.
            const readable = own !== undefined && (this.reader.showsOriginal || own.translation === undefined || own.translation.state === "ready" || summary.length === 0);
            return { ...stop, summary: summary.map(sentence => sentence.text), sentences: readable ? own.sentences : summary };
        }).sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.number ?? 0) - (b.number ?? 0));
    }

    private currentStop(): CatchMeUpStop[] {
        const { title, reader } = this;
        if (!title.savedPositionApplies || (!isOffered(reader.section("so_far")) && reader.status("so_far") !== "ready")) return [];
        const sentences = reader.sentences("so_far");
        return [{ id: CURRENT_STOP, kind: "current", season: title.season, number: title.episode, summary: sentences.map(sentence => sentence.text), sentences }];
    }

    /** What the server noted of each episode the recap covers. */
    private async readEpisodes(signal: AbortSignal): Promise<void> {
        if (this.title.isMovie || this.reader.section("previously")?.state !== "ready") return;
        const original = this.reader.showsOriginal;
        if (this.episodesOriginal === original) return;
        try {
            const page = await this.session.call({ ...watch.earlier({ contentId: this.title.contentId, fileId: this.title.fileId, recapped: { appLanguage: shownLanguage(), original } }), signal });
            if (signal.aborted) throw aborted();
            this.episodes = page.items;
        } catch (error) {
            // The recap's own sentences make a timeline until a later round reads the episodes. Never in the language just switched from.
            if (!signal.aborted) {
                this.episodes = [];
                this.episodesOriginal = undefined;
                this.hasEpisodes = true;
                this.changed();
            }
            throw error;
        }
        this.episodesOriginal = original;
        this.hasEpisodes = true;
        this.changed();
    }
}
