// Optional Details reads and explicit personal writes. The route owns and stops this work.
import { ApiError } from "../api/errors.ts";
import { shufflePick } from "../player/nextShuffle.ts";
import type { RequestSpec } from "../api/http.ts";
import { detailOperations, RELATED_LIMIT, type PersonalAction } from "../api/detailOperations.ts";
import { operations } from "../api/operations.ts";
import { isFinished, type Audiobook } from "../contracts/v2/audiobooks.ts";
import type { Card, ItemDetail, LocalExtra } from "../contracts/v2/catalog.ts";
import { playChoices, type PlayChoices, type PlayRequest } from "./browseModel.ts";
import { CatchMeUp, type CatchMeUpTitle } from "./catchMeUp.ts";
import type { Clock } from "../api/clock.ts";
import type { NativeSession } from "../session/session.ts";
import { ADVISORY_KEY } from "../contracts/v2/settingsRows.ts";
import type { SubtitleIntent } from "../contracts/v2/preplaySubtitles.ts";
import { SeriesEpisodes } from "./seriesEpisodes.ts";
import { freshPlayPosition } from "./playbackPreparation.ts";
import { PreplayAudioPreference } from "./preplayAudioPreference.ts";
import { PreplayTrackPreference } from "./preplayTrackPreference.ts";
import { subtitlePreferenceOperations, type SubtitlePreferencePick, type SubtitlePreference } from "../api/subtitlePreferenceOperations.ts";
import { detailsSubtitle, language, matchesSubtitle } from "../player/preplaySubtitles.ts";
import { DescriptionTranslations, type ItemDescriptionTranslation } from "./descriptionTranslation.ts";
import { translate } from "../i18n/translate.ts";
import { TrailerFetch } from "./trailerFetch.ts";
import type { CardFlags } from "./cardFlags.ts";
import { NotInterestedStore } from "./notInterestedStore.ts";
import { ratingOperations } from "../api/ratingOperations.ts";
import { RatingEditor, type RatingStep } from "./ratingEditor.ts";
import { type EpisodeCodeStyle, episodeText, rowFor } from "./episodeLabel.ts";
import { currentEdition, editions, savedPositionIsInEdition } from "../contracts/v2/versions.ts";
import { AddToCollectionModel } from "./addToCollection.ts";

/** A failure Apple TV presents as a system alert with one OK button. */
export interface DetailsAlert {
    readonly id: string;
    readonly title: string;
    readonly message: string;
    /** A write the server never answered; the alert also offers Discard Held Change. */
    readonly held?: PersonalAction | "rating";
}

/** PersonalStateNotice.failed(nil) (silo-apple Components/MediaActionFeedback.swift). */
const ITEM_UPDATE_FAILED: DetailsAlert = { id: "details-update-failed", title: "Couldn't Update Item", message: "Your change wasn't saved. Please try again." };
/** PersonalStateNotice.held: the write may have landed without an answer, so it is never re-sent from here. */
const HELD_MESSAGE = "Auger sent this change but the server didn't answer, so it won't be sent again. Discard the held change to reload this item and try again.";
function heldAlert(kind: PersonalAction | "rating"): DetailsAlert {
    return { id: "details-change-held", title: "Change Not Confirmed", message: HELD_MESSAGE, held: kind };
}
/** TVSeriesDetailView's season watched alert (detail.watchedError). */
function seasonWatchedFailed(): DetailsAlert {
    return { id: "details-season-watched-failed", title: translate("detail.watchedError.title"), message: translate("detail.watchedError.body") };
}

export function audiobookItemDetail(book: Audiobook): ItemDetail {
    const finished = isFinished(book.played, book.position, book.duration);
    return {
        id: book.id,
        type: "audiobook",
        title: book.title,
        overview: book.overview,
        tagline: undefined,
        year: book.year,
        runtimeMinutes: book.duration > 0 ? Math.round(book.duration / 60) : undefined,
        contentRating: undefined,
        genres: book.genres,
        posterUrl: book.posterUrl,
        backdropUrl: undefined,
        durationSeconds: book.duration > 0 ? book.duration : undefined,
        seriesId: undefined,
        seriesTitle: undefined,
        seasonNumber: undefined,
        episodeNumber: undefined,
        playContentId: undefined,
        played: finished,
        videos: [],
        versions: [],
        watch: { played: finished, positionSeconds: book.position, lastFileId: undefined },
    };
}
/** ShuffleLauncher.failureMessage under the shuffle.failedTitle alert. */
function shuffleFailure(error: unknown): DetailsAlert {
    // ShuffleError.classify reads Problem Details only.
    const failure = error instanceof ApiError ? error.failure : undefined;
    const status = failure?.kind === "problem" ? failure.problem.status : undefined;
    const message = translate(status === 409 ? "shuffle.nothingToPlay" : status === 404 ? "shuffle.notFound" : "shuffle.failed");
    return { id: "details-shuffle-failed", title: translate("shuffle.failedTitle"), message };
}

export interface PersonalChange {
    readonly target: boolean;
    readonly pending: boolean;
    readonly failed: boolean;
    /** PersonalStateHolds: the write went unanswered, so no press sends it again until Discard Held Change. */
    readonly held?: true;
}

/**
 * The rating's writes, one at a time (ItemDetailViewModel.setRating). `writing` holds the newest value chosen while a
 * write is answered. `held`: an unanswered write (PersonalStateSync.setRating) is never sent again; `reloading` keeps
 * that hold until Discard Held Change has read what the server now holds.
 */
type RatingSync = { readonly kind: "idle" | "held" | "reloading" } | { readonly kind: "writing"; queued?: { readonly score: number | undefined } };
/** How a run of rating writes ended. `dropped`: a change of profile ended it, so nothing is shown or sent for it. */
type RatingOutcome = "applied" | "refused" | "held" | "dropped";

/** TVDetailActionRow.ratingMessageDuration. */
const RATING_MESSAGE_MS = 3000;
const EPISODE_PREFETCH_CONCURRENCY = 4;
const EPISODE_OWNER_CACHE_LIMIT = 16;
// TVItemDetailView.swift:835-841 at df891d2e.
const EPISODE_FOCUS_DWELL_MS = 120;

export class DetailsState {
    readonly trailers: TrailerFetch;
    showAdvisoryAge = false;
    /** The stored resolution cap that ranks versions, read from the profile's cache so the first paint is already ranked. */
    get preferredQuality(): string | undefined { return this.quality(); }
    readonly descriptions: ItemDescriptionTranslation | undefined;
    readonly audioPreference: PreplayAudioPreference;
    readonly subtitlePreference: PreplayTrackPreference<SubtitlePreferencePick, SubtitlePreference>;
    series: SeriesEpisodes | undefined;
    detail: ItemDetail;
    selectedFileId: string | undefined;
    /** Explicit Edition pick (`DetailPlaybackSelection.editionId`, silo-apple b4e4855e). */
    selectedEditionId: string | undefined;
    panel: "edition" | "audio" | "version" | "subtitles" | "more" | "synopsis" | "catch-me-up" | undefined;
    /** Active submenu inside More (`watched` or `add-to-collection`). */
    moreSubmenu: "watched" | "add-to-collection" | undefined;
    /** Row to focus on returning from a More submenu. */
    moreFocusKey: string | undefined;
    /** TVAddToCollectionMenu model for movies and series. */
    addToCollection: AddToCollectionModel | undefined;
    private addToCollectionEmptyHint = false;
    private addToCollectionAlertShown = false;
    /** Called when Add to Collection settles a toggle so affected collection pages and the Details collections row refresh. */
    onCollectionChanged: ((collectionId: string) => void) | undefined;
    episodeWatchedPending = false;
    get audioOpen(): boolean { return this.panel === "audio"; }
    preparingPlay = false;
    failedPlay: PlayRequest | undefined;
    nextEpisode: ItemDetail | undefined;
    nextEpisodeState: DetailsState | undefined;
    private previousNextEpisodeState: DetailsState | undefined;
    focusedEpisodeId: string | undefined;
    private readonly episodeStates = new Map<string, DetailsState>();
    private readonly previousEpisodeStates = new Map<string, DetailsState>();
    private readonly episodeReads = new Set<string>();
    private readonly episodeFailures = new Set<string>();
    private readonly episodeRefusals = new Set<string>();
    private readonly episodeQueue: string[] = [];
    private episodeWorkers = 0;
    private episodeFocusDwell: ReturnType<typeof setTimeout> | undefined;
    private queuedFocusEpisode: string | undefined;
    private episodeFocusOwner: string | undefined;
    private episodeEpoch = 0;
    private episodeController: AbortController | undefined;
    private pendingEpisodePanel: { id: string; panel: "edition" | "audio" | "subtitles" | "version" } | undefined;
    private episodePreferenceDirty = false;
    private episodePreferenceSource: string | undefined;
    get unsettledEpisode(): DetailsState | undefined {
        return [...this.episodeStates.values(), ...this.previousEpisodeStates.values()].find(state => state.audioPreference.pending || state.audioPreference.failed || state.subtitlePreference.pending || state.subtitlePreference.failed);
    }
    get episodePreferencesBlocked(): boolean { return this.unsettledEpisode !== undefined; }
    /**
     * The one answer to which episode and file Play starts, and from where: Play and Catch Me Up both read it, so a recap is
     * never of another. Undefined while a series page has not read its episode's files.
     */
    get playTarget(): PlayChoices | undefined {
        const owner = this.nextEpisodeState ?? this;
        return playChoices(owner.detail, owner.selectedFileId, owner.preferredQuality, owner.selectedEditionId);
    }
    /** Offers a recap before Play. Only a title page has one. */
    catchMeUp: CatchMeUp | undefined;
    offerCatchMeUp(clock: Clock): void {
        const changed = this.changed;
        const catchMeUp = this.catchMeUp = new CatchMeUp({
            session: this.session, clock, title: () => this.catchMeUpTitle,
            show: () => this.showPanel("catch-me-up"),
            close: () => { if (this.panel === "catch-me-up") this.closePanel(); else catchMeUp.close(); },
            changed: () => this.changed(),
        });
        this.changed = returnKey => { catchMeUp.follow(); changed(returnKey); };
    }
    private get catchMeUpTitle(): CatchMeUpTitle | undefined {
        const target = this.playTarget;
        if (target === undefined) return undefined;
        const { detail } = this.nextEpisodeState ?? this;
        const { contentId, fileId } = target.fromStart;
        const isMovie = detail.type === "movie";
        // An episode item can leave out the numbers its row on the series page has.
        const row = this.series?.railEpisodes?.find(episode => episode.id === contentId);
        const season = detail.seasonNumber ?? row?.seasonNumber, episode = detail.episodeNumber ?? row?.episodeNumber;
        const file = detail.versions.find(version => version.fileId === fileId);
        const code = (style: EpisodeCodeStyle): string | undefined => isMovie || season === undefined || episode === undefined ? undefined
            : episodeText(season, episode, style, { end: row?.episodeNumberEnd, labels: detail.episodeLabels ?? this.detail.episodeLabels, airDate: detail.airDate ?? row?.airDate });
        return {
            contentId, fileId, isMovie, season, episode, name: detail.title,
            code: code("paddedTag"), menuCode: code("dotted"),
            resumeSeconds: target.resume?.startSeconds,
            savedPositionApplies: savedPositionIsInEdition(file, detail.versions, detail.watch?.lastFileId, detail.watch?.lastEditionKey, detail.playbackVariants),
            watched: JSON.stringify([detail.watch?.positionSeconds, detail.played]),
        };
    }
    /** The episode the visit opened with, from a Calendar episode. */
    entryEpisodeId: string | undefined;
    private get suggestedEpisodeId(): string | undefined {
        const episodes = this.series?.episodes;
        return (episodes?.find(episode => episode.inProgress) ?? episodes?.find(episode => !episode.played) ?? episodes?.[0])?.id;
    }
    /**
     * TVSeriesDetailView.displayedEpisode: a visit's episode the selected season does not list shows the suggested
     * episode instead. An empty season has none, so the episode stays only while a prefetched neighbour lists it.
     */
    private get shownEpisodeId(): string | undefined {
        const id = this.focusedEpisodeId, episodes = this.series?.episodes;
        if (id === undefined || id !== this.entryEpisodeId || episodes === undefined || episodes.some(episode => episode.id === id)) return id;
        return this.suggestedEpisodeId ?? (this.series?.railEpisodes?.some(episode => episode.id === id) ? id : undefined);
    }
    get playbackTargetId(): string | undefined {
        if (this.series?.focusedGap || this.series?.selectsUnavailableSeason) return undefined;
        if (this.series?.selectionOwnsHero) return this.series.episodes?.[0]?.id;
        return this.shownEpisodeId ?? this.suggestedEpisodeId ?? this.detail.playContentId;
    }
    get heroEpisodeId(): string | undefined { return this.series?.selectionOwnsHero ? this.series.episodes?.[0]?.id : this.shownEpisodeId; }
    /** TVSeriesDetailView.selectedHeroPartId (silo-apple 45978a13): the hero's episode tab of a multi-episode video, kept for the row it was chosen on. */
    private heroPart: { readonly episode: string; readonly part: string } | undefined;
    /** The chosen tab; another hero episode opens on its first episode's tab. */
    get heroPartId(): string | undefined { return this.heroPart !== undefined && this.heroPart.episode === this.heroEpisodeId ? this.heroPart.part : undefined; }
    /** Focus on an episode tab selects it, so the synopsis follows focus as the episode row does. */
    selectHeroPart(id: string): void {
        const episode = this.heroEpisodeId;
        if (episode === undefined || this.heroPartId === id) return;
        this.heroPart = { episode, part: id };
        this.changed();
    }
    nextEpisodeLoading = false;
    nextEpisodeFailed = false;
    extraPending: string | undefined;
    extraFailed: string | undefined;
    shuffleSupported = false;
    shuffleSeasonSupported = false;
    shuffleStarting = false;
    /** The failure on screen as an alert, until OK or Back dismisses it. */
    alert: DetailsAlert | undefined;
    /** Details shows personal failures as Apple's alerts and holds unanswered writes; an owner without alerts keeps inline Retry. */
    presentsAlerts = false;
    private full = false;
    private restored = false;
    private readonly responses = new Map<string, unknown>();
    /** Bumped when a press or discard reads or writes a kind, so an older membership load cannot overwrite it. */
    private readonly personalGeneration = new Map<PersonalAction, number>();
    offline = false;
    private audioPick: { fileId: string; ordinal: number; inventory: string } | undefined;
    private audioAuto = false;
    private subtitlePick: { fileId: string; inventory: string; intent: SubtitleIntent } | undefined;
    private subtitleAuto = false;
    related: readonly Card[] | undefined;
    relatedFailed = false;
    personalSupported: boolean | undefined;
    personalFailed = false;
    /** Called when an audiobook watched refresh fetches the latest book state. */
    onAudiobookRefreshed: ((book: Audiobook) => void) | undefined;
    cardFlags: CardFlags | undefined;
    /** Shared with the other owners of this browse session; an owner of its own keeps a private one. */
    notInterestedStore = new NotInterestedStore();
    private stopNotInterested: (() => void) | undefined;
    /** The store's stamp when the read behind `detail` began, so a write answered since is not undone by it. */
    readStamp = 0;
    get notInterestedPending(): boolean { return this.notInterestedStore.pending(this.detail.id) !== undefined; }
    readonly values = new Map<PersonalAction, boolean>();
    readonly changes = new Map<PersonalAction, PersonalChange>();
    /** The profile's rating of this movie or series, 1 to 10, shown before the server confirms it; undefined when unrated. */
    userRating: number | undefined;
    private confirmedRating: number | undefined;
    private ratingSync: RatingSync = { kind: "idle" };
    private ratingWrite: Promise<RatingOutcome> | undefined;
    /** The earlier page of this title whose write run this page waits on; its queue is the title's one queue. */
    private ratingLead: DetailsState | undefined;
    /** Bumped by every rating change, so a Details read sent before it cannot put the older rating back. */
    ratingRevision = 0;
    readonly ratingEditor = new RatingEditor();
    private ratingMessageTimer: ReturnType<typeof setTimeout> | undefined;
    private controller: AbortController | undefined;
    private stopAuthority: (() => void) | undefined;
    private readonly session: NativeSession;
    private changed: (returnKey?: string) => void;
    private watchedChanged: (detail: ItemDetail, signal: AbortSignal) => Promise<void>;
    private readonly pendingElsewhere: () => boolean;
    private quality: () => string | undefined;
    private readonly capReady: (signal: AbortSignal) => Promise<void>;
    /** The open read's artwork query, so every re-read of the title returns the same image URLs. */
    private readonly artwork: Readonly<Record<string, string>>;

    constructor(detail: ItemDetail, session: NativeSession, changed: (returnKey?: string) => void, watchedChanged: (detail: ItemDetail, signal: AbortSignal) => Promise<void>, pendingElsewhere: () => boolean = () => false, translations?: DescriptionTranslations, quality: () => string | undefined = () => undefined, capReady: (signal: AbortSignal) => Promise<void> = async () => undefined, artwork: Readonly<Record<string, string>> = {}) {
        this.detail = detail;
        this.artwork = artwork;
        this.quality = quality;
        this.capReady = capReady;
        this.session = session;
        this.trailers = new TrailerFetch(
            signal => session.call({ ...detailOperations.refreshTrailers(detail.id), profileScoped: true, replayAfterRefresh: false, signal }),
            signal => session.call({ ...this.item(detail.id), retry: "never", profileScoped: true, replayAfterRefresh: false, signal }),
            found => { this.detail = { ...found, played: this.detail.played, watch: this.detail.watch }; },
            () => this.changed(),
        );
        this.descriptions = translations?.open({
            detail: () => this.detail,
            season: () => {
                const series = this.series;
                const number = series?.seasonNumber;
                if (series === undefined || number === undefined) return undefined;
                const season = series.seasons.find((item) => item.seasonNumber === number);
                return season === undefined ? undefined : { id: season.id, number };
            },
            episodes: () => this.series?.episodes,
            seriesId: () => this.detail.type === "series" ? this.detail.id : undefined,
            replaceDetail: (next) => {
                if (this.controller === undefined || this.controller.signal.aborted || next.id !== this.detail.id) return true;
                this.detail = next;
                this.changed();
                return next.pendingTranslationLanguage === undefined;
            },
            replaceEpisodes: (season, episodes) => {
                const series = this.series;
                if (series === undefined || series.seasonNumber !== season) return true;
                series.publishTranslatedEpisodes(season, episodes);
                return !episodes.some((episode) => episode.pendingTranslationLanguage !== undefined);
            },
            artwork: () => this.artwork,
            episodeArtwork: async () => await this.series?.episodeArtwork() ?? {},
            changed: () => this.changed(),
        });
        this.changed = changed;
        this.watchedChanged = watchedChanged;
        this.pendingElsewhere = pendingElsewhere;
        this.audioPreference = new PreplayAudioPreference(session, detail.seriesId || detail.id, () => this.changed(), async signal => {
            const refreshed = await session.call({ ...this.item(detail.id), profileScoped: true, signal });
            if (refreshed.id !== detail.id) throw new Error("Audio readback item mismatch");
            if (signal.aborted) return;
            this.detail = refreshed;
            this.audioTrackId();
        });
        this.subtitlePreference = new PreplayTrackPreference(subtitlePreferenceOperations, session, detail.seriesId || detail.id, () => this.changed(), async signal => {
            const refreshed = await session.call({ ...this.item(detail.id), profileScoped: true, signal });
            if (refreshed.id !== detail.id) throw new Error("Subtitle readback item mismatch");
            if (signal.aborted) return;
            this.detail = refreshed;
            this.subtitleIntent();
        });
        if (detail.played !== undefined && ["movie", "episode", "series", "season", "audiobook"].includes(detail.type)) this.values.set("watched", detail.played);
        this.userRating = this.confirmedRating = detail.userRating;
    }

    get pending(): boolean { return this.episodeWatchedPending || [...this.changes.values()].some(change => change.pending) || [...this.seasonStates.values()].some(state => state.pending) || this.ratingSync.kind === "writing" || this.ratingSync.kind === "reloading"; }

    /** ItemDetailViewModel.canRate: a live movie or series page. On a series it rates the series, never the episode the hero shows. */
    get canRate(): boolean { return this.controller !== undefined && (this.detail.type === "movie" || this.detail.type === "series"); }

    /** Select on the star button: opens editing, or saves or removes the draft. */
    selectRating(): void {
        if (!this.canRate) return;
        const write = this.ratingEditor.select(this.userRating ?? 0);
        if (write !== undefined) this.setRating(write.kind === "set" ? write.score : undefined);
        this.armRatingMessage();
        this.changed();
    }

    /** TVDetailActions `.task(id: messageGeneration)`: the message gets its full time again whenever the page shows. */
    private armRatingMessage(): void {
        clearTimeout(this.ratingMessageTimer);
        const generation = this.ratingEditor.messageGeneration;
        if (this.ratingEditor.message !== undefined) this.ratingMessageTimer = setTimeout(() => { this.ratingEditor.expireMessage(generation); this.changed(); }, RATING_MESSAGE_MS);
    }

    stepRating(step: RatingStep): void { this.ratingEditor.step(step); this.changed(); }

    /** Back while editing, or focus leaving the star button. */
    cancelRating(): void { if (this.ratingEditor.cancel()) this.changed(); }

    /**
     * ItemDetailViewModel.setRating: shown at once; one write at a time, and a value chosen meanwhile replaces any
     * queued one. A value equal to the confirmed one sends nothing. A failed write puts the confirmed value back.
     */
    private setRating(score: number | undefined): void {
        // PersonalStateSync.dispatch: a held rating is never sent again; the press shows the held alert instead.
        if (this.ratingSync.kind === "held" || this.ratingSync.kind === "reloading") {
            this.alert = heldAlert("rating");
            this.showRating(this.userRating);
            return;
        }
        this.ratingRevision++;
        this.showRating(score);
        const lead = this.ratingLead;
        if (lead !== undefined && lead.ratingSync.kind === "writing") {
            lead.ratingSync.queued = { score };
            lead.ratingRevision++;
            lead.showRating(score);
            return;
        }
        if (this.ratingSync.kind === "writing") { this.ratingSync.queued = { score }; return; }
        this.ratingSync = { kind: "writing" };
        this.ratingWrite = this.sendRatings(score);
    }

    /** Not tied to the page's controller: a screen opened over the page must not cut the write off. Only a change of profile drops it. */
    private async sendRatings(score: number | undefined): Promise<RatingOutcome> {
        const id = this.detail.id;
        const authority = this.session.authorityGeneration;
        let next = score;
        for (;;) {
            if (next !== this.confirmedRating) {
                try {
                    await this.session.call({ ...(next === undefined ? ratingOperations.deleteRating(id) : ratingOperations.setRating(id, next)), profileScoped: true, replayAfterRefresh: false });
                } catch (error) {
                    const dropped = this.session.authorityGeneration !== authority;
                    // MutationDelivery.unconfirmed: no answer may still mean the write landed, so it is held, not re-sent.
                    const held = !dropped && this.presentsAlerts && error instanceof ApiError && (error.failure.kind === "timeout" || error.failure.kind === "network");
                    return this.settleRatingFailure(dropped ? "dropped" : held ? "held" : "refused");
                }
                this.confirmedRating = next;
                this.detail = { ...this.detail, userRating: next };
                this.ratingRevision++;
            }
            const sync = this.ratingSync;
            if (sync.kind !== "writing" || sync.queued === undefined) break;
            next = sync.queued.score;
            this.ratingSync = { kind: "writing" };
        }
        this.ratingSync = { kind: "idle" };
        this.changed();
        return "applied";
    }

    /** Puts the confirmed rating back and drops any queued value. */
    private settleRatingFailure(outcome: Exclude<RatingOutcome, "applied">): RatingOutcome {
        this.ratingSync = { kind: outcome === "held" ? "held" : "idle" };
        this.showRating(this.confirmedRating);
        if (outcome !== "dropped" && this.presentsAlerts) this.alert = outcome === "held" ? heldAlert("rating") : ITEM_UPDATE_FAILED;
        this.changed();
        return outcome;
    }

    private seedRating(score: number | undefined): void {
        if (this.ratingSync.kind === "writing" || this.ratingSync.kind === "reloading") return;
        this.confirmedRating = score;
        this.showRating(score);
    }

    /** Carries a held rating, or takes over a rating write still out, from an earlier page of this title. */
    restoreRating(previous: DetailsState): void {
        if (this.detail.id !== previous.detail.id) return;
        if (this.presentsAlerts && (previous.ratingSync.kind === "held" || previous.ratingSync.kind === "reloading")) this.ratingSync = { kind: "held" };
        if (previous.ratingSync.kind === "writing") this.followRatingWrite(previous.ratingLead ?? previous);
    }

    private followRatingWrite(lead: DetailsState): void {
        const write = lead.ratingWrite;
        if (write === undefined) return;
        this.ratingLead = lead;
        this.ratingSync = { kind: "writing" };
        this.confirmedRating = lead.confirmedRating;
        this.showRating(lead.userRating);
        this.ratingWrite = write.then(outcome => {
            this.ratingLead = undefined;
            this.confirmedRating = lead.confirmedRating;
            this.detail = { ...this.detail, userRating: this.confirmedRating };
            this.ratingRevision++;
            if (outcome !== "applied") return this.settleRatingFailure(outcome);
            this.ratingSync = { kind: "idle" };
            this.showRating(this.confirmedRating);
            this.changed();
            return outcome;
        });
    }

    private showRating(score: number | undefined): void {
        this.userRating = score;
        this.ratingEditor.ratingChanged(score ?? 0);
    }
    readonly seasonStates = new Map<number, DetailsState>();
    private aggregateWatched: boolean | undefined;
    /** Counts watched readbacks, so a Details read sent before one lands cannot put the older state back. */
    watchedRevision = 0;
    /** TVMovieDetailView and TVSeriesDetailView: `isNotInterested` is nil, so More offers nothing, for anything but a movie or series and for a server that predates the mark. */
    get notInterested(): boolean | undefined {
        if (this.detail.type !== "movie" && this.detail.type !== "series") return undefined;
        const id = this.detail.id;
        return this.notInterestedStore.state(id, this.detail.notInterested, this.readStamp);
    }

    /** ItemDetailViewModel.toggleNotInterested: shown at once, kept once the server accepts it, put back with the update-failed alert when it does not. */
    toggleNotInterested(): void {
        const controller = this.controller;
        const current = this.notInterested;
        if (controller === undefined || current === undefined || this.notInterestedPending || this.busy) return;
        const target = !current;
        const id = this.detail.id;
        const write = this.notInterestedStore.set(this.session, id, target);
        this.changed();
        write.then(accepted => {
            if (this.controller === undefined || this.controller.signal.aborted) return;
            if (!accepted && this.presentsAlerts) this.alert = ITEM_UPDATE_FAILED;
            this.changed();
        });
    }

    get busy(): boolean { return this.pending || this.pendingElsewhere() || this.episodePreferencesBlocked; }

    acceptDetail(detail: ItemDetail): void {
        const retrySupporting = this.offline;
        this.offline = false;
        const changedTarget = this.detail.playContentId !== detail.playContentId;
        this.detail = detail;
        this.seedRating(detail.userRating);
        if (!detail.versions.some(file => file.fileId === this.selectedFileId)) this.selectedFileId = undefined;
        if (this.selectedEditionId !== undefined && !editions(detail.versions, detail.playbackVariants).some(cut => cut.id === this.selectedEditionId)) this.selectedEditionId = undefined;
        this.invalidateEpisodes();
        if (changedTarget) {
            this.nextEpisode = undefined;
            this.nextEpisodeLoading = false;
            this.nextEpisodeFailed = false;
        }
        if (changedTarget || this.nextEpisodeFailed || retrySupporting) this.loadNextEpisode();
        this.warmSeriesEpisodes();
        this.descriptions?.consider();
        this.catchMeUp?.follow();
        if (this.controller === undefined) return;
        if (this.personalFailed || retrySupporting) this.loadPersonal();
        if (!this.full) return;
        if (this.relatedFailed || retrySupporting) this.loadRelated();
        if (retrySupporting) this.loadSupportingPreferences();
    }

    start(mode: "full" | "personal" | "playback" = "full"): void {
        if (this.controller !== undefined) return;
        this.controller = new AbortController();
        this.adoptEpisodes();
        this.armRatingMessage();
        // The page draws again when a Not interested write for its title is answered, whichever surface sent it, while it is shown.
        this.stopNotInterested = this.notInterestedStore.subscribe(id => { if (id === this.detail.id) this.changed(); });
        for (const state of this.seasonStates.values()) state.start("personal");
        if (["movie", "episode"].includes(this.detail.type)) this.audioPreference.start();
        if (["movie", "episode"].includes(this.detail.type)) this.subtitlePreference.start();
        this.full = mode === "full";
        if (this.full && this.episodePreferenceDirty) this.episodePreferenceChanged(this);
        // Clear trailer resume before stop() so a later trailers.stop() cannot mark it resumable.
        this.stopAuthority = this.session.onAuthorityChange(() => { this.trailers.stop(false); this.stop(); this.changed(); });
        if (mode === "full") this.trailers.resume();
        if (mode === "playback") return;
        this.nextEpisodeState?.start("playback");
        for (const state of this.episodeStates.values()) state.start("playback");
        for (const [id, state] of this.previousEpisodeStates) if (state.audioPreference.failed || state.subtitlePreference.failed) this.queueEpisode(id);
        if (mode === "full") this.series?.start();
        if (mode === "full") this.warmSeriesEpisodes();
        if (mode === "full") this.loadSupportingPreferences();
        if (mode === "full" && (this.nextEpisode === undefined || this.restored) && !this.nextEpisodeFailed) this.loadNextEpisode();
        let interrupted = false;
        for (const [kind, change] of this.changes) {
            if (change.pending) {
                this.changes.set(kind, { ...change, pending: false, failed: true });
                interrupted = true;
            }
        }
        if (interrupted) this.changed();
        if (mode === "full" && (this.related === undefined || this.restored)) this.loadRelated();
        // A restored hold still lets the memberships refresh; the hold itself blocks any write until it is discarded.
        if (this.personalSupported === undefined || (this.restored && [...this.changes.values()].every(change => change.held === true))) this.loadPersonal();
        this.restored = false;
        if (this.full && this.controller !== undefined) this.descriptions?.attach(this.controller.signal);
        if (this.full && this.controller !== undefined) this.catchMeUp?.start();
    }

    /**
     * Episodes pass from visit to visit, and an earlier page of the title can return, so they answer to the page on screen.
     * Their old callbacks would hold every earlier visit's page and screen in memory.
     */
    private adoptEpisodes(): void {
        for (const state of [this.nextEpisodeState, this.previousNextEpisodeState, ...this.episodeStates.values(), ...this.previousEpisodeStates.values()]) {
            if (state === undefined) continue;
            state.changed = key => this.episodePreferenceChanged(state, key);
            state.watchedChanged = this.watchedChanged;
            state.quality = this.quality;
        }
    }

    private loadSupportingPreferences(): void {
        const controller = this.controller;
        if (controller === undefined) return;
        void this.read(operations.effectiveSettings([ADVISORY_KEY]), controller).then(values => {
            if (!this.current(controller)) return;
            this.showAdvisoryAge = values.get(ADVISORY_KEY)?.value === true;
            this.changed();
        }, () => { /* Missing advisory preferences keep the optional badge hidden. */ });
        if (this.detail.type !== "series") return;
        void this.read(operations.shuffleCapabilities(), controller).then(capability => {
            if (!this.current(controller)) return;
            this.shuffleSupported = capability.usable && capability.scopeKinds.includes("series");
            this.shuffleSeasonSupported = capability.usable && capability.scopeKinds.includes("season");
            this.changed();
        }, () => undefined);
    }

    stop(): void {
        this.stopNotInterested?.();
        this.stopNotInterested = undefined;
        this.cancelEpisodeFocus();
        for (const [kind, change] of this.changes) {
            if (change.pending) this.changes.set(kind, { ...change, pending: false, failed: true });
        }
        this.trailers.stop();
        this.pendingEpisodePanel = undefined;
        this.shuffleStarting = false;
        this.alert = undefined;
        if (this.ratingSync.kind === "reloading") this.ratingSync = { kind: "held" };
        this.ratingEditor.cancel();
        clearTimeout(this.ratingMessageTimer);
        for (const state of this.seasonStates.values()) state.stop();
        this.descriptions?.stop();
        this.catchMeUp?.stop();
        this.extraPending = undefined;
        this.episodeEpoch++;
        this.episodeController?.abort();
        this.episodeController = undefined;
        this.nextEpisodeState?.stop();
        for (const state of this.episodeStates.values()) state.stop();
        this.episodeReads.clear();
        this.episodeQueue.length = 0;
        this.episodeWorkers = 0;
        this.audioPreference.stop();
        this.subtitlePreference.stop();
        this.series?.stop();
        this.controller?.abort();
        this.controller = undefined;
        this.stopAuthority?.();
        this.stopAuthority = undefined;
        this.addToCollection?.stop();
        this.addToCollection = undefined;
        this.addToCollectionEmptyHint = false;
        this.addToCollectionAlertShown = false;
        this.panel = undefined;
        this.moreSubmenu = undefined;
        this.moreFocusKey = undefined;
        this.episodeWatchedPending = false;
        this.preparingPlay = false;
        this.nextEpisodeLoading = false;
    }

    /** True while this page generation is live, so a late image event cannot replace a stopped or hidden heading. */
    generationGuard(): () => boolean {
        const controller = this.controller;
        return () => controller !== undefined && this.current(controller);
    }

    select(fileId: string | undefined): void {
        if (fileId !== undefined && !this.detail.versions.some((file) => file.fileId === fileId)) return;
        const previousFileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        if (fileId !== undefined) {
            const picked = this.detail.versions.find(file => file.fileId === fileId);
            this.selectedEditionId = currentEdition(this.detail.versions, picked, this.detail.playbackVariants)?.id;
        }
        this.selectedFileId = fileId;
        const nextFileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        if (nextFileId !== previousFileId) {
            this.audioPick = undefined;
            if (this.subtitlePick?.intent.kind !== "off") this.subtitlePick = undefined;
        }
        this.changed();
    }

    /** DetailPlaybackSelection.selectEdition (silo-apple b4e4855e): return Version to Auto within the chosen cut. */
    selectEdition(id: string): void {
        if (!editions(this.detail.versions, this.detail.playbackVariants).some(cut => cut.id === id)) return;
        const previousFileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        this.selectedEditionId = id;
        this.selectedFileId = undefined;
        const nextFileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        if (nextFileId !== previousFileId) {
            this.audioPick = undefined;
            if (this.subtitlePick?.intent.kind !== "off") this.subtitlePick = undefined;
        }
        this.changed();
    }

    restore(previous: DetailsState | undefined): void {
        if (previous === undefined) return;
        this.restored = true;
        for (const [key, value] of previous.responses) this.responses.set(key, value);
        this.related = previous.related;
        this.nextEpisode = previous.nextEpisode?.id === this.detail.playContentId ? previous.nextEpisode : undefined;
        this.personalSupported = previous.personalSupported;
        for (const [key, value] of previous.values) if (key !== "watched") this.values.set(key, value);
        if (this.detail.id === previous.detail.id) this.trailers.restore(previous.trailers);
        // A hold outlives the owner: reopening the title must not let a press re-send an unanswered write. It arrives
        // settled, because the old owner's discard reload (if any) stopped with it. An owner that cannot show the held
        // alert inherits the hold as a failure that reconciles with a read before any write.
        if (this.detail.id === previous.detail.id) {
            for (const [kind, change] of previous.changes) if (change.held === true) this.changes.set(kind, { target: change.target, pending: false, failed: true, ...(this.presentsAlerts ? { held: true as const } : {}) });
        }
        this.restoreRating(previous);
        if (this.detail.versions.some(file => file.fileId === previous.failedPlay?.fileId)) this.failedPlay = previous.failedPlay;
        this.previousNextEpisodeState = previous.nextEpisodeState;
        this.focusedEpisodeId = previous.focusedEpisodeId;
        this.heroPart = previous.heroPart;
        this.episodePreferenceDirty = previous.episodePreferenceDirty;
        this.episodePreferenceSource = previous.episodePreferenceDirty ? previous.episodePreferenceSource : undefined;
        for (const [id, state] of previous.previousEpisodeStates) this.previousEpisodeStates.set(id, state);
        for (const [id, state] of previous.episodeStates) this.previousEpisodeStates.set(id, state);
        for (const id of previous.episodeRefusals) this.episodeRefusals.add(id);
        this.audioPreference.restore(previous.audioPreference);
        this.subtitlePreference.restore(previous.subtitlePreference);
        if (this.detail.versions.some(file => file.fileId === previous.selectedFileId)) this.selectedFileId = previous.selectedFileId;
        if (previous.selectedEditionId !== undefined && editions(this.detail.versions, this.detail.playbackVariants).some(cut => cut.id === previous.selectedEditionId)) {
            this.selectedEditionId = previous.selectedEditionId;
        }
        this.audioPick = previous.audioPick;
        this.audioAuto = previous.audioAuto;
        this.subtitlePick = previous.subtitlePick;
        this.subtitleAuto = previous.subtitleAuto;
        this.audioTrackId();
        this.subtitleIntent();
    }

    audioTrackId(explicitOnly = false): string | undefined {
        const fileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        const file = this.detail.versions.find(file => file.fileId === fileId);
        const pick = this.audioPick;
        if (pick === undefined) {
            if (explicitOnly) return undefined;
            const index = file?.effectiveAudioTrackIndex;
            return !this.audioAuto && index !== undefined && file?.audio?.[index] !== undefined ? `file:${fileId}:audio:${index}` : undefined;
        }
        if (pick.fileId !== fileId || file?.audio?.[pick.ordinal] === undefined || pick.inventory !== JSON.stringify([file.audio, file.audioMetadata])) {
            this.audioPick = undefined;
            return undefined;
        }
        return `file:${pick.fileId}:audio:${pick.ordinal}`;
    }

    showPanel(panel: NonNullable<DetailsState["panel"]>): void {
        const needsEpisode = panel !== "more" && panel !== "synopsis" && panel !== "catch-me-up" && this.detail.type === "series";
        if (needsEpisode && (this.nextEpisodeFailed || this.episodePreferencesBlocked || this.nextEpisode !== undefined && playChoices(this.nextEpisode, this.nextEpisodeState?.selectedFileId, this.nextEpisodeState?.preferredQuality, this.nextEpisodeState?.selectedEditionId) === undefined)) return;
        this.pendingEpisodePanel = undefined;
        const id = this.playbackTargetId;
        if (needsEpisode && this.nextEpisode === undefined && id !== undefined) {
            this.pendingEpisodePanel = { id, panel };
            this.loadNextEpisode();
            return;
        }
        this.panel = panel;
        this.moreSubmenu = undefined;
        this.moreFocusKey = undefined;
        if (panel === "more" && (this.detail.type === "movie" || this.detail.type === "series")) {
            const targetId = this.detail.type === "series" ? (this.detail.seriesId ?? this.detail.id) : this.detail.id;
            if (this.addToCollection === undefined || this.addToCollection.contentId !== targetId) {
                this.addToCollection?.stop();
                this.addToCollectionEmptyHint = false;
                this.addToCollectionAlertShown = false;
                this.addToCollection = new AddToCollectionModel(this.session, targetId, () => this.onAddToCollectionChanged(), collectionId => this.onCollectionChanged?.(collectionId));
            }
            this.addToCollection.open();
        }
        this.changed();
    }

    private onAddToCollectionChanged(): void {
        const model = this.addToCollection;
        const emptyHint = model !== undefined && model.hasLoaded && model.entries.length === 0;
        const alertShown = model?.hasMutationError === true && model.errorMessage !== undefined;
        const visibleChange = emptyHint !== this.addToCollectionEmptyHint || alertShown !== this.addToCollectionAlertShown;
        this.addToCollectionEmptyHint = emptyHint;
        this.addToCollectionAlertShown = alertShown;
        if (this.moreSubmenu === "add-to-collection" || visibleChange) {
            this.changed();
        }
    }

    openMoreSubmenu(submenu: "watched" | "add-to-collection"): void {
        if (this.panel !== "more") return;
        this.moreSubmenu = submenu;
        this.moreFocusKey = undefined;
        this.changed();
    }

    closeMoreSubmenu(): void {
        if (this.panel !== "more" || this.moreSubmenu === undefined) {
            this.closePanel();
            return;
        }
        this.moreFocusKey = this.moreSubmenu === "watched" ? "watched-submenu" : "add-to-collection-submenu";
        this.moreSubmenu = undefined;
        this.changed();
    }

    closePanel(): void {
        this.pendingEpisodePanel = undefined;
        const panel = this.panel;
        this.panel = undefined;
        this.moreSubmenu = undefined;
        this.moreFocusKey = undefined;
        if (panel === "catch-me-up") {
            this.catchMeUp?.close();
            // More opened it. Without its row there, focus goes to Play.
            const play = this.detail.type === "series" ? "next-episode" : this.playTarget?.resume === undefined ? "play" : "resume";
            this.changed(this.catchMeUp?.offered === true ? "more" : play);
            return;
        }
        this.changed(panel);
    }
    showAudio(): void { this.showPanel("audio"); }
    closeAudio(): void { this.closePanel(); }

    selectAudio(ordinal: number | undefined): void {
        if (this.preparingPlay) { this.closeAudio(); return; }
        const fileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        const file = this.detail.versions.find(file => file.fileId === fileId);
        if (file === undefined || (ordinal !== undefined && file.audio?.[ordinal] === undefined)) return;
        this.audioPick = ordinal === undefined ? undefined : { fileId: file.fileId, ordinal, inventory: JSON.stringify([file.audio, file.audioMetadata]) };
        this.audioAuto = ordinal === undefined;
        const track = ordinal === undefined ? undefined : file.audio?.[ordinal];
        this.audioPreference.choose(ordinal === undefined || track === undefined ? undefined : { ordinal, track });
        this.closeAudio();
    }

    subtitleIntent(): SubtitleIntent {
        const pick = this.subtitlePick;
        if (pick?.intent.kind === "off") return pick.intent;
        const fileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        const file = this.detail.versions.find(file => file.fileId === fileId);
        if (pick === undefined || pick.fileId !== fileId || pick.inventory !== JSON.stringify(file?.subtitles)) {
            this.subtitlePick = undefined;
            if (pick === undefined && !this.subtitleAuto) {
                const effective = file?.effectiveSubtitle;
                if (effective?.mode === "off") return { kind: effective.showForced ? "auto" : "off" };
                // With a chosen language, a track in the file can still stand in for the downloaded one.
                if (effective?.signature?.source === "downloaded" && !language(effective.language)) return { kind: "auto" };
                const match = effective && detailsSubtitle(file?.subtitles ?? [], effective);
                if (match !== undefined && file?.subtitles?.filter(track => matchesSubtitle(track, match)).length === 1) return { kind: "track", signature: match, saved: true };
            }
            return { kind: "auto" };
        }
        return pick.intent;
    }

    selectSubtitle(choice: number | "off" | undefined): void {
        if (this.preparingPlay) { this.closePanel(); return; }
        const fileId = playChoices(this.detail, this.selectedFileId, this.preferredQuality, this.selectedEditionId)?.fromStart.fileId;
        const file = this.detail.versions.find(file => file.fileId === fileId);
        if (file === undefined) return;
        let intent: SubtitleIntent;
        if (typeof choice === "number") {
            const track = file.subtitles?.[choice];
            if (track === undefined) return;
            intent = { kind: "track", signature: track };
        } else intent = { kind: choice === "off" ? "off" : "auto" };
        this.subtitlePick = choice === undefined ? undefined : { fileId: file.fileId, inventory: JSON.stringify(file.subtitles), intent };
        this.subtitleAuto = choice === undefined;
        const track = typeof choice === "number" ? file.subtitles?.[choice] : undefined;
        // An external sidecar with no stream index cannot be named on the preference wire. Apple leaves it unselected for persistence.
        if (track === undefined || track.selectionIndex !== undefined) this.subtitlePreference.choose(track === undefined ? choice === "off" ? "off" : undefined : { track });
        this.closePanel();
    }

    preparePlay(request: PlayRequest, clock: Clock, handoff: (request: PlayRequest) => void): void {
        const controller = this.controller;
        if (controller === undefined || this.preparingPlay || this.audioPreference.pending || this.audioPreference.failed || this.subtitlePreference.pending || this.subtitlePreference.failed) return;
        this.failedPlay = undefined;
        if (request.startSeconds === 0) { handoff(request); return; }
        this.preparingPlay = true;
        this.changed();
        freshPlayPosition(this.session, request, clock, controller.signal).then(position => {
            if (!this.current(controller)) return;
            this.preparingPlay = false;
            handoff({ ...request, startSeconds: position });
        }, () => {
            if (!this.current(controller)) return;
            this.preparingPlay = false;
            this.failedPlay = request;
            this.changed();
        });
    }

    deferPlay(request: PlayRequest): void { this.failedPlay = request; this.changed(); }

    playExtra(extra: LocalExtra, handoff: (request: PlayRequest) => void): void {
        const controller = this.controller;
        if (controller === undefined || this.extraPending !== undefined) return;
        const play = (fileId: string): void => handoff({ contentId: extra.contentId, fileId, title: extra.title || extra.kind, startSeconds: 0, extra: true });
        if (extra.fileId !== undefined) { play(extra.fileId); return; }
        this.extraPending = extra.contentId;
        this.extraFailed = undefined;
        this.changed();
        this.read(operations.catalogItemVersions(extra.contentId), controller).then(files => {
            if (!this.current(controller)) return;
            const file = files[0];
            if (file === undefined) throw new Error("Extra has no playback file");
            this.extraPending = undefined;
            play(file.fileId);
        }).catch(() => {
            if (!this.current(controller)) return;
            this.extraPending = undefined;
            this.extraFailed = extra.contentId;
            this.changed();
        });
    }

    private item(id: string): RequestSpec<ItemDetail> { return operations.getCatalogItem(id, this.artwork); }

    private async read<T>(spec: RequestSpec<T>, controller: AbortController, cachedDisplay = true, onFresh?: (value: T) => void): Promise<T> {
        try {
            const value = await this.session.call({ ...spec, profileScoped: true, signal: controller.signal });
            if (this.current(controller)) {
                this.responses.set(spec.path, value);
                onFresh?.(value);
            }
            return value;
        } catch (error) {
            // A 403 or 404 refuses this response. A later transport failure must not serve it.
            if (this.current(controller) && error instanceof ApiError && (error.status === 403 || error.status === 404)) this.responses.delete(spec.path);
            if (this.current(controller) && error instanceof ApiError && ["network", "timeout"].includes(error.failure.kind)) {
                this.offline = true;
                if (cachedDisplay && this.responses.has(spec.path)) return this.responses.get(spec.path) as T;
            }
            throw error;
        }
    }

    dismissAlert(): void {
        if (this.alert === undefined) return;
        this.alert = undefined;
        this.changed();
    }

    /** Discard Held Change: drop the unconfirmed write and reload what the server now holds for it. */
    discardHeld(): void {
        const held = this.alert;
        const kind = held?.held;
        if (kind === "rating") { this.discardHeldRating(held); return; }
        const change = kind === undefined ? undefined : this.changes.get(kind);
        const controller = this.controller;
        this.alert = undefined;
        if (kind === undefined || change === undefined || controller === undefined) { this.changed(); return; }
        // The control stays busy until the reload settles, so no press can act on the state it is replacing.
        // The hold stays marked until the reload succeeds, so leaving mid-reload carries it to the next owner.
        const reloading: PersonalChange = { target: change.target, pending: true, failed: false, held: true };
        this.personalGeneration.set(kind, (this.personalGeneration.get(kind) ?? 0) + 1);
        this.changes.set(kind, reloading);
        this.changed();
        void this.refresh(kind, controller, change.target, false).then(() => {
            if (!this.current(controller) || this.changes.get(kind) !== reloading) return;
            this.changes.delete(kind);
            this.changed();
        }, () => {
            if (!this.current(controller) || this.changes.get(kind) !== reloading) return;
            // The server state is still unknown: keep the hold and offer the discard again.
            this.changes.set(kind, change);
            this.alert = held;
            this.changed();
        });
    }

    private discardHeldRating(held: DetailsAlert | undefined): void {
        const controller = this.controller;
        this.alert = undefined;
        if (controller === undefined || this.ratingSync.kind !== "held") { this.changed(); return; }
        this.ratingSync = { kind: "reloading" };
        this.changed();
        const id = this.detail.id;
        void this.read(this.item(id), controller, false).then(detail => {
            if (!this.current(controller) || this.ratingSync.kind !== "reloading" || detail.id !== id) return;
            this.ratingSync = { kind: "idle" };
            this.ratingRevision++;
            this.detail = { ...this.detail, userRating: detail.userRating };
            this.seedRating(detail.userRating);
            this.changed();
        }, () => {
            if (!this.current(controller) || this.ratingSync.kind !== "reloading") return;
            this.ratingSync = { kind: "held" };
            this.alert = held;
            this.changed();
        });
    }

    /** ShuffleLauncher.start: More closes at once; a failure is the Couldn't Shuffle alert. */
    startShuffle(handoff: (request: PlayRequest) => void, season?: { readonly id: string }): void {
        const controller = this.controller;
        const supported = season === undefined ? this.shuffleSupported : this.shuffleSeasonSupported;
        if (controller === undefined || !supported || this.shuffleStarting || this.detail.type !== "series") return;
        this.shuffleStarting = true;
        this.closePanel();
        void (async () => {
            try {
                const shuffle = await this.session.call({ ...operations.createShuffle(season?.id ?? this.detail.id, season === undefined ? "series" : "season"), profileScoped: true, replayAfterRefresh: false, signal: controller.signal });
                if (!this.current(controller)) return;
                await this.capReady(controller.signal);
                if (!this.current(controller)) return;
                const request = await shufflePick(spec => this.read(spec, controller), shuffle, this.preferredQuality);
                if (!this.current(controller)) return;
                if (request === undefined) throw new Error("Shuffle has no playable file");
                handoff(request);
            } catch (error) {
                if (this.current(controller)) this.alert = shuffleFailure(error);
            } finally {
                if (this.current(controller)) { this.shuffleStarting = false; this.changed(); }
            }
        })();
    }


    private current(controller: AbortController): boolean {
        return this.controller === controller && !controller.signal.aborted;
    }

    loadNextEpisode(): void {
        if (!this.full || !["series", "season"].includes(this.detail.type)) return;
        const id = this.playbackTargetId;
        if (id !== undefined) { this.episodeFailures.delete(id); this.queueEpisode(id); }
        this.syncEpisode();
        this.changed();
    }

    warmSeriesEpisodes(translate = true): void {
        if (!["series", "season"].includes(this.detail.type)) return;
        const season = this.series?.seasons.find(season => season.seasonNumber === this.series?.seasonNumber);
        if (season !== undefined && (this.aggregateWatched !== undefined || season.userData !== undefined) && !this.seasonStates.has(season.seasonNumber)) {
            const owner = new DetailsState({ ...this.detail, id: season.id, type: "season", seriesId: this.detail.id, seasonNumber: season.seasonNumber, played: this.aggregateWatched ?? season.userData?.played },
                this.session, () => this.changed(), (detail, signal) => this.seasonWatchedChanged(detail, signal),
                () => this.pending || this.pendingElsewhere(), undefined, undefined, undefined, this.artwork);
            owner.cardFlags = this.cardFlags;
            owner.presentsAlerts = this.presentsAlerts;
            this.seasonStates.set(season.seasonNumber, owner);
            owner.start("personal");
        }
        // A pill selection applies once, while it still owns the hero. Episode
        // focus and Show Series Info clear that ownership; a later refresh must
        // not put the season's first episode back. TVSeriesDetailView.swift:740-745.
        if (this.series?.focusedGap) this.focusedEpisodeId = undefined;
        else if (this.series?.focusSelectedEpisode && this.series.selectionOwnsHero) {
            this.focusedEpisodeId = this.series.episodes?.[0]?.id;
        }
        // TVItemDetailView.selectFoldedEpisodeAnchor (silo-apple 45978a13): a visit to an episode a multi-episode video plays
        // (E16 of E15–E16) lands on that video's row, since the season list has none of its own.
        const anchor = this.focusedEpisodeId === undefined ? undefined : rowFor(this.series?.railEpisodes ?? [], this.focusedEpisodeId);
        let retargeted = false;
        if (anchor !== undefined && anchor.id !== this.focusedEpisodeId) {
            if (this.entryEpisodeId === this.focusedEpisodeId) this.entryEpisodeId = anchor.id;
            this.focusedEpisodeId = anchor.id;
            retargeted = true;
        }
        if (this.series?.railEpisodes !== undefined && this.focusedEpisodeId !== undefined && this.focusedEpisodeId !== this.entryEpisodeId && !this.series.railEpisodes.some(episode => episode.id === this.focusedEpisodeId)) this.focusedEpisodeId = undefined;
        const target = this.playbackTargetId;
        if (this.queuedFocusEpisode !== undefined && this.queuedFocusEpisode !== target) this.cancelEpisodeFocus();
        if (target !== undefined && !this.series?.selectionOwnsHero && (retargeted || this.focusedEpisodeId === undefined || this.shownEpisodeId !== this.focusedEpisodeId)) this.queueEpisode(target);
        this.syncEpisode();
        this.changed();
        this.descriptions?.consider(translate);
    }

    focusEpisode(id: string): void {
        if (!this.series?.railEpisodes?.some(episode => episode.id === id)) return;
        if (this.focusedEpisodeId === id && (this.episodeFocusDwell !== undefined || this.episodeStates.has(id) || this.episodeReads.has(id) || this.episodeFailures.has(id))) return;
        this.cancelEpisodeFocus();
        this.focusedEpisodeId = id;
        this.episodeFocusOwner = id;
        const cached = this.episodeStates.get(id);
        if (cached !== undefined) { this.episodeStates.delete(id); this.episodeStates.set(id, cached); }
        if (!this.episodeStates.has(id) && !this.episodeFailures.has(id)) {
            this.episodeFocusDwell = setTimeout(() => {
                this.episodeFocusDwell = undefined;
                if (this.episodeFocusOwner !== id || this.heroEpisodeId !== id) return;
                this.queueEpisode(id, true);
                this.syncEpisode();
                // The read reaches fetch only after microtasks; a synchronous repaint (140-180 ms on the S95C) would hold it back.
                const controller = this.controller;
                setTimeout(() => { if (controller !== undefined && this.current(controller)) this.changed(); }, 0);
            }, EPISODE_FOCUS_DWELL_MS);
        }
        this.syncEpisode();
        this.changed();
    }

    blurEpisode(id: string): void {
        if (this.focusedEpisodeId !== id) return;
        this.cancelEpisodeFocus();
        this.syncEpisode();
    }

    private cancelEpisodeFocus(): void {
        this.episodeFocusOwner = undefined;
        clearTimeout(this.episodeFocusDwell);
        this.episodeFocusDwell = undefined;
        const id = this.queuedFocusEpisode;
        const index = id === undefined ? -1 : this.episodeQueue.indexOf(id);
        if (index >= 0 && id !== undefined) {
            this.episodeQueue.splice(index, 1);
            this.episodeReads.delete(id);
        }
        this.queuedFocusEpisode = undefined;
    }

    private async seasonWatchedChanged(detail: ItemDetail, signal: AbortSignal): Promise<void> {
        await this.watchedChanged(detail, signal);
        const record = this.cardFlags?.listing();
        const [series, seasons] = await Promise.all([
            this.session.call({ ...this.item(this.detail.id), profileScoped: true, signal }),
            this.session.call({ ...operations.listSeriesSeasons(this.detail.id), profileScoped: true, signal }),
        ]);
        if (series.id !== this.detail.id || series.played === undefined) throw new Error("Series watch state missing");
        if (signal.aborted) return;
        record?.([series, ...seasons.map(row => ({ id: row.id, played: row.userData?.played }))]);
        this.invalidateEpisodes();
        this.detail = this.mergeDiscoveredTrailers(series);
        this.values.set("watched", series.played);
        this.watchedRevision++;
        this.aggregateWatched = undefined;
        if (this.series !== undefined) this.series.seasons = seasons;
        for (const [number, owner] of this.seasonStates) {
            const played = seasons.find(season => season.seasonNumber === number)?.userData?.played;
            if (played === undefined) continue;
            owner.values.set("watched", played);
            owner.detail = { ...owner.detail, played };
            owner.changes.delete("watched");
        }
        this.warmSeriesEpisodes();
    }

    /** TVSeriesDetailView.toggleDisplayedEpisodeWatched (silo-apple b4e4855e:899-907). */
    toggleEpisodeWatched(episodeId: string, played: boolean): void {
        const controller = this.controller;
        if (controller === undefined || this.busy || this.detail.type !== "series") return;
        this.episodeWatchedPending = true;
        this.changed();
        const finish = this.cardFlags?.changing(episodeId, "watched");
        const episodeDetail: ItemDetail = {
            ...this.detail,
            id: episodeId,
            type: "episode",
            seriesId: this.detail.id,
            seasonNumber: this.series?.seasonNumber,
            played,
        };
        void (async () => {
            try {
                await this.session.call({ ...detailOperations.setPersonal("watched", episodeId, played), profileScoped: true, replayAfterRefresh: false, signal: controller.signal });
                finish?.(played);
                if (!this.current(controller)) return;
                await this.seasonWatchedChanged(episodeDetail, controller.signal);
            } catch {
                finish?.();
                if (!this.current(controller)) return;
                if (this.presentsAlerts) this.alert = seasonWatchedFailed();
            } finally {
                if (this.current(controller)) {
                    this.episodeWatchedPending = false;
                    this.changed();
                }
            }
        })();
    }

    cachedEpisode(id: string): DetailsState | undefined { return this.episodeStates.get(id); }

    noteEpisodePreference(id: string, external = false, seriesId?: string): void {
        const sharedSeries = external && ["series", "season"].includes(this.detail.type) && seriesId === (this.detail.seriesId || this.detail.id);
        if (sharedSeries || this.episodeStates.has(id) || this.previousEpisodeStates.has(id)) {
            this.episodePreferenceDirty = true;
            this.episodePreferenceSource = external ? undefined : id;
        }
    }

    retryPreference(kind: "audio" | "subtitles", owner: DetailsState): void {
        if (this.previousEpisodeStates.get(owner.detail.id) === owner && this.episodeStates.get(owner.detail.id) !== owner) {
            this.episodeFailures.delete(owner.detail.id);
            this.queueEpisode(owner.detail.id);
            this.syncEpisode();
            this.changed();
        } else if (kind === "audio") owner.audioPreference.retry();
        else owner.subtitlePreference.retry();
    }

    showSeriesOverview(): void {
        this.cancelEpisodeFocus();
        this.focusedEpisodeId = undefined;
        if (this.series !== undefined) {
            this.series.selectionOwnsHero = false;
            this.series.focusedGap = undefined;
        }
        this.warmSeriesEpisodes(); this.closePanel();
    }

    restoreSeasonStates(previous: DetailsState | undefined): void {
        for (const [number, prior] of previous?.seasonStates ?? []) {
            const season = this.series?.seasons.find(season => season.seasonNumber === number);
            if (season === undefined) continue;
            const owner = new DetailsState({ ...prior.detail, played: season.userData?.played }, this.session, () => this.changed(),
                (detail, signal) => this.seasonWatchedChanged(detail, signal), () => this.pending || this.pendingElsewhere(), undefined, undefined, undefined, this.artwork);
            owner.cardFlags = this.cardFlags;
            owner.presentsAlerts = this.presentsAlerts;
            for (const [kind, change] of prior.changes) owner.changes.set(kind, { ...change, pending: false, failed: true });
            this.seasonStates.set(number, owner);
        }
    }

    private syncEpisode(): void {
        const id = this.playbackTargetId;
        this.nextEpisodeState = id === undefined ? undefined : this.episodeStates.get(id);
        const previous = id === undefined || this.episodeRefusals.has(id) ? undefined : this.previousEpisodeStates.get(id) ?? (this.previousNextEpisodeState?.detail.id === id ? this.previousNextEpisodeState : undefined);
        if (id !== undefined && this.nextEpisodeState === undefined && previous !== undefined && !previous.audioPreference.pending && !previous.audioPreference.failed && !previous.subtitlePreference.pending && !previous.subtitlePreference.failed && this.controller !== undefined) {
            const state = new DetailsState(previous.detail, this.session, key => this.episodePreferenceChanged(state, key), this.watchedChanged, this.pendingElsewhere, undefined, this.quality, undefined, this.artwork);
            state.restore(previous);
            this.episodeStates.set(id, state);
            state.start("playback");
            this.nextEpisodeState = state;
        }
        this.nextEpisodeState ??= previous;
        this.nextEpisode = this.nextEpisodeState?.detail;
        this.nextEpisodeFailed = this.nextEpisodeState === undefined && ["series", "season"].includes(this.detail.type) && id !== undefined && this.episodeFailures.has(id);
        this.nextEpisodeLoading = id !== undefined && this.episodeReads.has(id);
    }

    /** An explicit menu hold keeps a queued focus read alive when focus moves into the menu. */
    readMenuEpisode(id: string): boolean {
        if (this.series === undefined) return this.episodeReads.has(id);
        this.queueEpisode(id);
        return true;
    }

    private queueEpisode(id: string, focusOnly = false): void {
        // Explicit activation promotes a queued focus read; blur must not cancel it.
        if (!focusOnly && this.queuedFocusEpisode === id) this.queuedFocusEpisode = undefined;
        if (this.controller === undefined || this.episodeStates.has(id) || this.episodeReads.has(id) || this.episodeFailures.has(id)) return;
        if (focusOnly) this.queuedFocusEpisode = id;
        this.episodeReads.add(id);
        this.episodeController ??= new AbortController();
        this.episodeQueue.push(id);
        this.drainEpisodes();
    }

    private drainEpisodes(): void {
        const controller = this.controller;
        const episodeController = this.episodeController, epoch = this.episodeEpoch;
        if (controller === undefined || episodeController === undefined) return;
        const current = (): boolean => this.current(controller) && this.episodeEpoch === epoch;
        while (this.episodeWorkers < EPISODE_PREFETCH_CONCURRENCY && this.episodeQueue.length > 0) {
            const id = this.episodeQueue.shift();
            if (id === undefined) break;
            this.episodeWorkers++;
            const order = this.cardFlags?.stamp();
            this.session.call({ ...this.item(id), profileScoped: true, signal: episodeController.signal }).then(detail => {
                if (!current()) return;
                if (detail.id !== id || detail.type !== "episode") throw new ApiError({ kind: "invalid_response", path: "nextEpisode.item" });
                if (order !== undefined) this.cardFlags?.read(detail, order);
                this.episodeRefusals.delete(id);
                const state = new DetailsState(detail, this.session, key => this.episodePreferenceChanged(state, key), this.watchedChanged, this.pendingElsewhere, undefined, this.quality, undefined, this.artwork);
                // The fallback already on screen can hold this visit's version, audio, or subtitles.
                const active = this.episodeStates.get(id);
                const retained = active ?? this.previousEpisodeStates.get(id) ?? (this.previousNextEpisodeState?.detail.id === id ? this.previousNextEpisodeState : undefined);
                state.restore(retained);
                this.previousEpisodeStates.delete(id);
                this.episodeStates.set(id, state);
                state.start("playback");
                if (active !== undefined && active !== state) active.stop();
            }).catch(error => {
                if (!current()) return;
                this.episodeFailures.add(id);
                if (error instanceof ApiError && ["network", "timeout"].includes(error.failure.kind)) this.offline = true;
                else { this.episodeRefusals.add(id); this.episodeStates.get(id)?.stop(); this.episodeStates.delete(id); }
            }).finally(() => {
                if (!current()) return;
                this.episodeWorkers--;
                this.episodeReads.delete(id);
                this.syncEpisode();
                const pending = this.pendingEpisodePanel;
                if (pending?.id === id) {
                    this.pendingEpisodePanel = undefined;
                    if (this.playbackTargetId === id && this.nextEpisode !== undefined) this.panel = pending.panel;
                }
                this.pruneEpisodeOwners();
                this.changed();
                this.drainEpisodes();
            });
        }
    }

    private pruneEpisodeOwners(): void {
        // Tizen retains live preference owners rather than Apple's decoded ResponseCache values.
        // Keep a small revisit window, but never discard unfinished user work.
        const owners = new Map([...this.previousEpisodeStates, ...this.episodeStates]);
        for (const [id, state] of owners) {
            if (this.episodeStates.size + this.previousEpisodeStates.size <= EPISODE_OWNER_CACHE_LIMIT) break;
            if (id === this.playbackTargetId || id === this.pendingEpisodePanel?.id || this.episodeReads.has(id)
                || state.busy || state.preparingPlay || state.failedPlay !== undefined || state.panel !== undefined
                || state.audioPreference.pending || state.audioPreference.failed || state.subtitlePreference.pending || state.subtitlePreference.failed) continue;
            state.stop();
            this.episodeStates.delete(id);
            this.previousEpisodeStates.delete(id);
        }
    }

    private invalidateEpisodes(): void {
        this.cancelEpisodeFocus();
        this.episodeEpoch++;
        this.episodeController?.abort();
        this.episodeController = undefined;
        for (const [id, state] of this.episodeStates) { this.previousEpisodeStates.set(id, state); state.stop(); }
        this.episodeStates.clear();
        this.episodeReads.clear();
        this.episodeFailures.clear();
        this.episodeQueue.length = 0;
        this.episodeWorkers = 0;
    }

    private episodePreferenceChanged(state: DetailsState, key?: string): void {
        if (state.audioPreference.pending || state.subtitlePreference.pending) {
            this.episodePreferenceDirty = true;
        }
        if (this.episodePreferenceDirty && !this.episodePreferencesBlocked && this.controller !== undefined) {
            this.episodePreferenceDirty = false;
            const owners = new Map([...this.previousEpisodeStates, ...this.episodeStates]);
            const ids = [...new Set([...owners.keys(), ...this.episodeReads])];
            for (const [episodeId, owner] of owners) {
                if (episodeId !== this.episodePreferenceSource) {
                    owner.audioPick = undefined; owner.subtitlePick = undefined;
                    owner.audioAuto = false; owner.subtitleAuto = false;
                    if (owner.failedPlay !== undefined) {
                        const { audioTrackId: _audio, subtitle: _subtitle, ...request } = owner.failedPlay;
                        owner.failedPlay = { ...request, subtitle: { kind: "auto" } };
                    }
                }
            }
            this.episodePreferenceSource = undefined;
            this.invalidateEpisodes();
            this.previousNextEpisodeState = undefined;
            for (const episodeId of ids) this.queueEpisode(episodeId);
            this.syncEpisode();
        }
        this.pruneEpisodeOwners();
        this.changed(key);
    }

    loadRelated(): void {
        const controller = this.controller;
        if (controller === undefined) return;
        this.relatedFailed = false;
        this.changed();
        const record = this.cardFlags?.listing();
        this.read(detailOperations.similar(this.detail.id), controller, true, page => record?.(page.items)).then((page) => {
            if (!this.current(controller)) return;
            // TVSimilarRail.swift:158-161 asks for 12 and shows them as sent.
            this.related = page.items.slice(0, RELATED_LIMIT);
            this.changed();
        }, () => {
            if (!this.current(controller)) return;
            this.relatedFailed = true;
            this.changed();
        });
    }

    loadPersonal(): void {
        const controller = this.controller;
        if (controller === undefined) return;
        if (!["movie", "series", "episode", "audiobook"].includes(this.detail.type)) {
            this.personalSupported = false;
            this.changed();
            return;
        }
        this.personalFailed = false;
        this.changed();
        const isAudiobook = this.detail.type === "audiobook";
        const generation = { watchlist: this.personalGeneration.get("watchlist"), favorites: this.personalGeneration.get("favorites") };
        const read = async (): Promise<void> => {
            const supported = await this.read(detailOperations.personalCapability(), controller);
            if (!this.current(controller)) return;
            if (!supported) { this.personalSupported = false; return; }
            if (isAudiobook) {
                const favorites = await this.read(detailOperations.membership("favorites", this.detail.id), controller);
                if (!this.current(controller)) return;
                if (favorites.id !== this.detail.id) throw new Error("Membership item mismatch");
                if (this.personalGeneration.get("favorites") === generation.favorites) this.values.set("favorites", favorites.member);
                this.personalSupported = true;
                return;
            }
            const [watchlist, favorites] = await Promise.all([
                this.read(detailOperations.membership("watchlist", this.detail.id), controller),
                this.read(detailOperations.membership("favorites", this.detail.id), controller),
            ]);
            if (!this.current(controller)) return;
            if (watchlist.id !== this.detail.id || favorites.id !== this.detail.id) throw new Error("Membership item mismatch");
            if (this.personalGeneration.get("watchlist") === generation.watchlist) this.values.set("watchlist", watchlist.member);
            if (this.personalGeneration.get("favorites") === generation.favorites) this.values.set("favorites", favorites.member);
            this.personalSupported = true;
        };
        read().then(() => {
            if (this.current(controller)) this.changed();
        }, (error: unknown) => {
            if (!this.current(controller)) return;
            if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
                this.personalSupported = false;
                // 501 is not a 403/404, and one refused membership can sit beside a newer capability answer.
                this.responses.delete(detailOperations.personalCapability().path);
                if (!isAudiobook) this.responses.delete(detailOperations.membership("watchlist", this.detail.id).path);
                this.responses.delete(detailOperations.membership("favorites", this.detail.id).path);
            } else this.personalFailed = true;
            this.changed();
        });
    }

    /** A failed write is reconciled by a read before an explicit retry can send it again. */
    change(kind: PersonalAction, target: boolean, reconcile = false): void {
        const controller = this.controller;
        if (controller === undefined || this.busy || !this.values.has(kind)) return;
        // PersonalStateSync.set: a held change is never sent again; the press shows the held alert instead.
        if (this.presentsAlerts && this.changes.get(kind)?.held === true) { this.alert = heldAlert(kind); this.changed(); return; }
        this.personalGeneration.set(kind, (this.personalGeneration.get(kind) ?? 0) + 1);
        this.changes.set(kind, { target, pending: true, failed: false });
        this.changed();
        let unanswered = false;
        const run = async (): Promise<void> => {
            if (reconcile) {
                const actual = await this.refresh(kind, controller, target, false);
                if (!this.current(controller) || actual === target) return;
            }
            if (!this.current(controller)) return;
            const finish = this.cardFlags?.changing(this.detail.id, kind);
            try {
                await this.session.call({ ...detailOperations.setPersonal(kind, this.detail.id, target), profileScoped: true, replayAfterRefresh: false, signal: controller.signal });
            } catch (error) {
                finish?.();
                // MutationDelivery.unconfirmed: no answer may still mean the write landed. A network failure here
                // cannot tell an unsent request from a lost answer, so it is held like a timeout.
                unanswered = error instanceof ApiError && (error.failure.kind === "timeout" || error.failure.kind === "network");
                throw error;
            }
            finish?.(target);
            if (!this.current(controller)) return;
            const actual = await this.refresh(kind, controller, target, true);
            if (actual !== target) throw new Error("Personal state was not applied");
        };
        run().then(() => {
            if (!this.current(controller)) return;
            this.changes.delete(kind);
            this.changed();
        }, () => {
            if (!this.current(controller)) return;
            const held = this.presentsAlerts && unanswered && this.detail.type !== "season";
            this.changes.set(kind, { target, pending: false, failed: true, ...(held ? { held: true as const } : {}) });
            if (this.presentsAlerts) this.alert = this.detail.type === "season" ? seasonWatchedFailed() : held ? heldAlert(kind) : ITEM_UPDATE_FAILED;
            this.changed();
        });
    }

    private async refresh(kind: PersonalAction, controller: AbortController, requested = false, writeAccepted = false): Promise<boolean> {
        const order = this.cardFlags?.stamp();
        if (kind === "watched") {
            if (this.detail.type === "audiobook") {
                const book = await this.read(operations.getAudiobook(this.detail.id), controller, false);
                if (book.id !== this.detail.id) throw new Error("Watch state missing");
                if (!this.current(controller)) return book.played;
                const detail = audiobookItemDetail(book);
                await this.watchedChanged(detail, controller.signal);
                if (this.current(controller)) {
                    this.detail = detail;
                    this.onAudiobookRefreshed?.(book);
                    this.values.set(kind, book.played);
                    if (order !== undefined) this.cardFlags?.read(detail, order);
                    this.watchedRevision++;
                }
                return book.played;
            }
            const detail = await this.read(this.item(this.detail.id), controller, false);
            if (detail.id !== this.detail.id || detail.played === undefined) throw new Error("Watch state missing");
            if (!this.current(controller)) return detail.played;
            await this.watchedChanged(detail, controller.signal);
            if (this.current(controller)) {
                // Series played:false only means the show is incomplete. Copy it onto seasons
                // after that write was accepted, or when the read shows the whole series watched.
                // A lost unwatched answer is separate: the series was fully watched and this read
                // matches that request, so the write took effect. Refresh the seasons already
                // loaded from their rollups, and drop the series aggregate so a season opened
                // later uses the rollup it was read with. Do that before accepting the read; if
                // the refresh fails, the series stays watched and Retry can try again.
                const unwatchedLanded = detail.type === "series" && !writeAccepted && requested === false && detail.played === false && this.values.get(kind) === true;
                const recordSeasons = this.cardFlags?.listing();
                const rollups = unwatchedLanded ? await this.read(operations.listSeriesSeasons(this.detail.id), controller) : undefined;
                if (!this.current(controller)) return detail.played;
                // Discovery may have published trailers while this watched readback was
                // in flight; keep the richer extras/videos rather than wiping them.
                this.detail = this.mergeDiscoveredTrailers(detail);
                this.values.set(kind, detail.played);
                if (order !== undefined) this.cardFlags?.read(detail, order);
                this.watchedRevision++;
                if (detail.type === "series" && detail.played === requested && (detail.played === true || writeAccepted)) {
                    this.aggregateWatched = detail.played;
                    // A page owner that replaces this one rebuilds its season owners from these rollups.
                    if (this.series !== undefined) this.series.seasons = this.series.seasons.map(season => season.userData === undefined ? season : { ...season, userData: { ...season.userData, played: requested } });
                    recordSeasons?.(this.series?.seasons.map(season => ({ id: season.id, played: season.userData?.played })) ?? []);
                    for (const owner of this.seasonStates.values()) {
                        owner.values.set("watched", detail.played);
                        owner.detail = { ...owner.detail, played: detail.played };
                        owner.changes.delete("watched");
                    }
                } else if (rollups !== undefined) {
                    if (this.series !== undefined) this.series.seasons = rollups;
                    this.aggregateWatched = undefined;
                    recordSeasons?.(rollups.map(season => ({ id: season.id, played: season.userData?.played })));
                    for (const [number, owner] of this.seasonStates) {
                        const played = rollups.find(season => season.seasonNumber === number)?.userData?.played;
                        if (played === undefined) continue;
                        owner.values.set("watched", played);
                        owner.detail = { ...owner.detail, played };
                        owner.changes.delete("watched");
                    }
                }
                this.invalidateEpisodes();
                this.focusedEpisodeId = undefined;
                this.nextEpisode = undefined;
                this.nextEpisodeLoading = false;
                this.nextEpisodeFailed = false;
                this.loadNextEpisode();
                this.warmSeriesEpisodes();
            }
            return detail.played;
        }
        const membership = await this.read(detailOperations.membership(kind, this.detail.id), controller, false);
        if (membership.id !== this.detail.id) throw new Error("Membership item mismatch");
        if (this.current(controller)) {
            this.values.set(kind, membership.member);
            if (order !== undefined) this.cardFlags?.read({ id: membership.id, [kind === "favorites" ? "favorite" : "watchlist"]: membership.member }, order);
        }
        return membership.member;
    }

    /** Keep trailers discovery published while an older watched readback finishes. */
    private mergeDiscoveredTrailers(detail: ItemDetail): ItemDetail {
        const videos = detail.videos.length >= this.detail.videos.length ? detail.videos : this.detail.videos;
        const extras = (detail.extras?.length ?? 0) >= (this.detail.extras?.length ?? 0) ? detail.extras : this.detail.extras;
        return extras === undefined ? { ...detail, videos } : { ...detail, videos, extras };
    }
}
