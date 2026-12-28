import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import { requestOperations } from "../api/requestOperations.ts";
import type { Episode, Season, UnavailableEpisodesSupport, UnavailableSeason } from "../contracts/v2/catalog.ts";
import type { SeasonOffer } from "../contracts/v2/requests.ts";
import { translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { dayDate, localDateKey } from "./calendarState.ts";
import { unconfirmedWriteMessage, writeFailureMessage, writeMayHaveApplied } from "./errorState.ts";
import { episodeAirDate } from "./episodeDate.ts";

export type GapRun = { kind: "stack" | "fold"; episode: Episode; run: readonly Episode[]; id: string };

export type GapCard = { kind: "missing" | "upcoming"; episode: Episode; id: string } | GapRun;
export type EpisodeCard = { kind: "playable"; episode: Episode; id: string } | GapCard;

export function gapRunId(episode: Episode): string {
    return `gap-run:${episode.id}`;
}

export function gapRunAired(run: readonly Episode[]): string {
    return translate("detail.missing.stackAired", {
        first: episodeAirDate(run[0]!.airDate) ?? "",
        last: episodeAirDate(run[run.length - 1]!.airDate) ?? "",
    });
}

export function upcomingCountdown(airDate: string | undefined, today = new Date()): string | undefined {
    if (!airDate) return undefined;
    // Compare local noons. Rounding keeps a 23- or 25-hour day one calendar day apart.
    const days = Math.round((dayDate(airDate).getTime() - dayDate(localDateKey(today)).getTime()) / 86_400_000);
    if (days <= 0) return undefined;
    if (days === 1) return translate("detail.upcoming.tomorrow");
    return translate("detail.upcoming.inDays", { count: days });
}

/** EpisodeGapRules at silo-apple 39fedb946d5af37801246083ca9bd50092b3d8b1. Only the rail sees fileless episodes. */
export function seasonCards(library: readonly Episode[], unavailable: readonly Episode[], today = new Date(), opened: ReadonlySet<string> = new Set()): EpisodeCard[] {
    const cards: EpisodeCard[] = library.map(episode => ({ kind: "playable", episode, id: episode.id }));
    const ids = new Set(library.map(episode => episode.id));
    const numbers = new Set(library.map(episode => episode.episodeNumber));
    for (const episode of library) for (const part of episode.spannedEpisodes ?? []) ids.add(part.id);
    const ranges = library.filter(episode => episode.episodeNumberEnd !== undefined);
    const day = localDateKey(today);
    for (const episode of unavailable) {
        const { id, episodeNumber, airDate } = episode;
        if (!airDate || !/^\d{4}-\d{2}-\d{2}$/.test(airDate) || localDateKey(dayDate(airDate)) !== airDate) continue;
        if (ids.has(id) || numbers.has(episodeNumber) || ranges.some(row => row.episodeNumber < episodeNumber && episodeNumber <= row.episodeNumberEnd!)) continue;
        ids.add(id);
        numbers.add(episodeNumber);
        cards.push({ kind: airDate < day ? "missing" : "upcoming", episode, id });
    }
    cards.sort((a, b) => a.episode.episodeNumber - b.episode.episodeNumber);
    const result: EpisodeCard[] = [];
    for (let i = 0; i < cards.length;) {
        const card = cards[i]!;
        if (card.kind !== "missing") { result.push(card); i++; continue; }
        const start = i;
        while (cards[i]?.kind === "missing") i++;
        const run = cards.slice(start, i);
        if (run.length < 4) { result.push(...run); continue; }
        // The first slot keeps the run's identity while every episode has its own slot between the controls.
        const id = gapRunId(card.episode);
        const stack = { id, episode: card.episode, run: run.map(item => item.episode) };
        if (opened.has(card.episode.id)) {
            result.push({ ...stack, kind: "fold" }, ...run, { ...stack, kind: "fold", id: `gap-run-end:${id}` });
        } else result.push({ ...stack, kind: "stack" });
    }
    return result;
}

type GapPage = {
    seasonId: string;
    fileless: boolean;
    items: Episode[];
    /** The Server has said whether this season can be requested. */
    asked: boolean;
    request?: SeasonOffer | "pending" | "requested";
    error?: string;
};

/** The rail warms fileless entries alongside accepted pages. Focus only consults these answers. */
export class EpisodeGaps {
    private readonly session: NativeSession;
    private readonly authority: AbortSignal;
    private readonly libraryId: string | undefined;
    private readonly changed: () => void;
    private readonly seriesId: string;
    private support: UnavailableEpisodesSupport | undefined;
    private pickerRead: { day: string; controller: AbortController; support: Promise<UnavailableEpisodesSupport | undefined> } | undefined;
    private seasons: readonly UnavailableSeason[] = [];
    failedSeason: number | undefined;
    private controller = new AbortController();
    private readonly pages = new Map<number, GapPage>();
    private readonly opened = new Set<string>();
    private readonly queued = new Map<number, { id: string }>();
    private reads = Promise.resolve();
    private requestRevision = 0;
    revision = 0;

    constructor(session: NativeSession, seriesId: string, libraryId: string | undefined, changed: () => void) {
        this.session = session;
        this.seriesId = seriesId;
        this.authority = session.authoritySignal;
        this.libraryId = libraryId;
        this.changed = changed;
    }

    cancel(): void {
        this.controller.abort();
        this.controller = new AbortController();
        this.queued.clear();
        this.failedSeason = undefined;
        this.reads = Promise.resolve();
    }

    reset(): void {
        this.cancel();
        this.pickerRead?.controller.abort();
        this.pickerRead = undefined;
        this.pages.clear();
        this.opened.clear();
        this.revision++;
    }

    get unavailableSeasons(): readonly UnavailableSeason[] { return this.authority.aborted ? [] : this.seasons; }

    /** A season change cancels the episode reads, but the picker and its shared probe belong to the series visit. */
    async loadUnavailableSeasons(): Promise<void> {
        const day = localDateKey(new Date());
        if (this.authority.aborted || this.support?.seasons === false || this.pickerRead?.day === day) return;
        this.pickerRead?.controller.abort();
        const controller = new AbortController();
        const scope = { profileScoped: true, signal: controller.signal };
        const support = this.support ? Promise.resolve(this.support)
            : this.session.call({ ...operations.unavailableEpisodesCapability(), ...scope }).catch(error =>
                error instanceof ApiError && error.status === 404 ? { episodes: false, seasons: false } : undefined);
        this.pickerRead = { day, controller, support };
        const offered = await support;
        if (controller.signal.aborted || this.authority.aborted) return;
        this.support = offered;
        if (!offered) this.pickerRead = undefined; // A transient failure can retry on the next selection.
        if (!offered?.seasons) {
            if (!this.seasons.length) this.publish();
            return;
        }
        let seasons: readonly UnavailableSeason[];
        try {
            seasons = await this.session.call({ ...operations.unavailableSeasons(this.seriesId, day, this.libraryId), ...scope });
        } catch {
            if (this.pickerRead?.controller === controller) this.pickerRead = undefined;
            // Keep the last successful picker when the next day's read fails.
            if (!this.seasons.length) this.publish();
            return;
        }
        if (controller.signal.aborted || this.authority.aborted) return;
        const ids = new Map(seasons.map(season => [season.seasonNumber, season.id]));
        for (const [number, page] of this.pages) {
            if (page.fileless && ids.get(number) !== page.seasonId) {
                this.pages.delete(number);
                if (this.queued.get(number)?.id === page.seasonId) this.queued.delete(number);
            }
        }
        this.seasons = seasons;
        this.publish();
    }

    page(season: number | undefined): GapPage | undefined {
        return season === undefined || this.authority.aborted ? undefined : this.pages.get(season);
    }

    cards(rail: readonly Episode[], filelessSeason?: number): EpisodeCard[] {
        if (filelessSeason !== undefined) return seasonCards([], this.page(filelessSeason)?.items ?? [], new Date(), this.opened);
        const cards: EpisodeCard[] = [];
        const today = new Date();
        for (let i = 0; i < rail.length;) {
            const first = i, season = rail[first]!.seasonNumber;
            const page = this.page(season);
            while (rail[i]?.seasonNumber === season) {
                if (!page) cards.push({ kind: "playable", episode: rail[i]!, id: rail[i]!.id });
                i++;
            }
            if (page) cards.push(...seasonCards(rail.slice(first, i), page.items, today, this.opened));
        }
        return cards;
    }

    private publish(): void {
        this.revision++;
        this.changed();
    }

    toggle(card: GapRun): void {
        if (card.kind === "stack") this.opened.add(card.episode.id);
        else this.opened.delete(card.episode.id);
        this.publish();
    }

    async submit(offer: SeasonOffer): Promise<void> {
        const page = this.page(offer.seasons[0]);
        if (!page || page.request !== offer) return;
        // The Server allows one active Request per title. Other seasons
        // need a fresh answer, including any whose read is still pending.
        this.requestRevision++;
        for (const other of this.pages.values()) {
            if (other !== page && typeof other.request === "object") {
                delete other.request;
                other.asked = false;
            }
        }
        page.request = "pending";
        this.publish();
        try {
            await this.session.call({ ...requestOperations.create(offer), profileScoped: true });
            if (this.page(offer.seasons[0]) !== page) return;
            page.request = "requested";
        } catch (error) {
            if (this.page(offer.seasons[0]) !== page) return;
            delete page.request;
            page.error = writeMayHaveApplied(error) ? unconfirmedWriteMessage("create") : writeFailureMessage(error, "create");
        }
        this.publish();
    }

    load(season: Season | UnavailableSeason | undefined, library: readonly Episode[], neighbor = false): void {
        if (!season || this.support?.episodes === false || this.authority.aborted) return;
        const fileless = "state" in season;
        if (!fileless && !library.length) return;
        const number = season.seasonNumber;
        let cached = this.pages.get(number);
        if (cached !== undefined && (cached.seasonId !== season.id || cached.fileless !== fileless)) {
            this.pages.delete(number);
            cached = undefined;
        }
        // Worked out on each visit: an upcoming episode becomes missing while the page stays open.
        let cards: EpisodeCard[] | undefined;
        const needsOffer = (page: GapPage): boolean => !page.asked && (cards ??= seasonCards(library, page.items)).some(card => card.kind === "missing" || card.kind === "stack");
        const queued = this.queued.get(number);
        if (queued?.id === season.id || cached && (neighbor || !needsOffer(cached))) return;
        const token = { id: season.id };
        this.queued.set(number, token);
        if (fileless) this.failedSeason = undefined;
        const { signal } = this.controller;
        const scope = { profileScoped: true, signal };
        const current = () => !signal.aborted && !this.authority.aborted && this.queued.get(number) === token;
        this.reads = this.reads.then(async () => {
            const support = this.support ?? await this.pickerRead?.support;
            if (!current() || !support?.episodes) return;
            let page = cached;
            if (!page) {
                const items = await this.session.call({ ...operations.unavailableEpisodes(season.id, this.libraryId), ...scope });
                if (!current()) return;
                const gaps = items.filter(item => item.seasonNumber === number);
                cards = seasonCards(library, gaps);
                page = { seasonId: season.id, fileless, items: gaps, asked: false };
                this.pages.set(number, page);
                if (fileless || cards.some(card => card.kind !== "playable")) this.publish();
            }
            if (!current() || !needsOffer(page) || [...this.pages.values()].some(other => other.request === "pending")) return;
            const revision = this.requestRevision;
            const request = await this.session.call({ ...operations.seasonRequestState(season.id, number, this.libraryId), ...scope });
            if (!current() || revision !== this.requestRevision) return;
            page.asked = true;
            if (request === undefined) return;
            page.request = request;
            this.publish();
        }).catch(() => {
            if (current() && fileless && !this.pages.has(number)) {
                this.failedSeason = number;
                this.publish();
            }
        }).finally(() => {
            if (this.queued.get(number) === token) this.queued.delete(number);
        });
    }
}
