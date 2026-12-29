// Watch Companion in the player: Previously on, So far and Just said.
// Ported (AGPL-3.0-or-later) from silo-apple ba1fe4df8c21549875ab6dcdcf5b7c23945ad006 (feat/watch-companion)
// iosApp/iosApp/Screens/Companion/PlayerCompanionModel.swift.
//
// A playback reads once, for free, to learn what its library offers. Nothing else is sent until the viewer opens the panel,
// and everything stops and is forgotten when it closes.
import { type Clock, sleep } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { watchCompanionOperations as watch } from "../api/watchCompanionOperations.ts";
import type { WatchEarlierEpisode, WatchRecapLine } from "../contracts/v2/watchCompanion.ts";
import { shownLanguage } from "../i18n/language.ts";
import type { NativeSession } from "../session/session.ts";
import { busySeconds, type CompanionLoss, EARLIEST_POINT, isOffered, lossOf, RecapReader, recapsAreOff } from "./recapReader.ts";

export interface WatchCompanionPlayback {
    readonly contentId: string;
    readonly fileId: string;
    readonly playbackAttemptId: string;
    readonly positionSeconds: number;
    readonly isPaused: boolean;
    readonly isMovie: boolean;
    /** Just said alone takes subtitles that are text. */
    readonly hasTextSubtitles: boolean;
    /** The language of the subtitles on screen. */
    readonly subtitleLanguage: string | undefined;
}

export interface WatchCompanionHost {
    readonly session: NativeSession;
    readonly clock: Clock;
    /** Undefined until the first frame, so the one read never competes with the start, and for a channel. */
    playback(): WatchCompanionPlayback | undefined;
    reportProgress(): Promise<number | undefined>;
    /** Reading pauses the film, and closing the panel undoes only that pause. */
    pauseForCompanion(): void;
    resumeAfterCompanion(): void;
    seekTo(seconds: number): void;
    setPaused(paused: boolean): void;
    canSeek(): boolean;
}

export type CompanionSection = "previously" | "so_far" | "just_said";
type Offer = { readonly kind: "none" | "just_said" } | { readonly kind: "recaps"; readonly hasEarlier: boolean };
export type JustSaid =
    | { readonly state: "loading" | "no_subtitles" | "failed" }
    | { readonly state: "lines"; readonly lines: readonly WatchRecapLine[] };

/** The pages before the episodes Previously on covers. */
export interface EarlierEpisodes {
    readonly episodes: readonly WatchEarlierEpisode[];
    readonly nextCursor: string | undefined;
    readonly loading: boolean;
    readonly failed: boolean;
    /** Where the newest page starts in `episodes`. */
    readonly newest: number;
}

const NOTHING: Offer = { kind: "none" };
const ONLY_LINES: Offer = { kind: "just_said" };
const OFFER_RETRY_SECONDS = 3;
const LINES_RETRY_SECONDS = 3;
const MAX_LINE_FAILURES = 4;
const aborted = (): ApiError => new ApiError({ kind: "aborted" });

export class WatchCompanion {
    private readonly host: WatchCompanionHost;
    private readonly changed: () => void;
    /** The profile and the video everything here belongs to. A reconnect keeps both. */
    private video: string | undefined;
    private offer: Offer = NOTHING;
    private openState = false;
    private shownSection: CompanionSection = "just_said";
    private reader: RecapReader | undefined;
    private lastSeason = false;
    private row: string | undefined;
    private said: JustSaid = { state: "loading" };
    private point = 0;
    private fallbackLanguage: string | undefined;
    private pages: EarlierEpisodes | undefined;
    private openings = 0;
    private lastPosition = 0;
    private offerTask: AbortController | undefined;
    private linesTask: AbortController | undefined;
    private earlierTask: AbortController | undefined;

    constructor(host: WatchCompanionHost, changed: () => void) {
        this.host = host;
        this.changed = changed;
    }

    get isOpen(): boolean { return this.openState; }
    get section(): CompanionSection { return this.shownSection; }
    get recap(): RecapReader | undefined { return this.reader; }
    get isLastSeasonOpen(): boolean { return this.lastSeason; }
    /** The row whose subtitle line shows. */
    get openRow(): string | undefined { return this.row; }
    get justSaid(): JustSaid { return this.said; }
    /** The position the lines come before, in whole seconds. */
    get justSaidPoint(): number { return this.point; }
    /** The language the lines are in, when it is not the viewer's own choice. */
    get justSaidLanguage(): string | undefined { return this.fallbackLanguage; }
    /** Undefined while the recap itself shows. */
    get earlier(): EarlierEpisodes | undefined { return this.pages; }
    /** Counts the times the viewer opened a section. */
    get opening(): number { return this.openings; }
    get canSeek(): boolean { return this.host.canSeek(); }
    get isMovie(): boolean { return this.host.playback()?.isMovie === true; }

    /** Which button the player shows. Without recaps it opens the last lines alone. */
    get button(): "recaps" | "just_said" | undefined {
        if (this.offer.kind === "just_said") return this.host.playback()?.hasTextSubtitles === true ? "just_said" : undefined;
        return this.offer.kind === "recaps" ? "recaps" : undefined;
    }

    get sections(): readonly CompanionSection[] {
        if (this.offer.kind === "none") return [];
        if (this.offer.kind === "just_said") return ["just_said"];
        return this.isMovie ? ["so_far", "just_said"] : ["previously", "so_far", "just_said"];
    }

    /** The section shows something to read, and nothing is on its way to replace it. */
    get hasTextToEnter(): boolean {
        if (this.shownSection === "just_said") return this.said.state === "lines" && this.said.lines.length > 0;
        const recap = this.reader;
        if (recap === undefined) return false;
        // A season's first episode has the closed Last season row.
        return recap.isSettled(this.shownSection) || (this.shownSection === "previously" && recap.status("previously") === "empty" && isOffered(recap.section("last_season")));
    }

    // --- playback ---

    /** Follows the playback on screen. Another profile, file or title forgets everything. */
    update(): void {
        const video = this.current();
        if (video !== this.video) {
            this.video = video;
            this.offerTask?.abort();
            this.offer = NOTHING;
            this.close();
            if (video !== undefined) void this.readOffer(video, this.offerTask = new AbortController());
            this.changed();
            return;
        }
        const position = this.host.playback()?.positionSeconds;
        if (this.openState && position !== undefined) this.positionChanged(position);
    }

    destroy(): void {
        this.offerTask?.abort();
        this.close();
    }

    private current(): string | undefined {
        const playback = this.host.playback();
        return playback === undefined ? undefined : [this.host.session.authorityGeneration, playback.contentId, playback.fileId].join("\n");
    }

    /** Another video's answer, or one nobody waits for any more. */
    private stale(video: string | undefined, task: AbortController): boolean {
        return task.signal.aborted || video !== this.video || video !== this.current();
    }

    /** Reads until the server answers, so that one restarting does not take the recaps away for the rest of the film. */
    private async readOffer(video: string, task: AbortController): Promise<void> {
        const { signal } = task;
        let canSayLines = false;
        for (let failures = 0; ; failures++) {
            try {
                const capability = await this.host.session.call({ ...watch.capability(), signal });
                const playback = this.host.playback();
                if (this.stale(video, task) || playback === undefined) return;
                if (!capability.justSaid) return this.setOffer(NOTHING);
                canSayLines = true;
                if (!capability.recaps) return this.setOffer(ONLY_LINES);
                const read = await this.host.session.call({
                    ...watch.companion({ contentId: playback.contentId, fileId: playback.fileId, appLanguage: shownLanguage() }), signal,
                });
                if (this.stale(video, task)) return;
                return this.setOffer(recapsAreOff(read) ? ONLY_LINES : { kind: "recaps", hasEarlier: isOffered(read.previously) || isOffered(read.lastSeason) });
            } catch (error) {
                if (this.stale(video, task)) return;
                const loss = lossOf(error);
                if (loss !== undefined) return this.setOffer(loss === "off" && canSayLines ? ONLY_LINES : NOTHING);
                const refused = error instanceof ApiError && error.status === 422;
                // The library may have recaps off, so none are offered meanwhile.
                if (canSayLines && (refused || failures >= 2)) this.setOffer(ONLY_LINES);
                if (refused) return;
                const wait = Math.max(Math.min((failures + 1) * OFFER_RETRY_SECONDS, 60), busySeconds(error) ?? 0);
                try { await sleep(this.host.clock, wait * 1000, signal, aborted); } catch { return; }
            }
        }
    }

    private setOffer(offer: Offer): void {
        this.offer = offer;
        if (this.openState && !this.sections.includes(this.shownSection)) this.close();
        this.changed();
    }

    /** The server took the title, or the library's recaps, away. The panel goes with all it read. */
    private lost(loss: CompanionLoss, keeps: Offer = ONLY_LINES): void {
        this.offerTask?.abort();
        this.setOffer(loss === "off" ? keeps : NOTHING);
    }

    // --- opening and closing ---

    open(): void {
        const playback = this.host.playback();
        if (this.openState || this.button === undefined || playback === undefined) return;
        this.lastPosition = playback.positionSeconds;
        this.openState = true;
        // Opening reads whether the film was playing, so it comes before the pause.
        const section = this.firstSection(playback);
        this.host.pauseForCompanion();
        this.show(section);
    }

    /** Before So far can exist, the viewer wants the episodes before this one. Paused later, they want what happened. Otherwise a line they missed. */
    private firstSection(playback: WatchCompanionPlayback): CompanionSection {
        if (this.offer.kind !== "recaps") return "just_said";
        if (playback.positionSeconds < EARLIEST_POINT) return this.offer.hasEarlier && !playback.isMovie ? "previously" : "just_said";
        return playback.isPaused ? "so_far" : "just_said";
    }

    close(): void {
        if (!this.openState) return;
        this.openState = false;
        this.reader?.destroy();
        this.reader = undefined;
        this.linesTask?.abort();
        this.earlierTask?.abort();
        this.pages = undefined;
        this.row = undefined;
        this.lastSeason = false;
        this.said = { state: "loading" };
        this.fallbackLanguage = undefined;
        this.host.resumeAfterCompanion();
        this.changed();
    }

    /** Opens a section. That is what asks for its recap. */
    select(section: CompanionSection): void {
        if (!this.openState || !this.sections.includes(section)) return;
        // The lines are a snapshot. Choosing them again takes a new one.
        if (section === this.shownSection && section !== "just_said") {
            this.openings++;
            this.changed();
        } else this.show(section);
    }

    private show(section: CompanionSection): void {
        for (const kind of ["so_far", "previously", "last_season"] as const) this.reader?.setReading(kind, false);
        this.shownSection = section;
        this.row = undefined;
        this.linesTask?.abort();
        this.earlierTask?.abort();
        this.pages = undefined;
        this.openings++;
        if (section === "just_said") {
            this.reader?.want([]);
            this.readLines();
        } else if (section === "so_far") this.openedReader().want(["so_far"]);
        else this.wantPreviously();
        this.changed();
    }

    private wantPreviously(): void { this.openedReader().want(this.lastSeason ? ["previously", "last_season"] : ["previously"]); }

    private openedReader(): RecapReader {
        return this.reader ??= new RecapReader({
            session: this.host.session,
            clock: this.host.clock,
            source: () => this.video === this.current() ? this.host.playback() : undefined,
            reportProgress: async () => {
                const position = await this.host.reportProgress();
                const now = this.host.playback()?.positionSeconds;
                // Playback may have moved back while the server took the report.
                return position !== undefined && now !== undefined && position <= now + 0.5 ? position : undefined;
            },
            changed: this.changed,
            lost: loss => this.lost(loss),
        });
    }

    toggleLastSeason(): void {
        this.lastSeason = !this.lastSeason;
        this.row = undefined;
        this.wantPreviously();
        this.changed();
    }

    toggleRow(id: string): void {
        this.row = this.row === id ? undefined : id;
        this.changed();
    }

    /** Plays from a line or a moment the viewer chose, through the ordinary seek, so a room moves together. */
    playFrom(seconds: number): void {
        if (!this.openState || !this.host.canSeek()) return;
        this.close();
        this.host.seekTo(Math.max(0, seconds));
        if (this.host.playback()?.isPaused === true) this.host.setPaused(false);
    }

    /** After a move backwards nothing past the new position stays on screen. */
    private positionChanged(position: number): void {
        const movedBack = position < this.lastPosition - 1;
        this.lastPosition = position;
        if (movedBack) this.reader?.movedBack();
        const dropped = this.reader?.dropSoFar(position) === true;
        if (dropped && this.shownSection === "so_far") return this.close();
        if (this.shownSection === "just_said" && this.point > position + 0.5) {
            this.readLines();
            this.changed();
        }
    }

    // --- Just said ---

    private readLines(): void {
        const playback = this.host.playback();
        if (playback === undefined) return;
        this.said = { state: "loading" };
        this.fallbackLanguage = undefined;
        this.point = Math.floor(Math.min(Math.max(playback.positionSeconds, 0), 1_000_000));
        this.linesTask?.abort();
        void this.followLines(playback, this.linesTask = new AbortController());
    }

    private async followLines(playback: WatchCompanionPlayback, task: AbortController): Promise<void> {
        const { video, point } = this;
        const { signal } = task;
        const settle = (said: JustSaid): void => {
            this.said = said;
            this.changed();
        };
        for (let failures = 0; ;) {
            let wait = LINES_RETRY_SECONDS;
            try {
                const answer = await this.host.session.call({
                    ...watch.dialogueLines({
                        contentId: playback.contentId, fileId: playback.fileId, atSeconds: point,
                        ...(playback.subtitleLanguage === undefined ? {} : { language: playback.subtitleLanguage }),
                    }), signal,
                });
                if (this.stale(video, task)) return;
                failures = 0;
                this.fallbackLanguage = answer.fallback ? answer.language : undefined;
                if (answer.state === "ready") return settle({ state: "lines", lines: answer.lines });
                if (answer.state !== "preparing") return settle({ state: answer.state });
            } catch (error) {
                if (this.stale(video, task)) return;
                // Even the lines are gone, which no library switch does.
                const loss = lossOf(error);
                if (loss !== undefined) return this.lost(loss, NOTHING);
                wait = Math.max(wait, busySeconds(error) ?? 0);
                if (++failures >= MAX_LINE_FAILURES) return settle({ state: "failed" });
            }
            try { await sleep(this.host.clock, wait * 1000, signal, aborted); } catch { return; }
        }
    }

    // --- earlier episodes ---

    /** Pages through what is stored. It asks for nothing. */
    showEarlier(): void {
        this.row = undefined;
        this.pages = { episodes: [], nextCursor: undefined, loading: true, failed: false, newest: 0 };
        void this.readEarlier(this.pages);
    }

    showMoreEarlier(): void {
        if (this.pages === undefined || this.pages.loading) return;
        this.pages = { ...this.pages, loading: true, failed: false };
        void this.readEarlier(this.pages);
    }

    closeEarlier(): void {
        this.earlierTask?.abort();
        this.row = undefined;
        this.pages = undefined;
        this.changed();
    }

    private async readEarlier(pages: EarlierEpisodes): Promise<void> {
        const playback = this.host.playback();
        if (playback === undefined) return;
        this.earlierTask?.abort();
        const task = this.earlierTask = new AbortController();
        const { video } = this;
        this.changed();
        try {
            const page = await this.host.session.call({
                ...watch.earlier({ contentId: playback.contentId, fileId: playback.fileId, ...(pages.nextCursor === undefined ? {} : { cursor: pages.nextCursor }) }),
                signal: task.signal,
            });
            if (this.stale(video, task)) return;
            this.pages = { episodes: [...pages.episodes, ...page.items], nextCursor: page.nextCursor, loading: false, failed: false, newest: pages.episodes.length };
        } catch (error) {
            if (this.stale(video, task)) return;
            const loss = lossOf(error);
            if (loss !== undefined) return this.lost(loss);
            this.pages = { ...pages, loading: false, failed: true };
        }
        this.changed();
    }
}
