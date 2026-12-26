import { ApiError } from "../api/errors.ts";
import { operations } from "../api/operations.ts";
import { requestOperations } from "../api/requestOperations.ts";
import type { Episode, Season } from "../contracts/v2/catalog.ts";
import type { SeasonOffer } from "../contracts/v2/requests.ts";
import type { NativeSession } from "../session/session.ts";
import { dayDate, localDateKey } from "./calendarState.ts";
import { unconfirmedWriteMessage, writeFailureMessage, writeMayHaveApplied } from "./errorState.ts";

export type EpisodeCard =
    | { kind: "playable" | "missing" | "upcoming"; episode: Episode }
    | { kind: "stack"; episode: Episode; run: readonly Episode[] };

/** EpisodeGapRules at silo-apple 600d45a3. Only the rail sees fileless episodes. */
export function seasonCards(library: readonly Episode[], unavailable: readonly Episode[], today = new Date(), opened: ReadonlySet<string> = new Set()): EpisodeCard[] {
    const cards: EpisodeCard[] = library.map(episode => ({ kind: "playable", episode }));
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
        cards.push({ kind: airDate < day ? "missing" : "upcoming", episode });
    }
    cards.sort((a, b) => a.episode.episodeNumber - b.episode.episodeNumber);
    const result: EpisodeCard[] = [];
    for (let i = 0; i < cards.length;) {
        const card = cards[i]!;
        if (card.kind !== "missing") { result.push(card); i++; continue; }
        const start = i;
        while (cards[i]?.kind === "missing") i++;
        const run = cards.slice(start, i);
        if (run.length < 4 || opened.has(card.episode.id)) result.push(...run);
        else result.push({ kind: "stack", episode: card.episode, run: run.map(item => item.episode) });
    }
    return result;
}

type GapPage = {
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
    private available: boolean | undefined;
    private controller = new AbortController();
    private readonly pages = new Map<number, GapPage>();
    private readonly opened = new Set<string>();
    private readonly queued = new Set<number>();
    private reads = Promise.resolve();
    private requestRevision = 0;
    revision = 0;

    constructor(session: NativeSession, libraryId: string | undefined, changed: () => void) {
        this.session = session;
        this.authority = session.authoritySignal;
        this.libraryId = libraryId;
        this.changed = changed;
    }

    cancel(): void {
        this.controller.abort();
        this.controller = new AbortController();
        this.queued.clear();
        this.reads = Promise.resolve();
    }

    reset(): void {
        this.cancel();
        this.pages.clear();
        this.revision++;
    }

    page(season: number | undefined): GapPage | undefined {
        return season === undefined || this.authority.aborted ? undefined : this.pages.get(season);
    }

    cards(rail: readonly Episode[]): EpisodeCard[] {
        const cards: EpisodeCard[] = [];
        const today = new Date();
        for (let i = 0; i < rail.length;) {
            const first = i, season = rail[first]!.seasonNumber;
            const page = this.page(season);
            while (rail[i]?.seasonNumber === season) {
                if (!page) cards.push({ kind: "playable", episode: rail[i]! });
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

    expand(id: string): void {
        this.opened.add(id);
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

    load(season: Season | undefined, library: readonly Episode[], neighbor = false): void {
        if (!season || !library.length || this.available === false || this.authority.aborted) return;
        const number = season.seasonNumber;
        const cached = this.pages.get(number);
        // Worked out on each visit: an upcoming episode becomes missing while the page stays open.
        const needsOffer = (page: GapPage): boolean => !page.asked && seasonCards(library, page.items).some(card => card.kind === "missing" || card.kind === "stack");
        if (this.queued.has(number) || cached && (neighbor || !needsOffer(cached))) return;
        this.queued.add(number);
        const { signal } = this.controller;
        const scope = { profileScoped: true, signal };
        const current = () => !signal.aborted && !this.authority.aborted;
        this.reads = this.reads.then(async () => {
            if (!current()) return;
            if (this.available === undefined && !neighbor) {
                const available = await this.session.call({ ...operations.unavailableEpisodesCapability(), ...scope });
                if (!current()) return;
                this.available = available;
            }
            if (!this.available) return;
            let page = cached;
            if (!page) {
                const items = await this.session.call({ ...operations.unavailableEpisodes(season.id, this.libraryId), ...scope });
                if (!current()) return;
                const gaps = items.filter(item => item.seasonNumber === number);
                const cards = seasonCards(library, gaps);
                page = { items: gaps, asked: false };
                this.pages.set(number, page);
                if (cards.some(card => card.kind !== "playable")) this.publish();
            }
            if (!current() || !needsOffer(page) || [...this.pages.values()].some(other => other.request === "pending")) return;
            const revision = this.requestRevision;
            const request = await this.session.call({ ...operations.seasonRequestState(season.id, number, this.libraryId), ...scope });
            if (!current() || revision !== this.requestRevision) return;
            page.asked = true;
            if (request === undefined) return;
            page.request = request;
            this.publish();
        }).catch(error => {
            if (current() && this.available === undefined && error instanceof ApiError && error.status === 404) this.available = false;
        }).finally(() => {
            if (current()) this.queued.delete(number);
        });
    }
}
