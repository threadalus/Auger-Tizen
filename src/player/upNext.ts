// Up Next: the panel offered while a video still plays, and the card shown once it has ended. Both look up what follows (the next
// episode, a Shuffle's pick, On Deck), count down to it, and hand the choice to the player to start.
import type { Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import { abortedError, type RequestSpec } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import { markerAt } from "../contracts/v2/markers.ts";
import type { PlaybackPlan } from "../contracts/v2/playback.ts";
import { AUTO_NEXT_KEY } from "../contracts/v2/settings.ts";
import type { Shuffle } from "../contracts/v2/shuffle.ts";
import { type MessageKey, translate } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { type EpisodeSpoilerSettings } from "../ui/episodeSpoilers.ts";
import type { ResolutionCap } from "../ui/resolutionCap.ts";
import type { Attempt } from "./attempt.ts";
import type { PlaybackView, PlayRequest } from "./controller.ts";
import { laterEpisodes, nextEpisode, onDeckPlays, readOnDeck } from "./nextEpisode.ts";
import { advanceShufflePick, nextShufflePart, refreshShuffle, shufflePick, skipShuffle } from "./nextShuffle.ts";
import type { PlayerStillWatchingGuard } from "./stillWatchingGuard.ts";
import { AUTOPLAY_COUNTDOWN_SECONDS, endCreditsStart, finishedTitle, hideSpoilers, loadPresentation, MANUAL_COUNTDOWN_THRESHOLD_SECONDS, NEXT_UP_END_SECONDS, refused } from "./upNextItem.ts";

type Read = <T>(spec: RequestSpec<T>) => Promise<T>;
type FinishedCard = Extract<PlaybackView, { readonly phase: "completion" }>;
type PlayingView = Extract<PlaybackView, { readonly phase: "playing" | "paused" }>;

/** A video that ended, until its successor starts or the viewer leaves. */
interface Completion {
    readonly attempt: Attempt;
    readonly abort: AbortController;
    readonly returnTitle?: PlayRequest | undefined;
    /** Absent until the first end card, null after the warning has expired. */
    cancelNotice?: (() => void) | null;
    pending: boolean;
    /** The card's pick is one Apple counts down to (the next episode or a Shuffle pick), not an On Deck title. */
    autoplays: boolean;
    pickingAnother: AbortController | undefined;
    advancingShuffle: boolean;
    advanceAbort?: AbortController | undefined;
    /** The Shuffle moved on, but its new pick could not be looked up. A Retry looks it up again. */
    advancedShuffle?: { readonly shuffle: Shuffle; readonly unattended: boolean } | undefined;
    shuffleScopeLabel?: string | undefined;
    shuffleAdvance?: { readonly unattended: boolean } | undefined;
}

/** The art of what was just watched, already read: for a page with nothing next, and for the same show's next episode before its own page answers. */
function finishedBackdrop(attempt: Attempt, next: PlayRequest | undefined): string | undefined {
    const detail = attempt.hud.metadata;
    if (next !== undefined) return detail?.seriesId !== undefined && detail.seriesId === next.seriesId ? detail.seriesBackdropUrl : undefined;
    return detail?.seriesBackdropUrl ?? detail?.backdropUrl;
}

/** What Up Next may ask of the video player. */
export interface UpNextPlayer {
    attempt(): Attempt | undefined;
    view(): PlaybackView;
    show(view: PlaybackView): void;
    draw(attempt: Attempt): void;
    /** Starts a successor. `unattended`: nobody pressed anything, so Still Watching keeps counting. */
    start(request: PlayRequest, unattended: boolean, returnTitle?: PlayRequest): void;
    /** The viewer chose this one. */
    play(request: PlayRequest): void;
    /** The sleep timer ran out: the next attempt starts paused. */
    holdNext(): void;
    resume(): void;
    close(reason: "back" | "completed"): void;
    seek(seconds: number): void;
    leave(attempt: Attempt): void;
    /** Ends the session. A failure that may clear does not reject; `refusedLate` hears of one the server refused after that. */
    endSession(attempt: Attempt, refusedLate: () => boolean): Promise<void>;
    applyAutoNextRead(attempt: Attempt, epoch: number, value: boolean): void;
    /** Still Watching wants an answer before anything plays on its own. */
    gated(): boolean;
    canPaint(attempt: Attempt): boolean;
    paintRect(attempt: Attempt): void;
    flushPendingRect(attempt: Attempt): void;
}

export interface UpNextDeps {
    readonly session: NativeSession;
    readonly clock: Clock;
    readonly stillWatching: PlayerStillWatchingGuard;
    readonly spoilers: (() => EpisodeSpoilerSettings) | undefined;
    readonly resolutionCap: Pick<ResolutionCap, "quality" | "ready"> | undefined;
}

export class UpNext {
    private readonly player: UpNextPlayer;
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly stillWatching: PlayerStillWatchingGuard;
    private readonly spoilers: (() => EpisodeSpoilerSettings) | undefined;
    private readonly resolutionCap: Pick<ResolutionCap, "quality" | "ready"> | undefined;
    private completion: Completion | undefined;
    private cancelCountdown: (() => void) | undefined;
    /** The successor chosen, until it starts; a failed start plays it again. */
    private nextStart: PlayRequest | undefined;
    private nextStartUnattended = false;
    private controlsVisible = false;

    constructor(player: UpNextPlayer, deps: UpNextDeps) {
        this.player = player;
        this.session = deps.session;
        this.clock = deps.clock;
        this.stillWatching = deps.stillWatching;
        this.spoilers = deps.spoilers;
        this.resolutionCap = deps.resolutionCap;
    }

    /** A video has ended and its successor has not started. */
    get finishing(): boolean {
        return this.completion !== undefined;
    }

    get owed(): PlayRequest | undefined {
        return this.nextStart;
    }

    /** The attempt behind the finished card, once its session has ended. */
    get finished(): Attempt | undefined {
        const attempt = this.completion?.attempt;
        return attempt !== undefined && attempt === this.player.attempt() && attempt.session?.canAdvance ? attempt : undefined;
    }

    private liveAttempt(): Attempt | undefined {
        const attempt = this.player.attempt();
        return attempt?.live === true ? attempt : undefined;
    }

    // --- the video ends ---

    finish(attempt: Attempt): void {
        if (attempt.request.tvReceivedAt !== undefined || (attempt.promptSeconds === undefined && attempt.stoppedEarlyAt === undefined)) {
            this.player.close("completed");
            return;
        }
        this.beginCompletion(attempt);
    }

    private beginCompletion(attempt: Attempt, shuffleAdvance?: { readonly unattended: boolean }, selection?: { next?: PlayRequest; back?: PlayRequest | undefined }): void {
        attempt.endedDuringChange = false;
        this.player.leave(attempt);
        this.nextStart = selection?.next;
        this.nextStartUnattended = false;
        this.completion = { attempt, returnTitle: selection?.back, abort: new AbortController(), pending: false, autoplays: false, pickingAnother: undefined, advancingShuffle: false, shuffleScopeLabel: attempt.request.shuffleScopeLabel, ...(shuffleAdvance === undefined ? {} : { shuffleAdvance }) };
        this.retry();
    }

    /** Looks up what follows again. False when no video has ended. */
    retry(): boolean {
        const completion = this.completion;
        if (completion === undefined) return false;
        const view = this.player.view();
        if (view.phase === "completion" && view.state === "failed" && !view.retryable) return true;
        if (completion.pending || completion.abort.signal.aborted || completion.attempt.signal.aborted) return true;
        completion.pending = true;
        void this.finishCompletion(completion);
        return true;
    }

    /** Drops the finished card. */
    cancel(): void {
        this.stopCountdown();
        this.completion?.cancelNotice?.();
        this.completion?.abort.abort();
        this.completion = undefined;
    }

    /** Drops the finished card and the successor it chose. */
    close(): void {
        this.cancel();
        this.nextStart = undefined;
    }

    private stopCountdown(): void {
        this.cancelCountdown?.();
        this.cancelCountdown = undefined;
    }

    /** The successor takes over from the finished card. */
    private startNext(request: PlayRequest, unattended: boolean): void {
        const back = this.completion?.returnTitle;
        this.cancel();
        this.nextStart = request;
        this.player.start(request, unattended, back?.contentId === request.contentId ? undefined : back);
    }

    /**
     * The sleep timer ran out: nothing counts down or plays on its own, and a Shuffle advance in flight is cancelled.
     * True when a successor is owed already (Play Now pressed, or a countdown that fired).
     */
    sleep(): boolean {
        const completion = this.completion;
        const held = this.liveAttempt() ?? completion?.attempt;
        if (held !== undefined) {
            held.offer.sleepHeld = true;
            this.cancelCreditsCountdown(held);
        }
        this.stopCountdown();
        if (completion === undefined) return false;
        if (completion.advancingShuffle) {
            completion.advanceAbort?.abort();
            completion.advancingShuffle = false;
        }
        const view = this.player.view();
        if (view.phase === "completion") this.player.show({ ...view, countdown: undefined });
        return this.nextStart !== undefined || completion.shuffleAdvance !== undefined || completion.advancedShuffle !== undefined;
    }

    private async finishCompletion(completion: Completion): Promise<void> {
        const { attempt, abort } = completion;
        const current = (): boolean => this.completion === completion && this.player.attempt() === attempt && !abort.signal.aborted && !attempt.signal.aborted && attempt.signal === this.session.authoritySignal;
        const read: Read = spec => {
            if (!current()) throw abortedError();
            return this.session.call({ ...spec, profileScoped: true, signal: abort.signal });
        };
        const shuffleId = attempt.request.shuffleId;
        // PlayerView.statusLabel: while the next item is worked out, an ended video reads Playing Next (Up Next at Random in a Shuffle);
        // with nothing to follow it reads Finished. Apple has no separate stage for ending the session.
        const working: MessageKey = shuffleId !== undefined ? "upNext.headingShuffle" : "upNext.headingEnded";
        // A failure while the session ends (the final progress or STOP) is not a failed lookup: nothing was looked up yet.
        let stage: "session" | "lookup" = "session";
        // Up Next is one page: what the prompt showed stays up while the ended video's successor is looked up again.
        const prompt = attempt.prompt;
        const held: { readonly next?: PlayRequest | undefined; readonly status?: MessageKey; readonly deck?: readonly PlayRequest[] } = shuffleId !== undefined || prompt === undefined || prompt.loading === true || prompt.failed === true ? {}
            : { next: prompt.next, deck: prompt.deck, status: prompt.next === undefined ? "upNext.headingFinished" : working };
        const show = (state: FinishedCard["state"], card: { readonly next?: PlayRequest | undefined; readonly status?: MessageKey; readonly deck?: readonly PlayRequest[]; readonly retryable?: boolean } = state === "finalizing" || state === "resolving" ? held : {}): void => {
            if (!current()) return;
            if (attempt.stoppedEarlyAt !== undefined && !attempt.request.watchParty && completion.cancelNotice === undefined) {
                completion.cancelNotice = this.clock.schedule(() => {
                    completion.cancelNotice = null;
                    const view = this.player.view();
                    if (this.completion === completion && view.phase === "completion") this.player.show({ ...view, showConnectionLost: false });
                }, 6000);
            }
            this.player.show(this.finishedCard(completion, state, card.next, card.status ?? (state === "finalizing" || state === "resolving" ? working : "upNext.headingFinished"), card.deck, card.retryable === true, state === "failed" && stage === "session"));
        };
        // Apple's playShufflePart loads the next part with a plain loading state, not the end screen.
        if (this.nextStart && current()) this.player.show({ phase: "loading", title: this.nextStart.title });
        else if (shuffleId === undefined || completion.shuffleAdvance !== undefined) show("finalizing");
        else if (current()) this.player.show({ phase: "loading", title: attempt.request.title, nextPart: true });
        try {
            // A Retry after a failed lookup finds the session ended already, and sends no STOP of its own.
            const session = attempt.session;
            if (session !== undefined && !session.canAdvance) await this.player.endSession(attempt, () => {
                // A resend refused like a first send ends the advance while it is still on screen. A 404 after a failure that may
                // clear most likely means the first STOP landed, so it is only logged, as Apple logs a failed stop and goes on.
                if (!current()) return false;
                // As after a refused first send, the session never ended: Keep Watching and Back leave instead of replaying.
                session.canAdvance = false;
                this.cancelAutoplay();
                stage = "session";
                show("failed");
                abort.abort();
                return true;
            });
            if (!current()) return;
            stage = "lookup";
            if (this.nextStart !== undefined) {
                const unattended = this.nextStartUnattended;
                this.nextStartUnattended = false;
                this.startNext(this.nextStart, unattended);
                return;
            }
            const shuffleAdvance = completion.shuffleAdvance;
            if (shuffleAdvance !== undefined) {
                // Once: a Retry after a failed lookup takes the finished card's path, which reuses the advanced Shuffle.
                completion.shuffleAdvance = undefined;
                show("ready", { next: attempt.prompt?.next ?? attempt.offer.episode, status: "upNext.headingShuffle" });
                this.advanceNext(undefined, shuffleAdvance.unattended);
                return;
            }
            if (shuffleId !== undefined) {
                // Apple plays every part of a pick before the shuffle moves on, with no countdown.
                const part = await nextShufflePart(read, attempt.request, attempt.plan?.effectiveMediaFileId ?? attempt.request.fileId).catch((error: unknown) => {
                    // A next part that no longer exists cannot be retried: the Shuffle moves on.
                    if (error instanceof ApiError && error.status === 404) return undefined;
                    throw error;
                });
                if (!current()) return;
                if (part !== undefined) {
                    if (attempt.offer.sleepHeld) this.player.holdNext();
                    this.startNext(part, true);
                    return;
                }
            }
            const capRead = this.pickQuality(abort.signal);
            if (attempt.autoNextSupported) {
                await this.readAutoNext(attempt, read, current);
                if (!current()) return;
            }
            show("resolving");
            const quality = await capRead;
            if (!current()) return;
            if (shuffleId !== undefined) await this.offerShufflePick(completion, shuffleId, quality, read, current, show);
            else await this.offerFollowing(completion, quality, read, current, show);
        } catch (error) {
            // Only the session's own end can find the session missing; a 404 after that is a lookup that Retry may yet answer.
            const missingSession = error instanceof ApiError && error.status === 404 && stage === "session";
            show("failed", { retryable: !missingSession && !refused(error) });
        } finally {
            completion.pending = false;
        }
    }

    private finishedCard(completion: Completion, state: FinishedCard["state"], next: PlayRequest | undefined, status: MessageKey, deck: readonly PlayRequest[] | undefined, retryable: boolean, sessionFailed: boolean): FinishedCard {
        const attempt = completion.attempt;
        const shuffle = attempt.request.shuffleId !== undefined;
        const scope = completion.shuffleScopeLabel ?? attempt.request.shuffleScopeLabel;
        // PlayerViewModel.nextUpFinishedTitle: an item that ran to its end, with nothing after it, names what the viewer finished.
        const finished = (state === "ready" || (state !== "failed" && deck !== undefined)) && next === undefined && !shuffle && attempt.stoppedEarlyAt === undefined ? finishedTitle(attempt.request) : undefined;
        return {
            phase: "completion", status, state, next: this.shownNext(next), retryable,
            ...(deck === undefined ? {} : { deck: deck.map(item => this.shownNext(item) ?? item) }),
            ...(shuffle ? { shuffle: true } : {}),
            ...(finished === undefined ? {} : { finishedTitle: finished }),
            finishedBackdropUrl: finishedBackdrop(attempt, next),
            ...(attempt.request.episode === true ? { episode: true as const } : {}),
            ...(scope === undefined ? {} : { shuffleScopeLabel: scope }),
            ...(sessionFailed ? { failure: "session" } : {}),
            ...(attempt.autoNextSupported ? { autoNext: attempt.autoNext } : {}),
            ...(completion.cancelNotice ? { showConnectionLost: true } : {}),
            // PlayerViewModel.nextUpOffersKeepWatching (silo-apple fc86b201)
            ...(attempt.session?.canAdvance && attempt.stoppedEarlyAt !== undefined ? { offersKeepWatching: true } : {}),
        };
    }

    /** A Shuffle's finished card: its pick, or the end of the Shuffle. */
    private async offerShufflePick(completion: Completion, shuffleId: string, quality: string | undefined, read: Read, current: () => boolean, show: (state: "ready", card: { readonly next: PlayRequest | undefined; readonly status: MessageKey }) => void): Promise<void> {
        const attempt = completion.attempt;
        const advanced = completion.advancedShuffle;
        if (advanced !== undefined) {
            const picked = await shufflePick(read, advanced.shuffle, quality);
            if (!current()) return;
            if (picked !== undefined) {
                this.startNext(picked, advanced.unattended);
                return;
            }
            completion.autoplays = false;
            show("ready", { next: undefined, status: "upNext.headingFinished" });
            return;
        }
        // PlayerViewModel.startNextUpCountdownIfNeeded: a pick replaced before the end counts down once its answer is in.
        const pickedAnother = attempt.offer.pickingAnother;
        if (pickedAnother !== undefined) {
            await pickedAnother.settled;
            if (!current()) return;
        }
        const refreshed = await refreshShuffle(read, shuffleId, quality).catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 409) return { next: undefined, scopeLabel: attempt.request.shuffleScopeLabel };
            throw error;
        });
        if (!current()) return;
        if (refreshed.scopeLabel !== undefined) completion.shuffleScopeLabel = refreshed.scopeLabel;
        const prompted = attempt.prompt?.next;
        const next = refreshed.next !== undefined && prompted?.contentId === refreshed.next.contentId && prompted.fileId === refreshed.next.fileId ? { ...prompted, ...refreshed.next } : refreshed.next;
        completion.autoplays = next !== undefined;
        show("ready", { next, status: next === undefined ? "upNext.headingFinished" : "upNext.headingShuffle" });
        if (next !== undefined) this.enrichCard(completion, next);
        // PlayerViewModel.beginNextUpPostroll: a pick whose card was up before the end advances at once; Keep Watching there holds it.
        if (current() && next !== undefined && this.mayAutoplay(attempt)) {
            if (attempt.prompt !== undefined && pickedAnother === undefined) this.advanceNext(undefined, true);
            else this.startAutoplay(completion);
        }
    }

    /** The finished card of anything else: the next episode, or On Deck when nothing follows. */
    private async offerFollowing(completion: Completion, quality: string | undefined, read: Read, current: () => boolean, show: (state: "ready", card: { readonly next?: PlayRequest; readonly status: MessageKey; readonly deck?: readonly PlayRequest[] }) => void): Promise<void> {
        const attempt = completion.attempt;
        // Only an extra that stopped early gets here: it offers Keep Watching alone (silo-apple ef63b056).
        if (attempt.request.extra === true) {
            show("ready", { status: "upNext.headingFinished" });
            return;
        }
        const fileId = attempt.plan?.effectiveMediaFileId;
        if (fileId === undefined) throw new ApiError({ kind: "invalid_response", path: "playback_plan.effective_media_file_id" });
        const found = attempt.request.episode === true ? await nextEpisode(read, attempt.request.contentId, fileId, attempt.request.seriesTitle, quality) : undefined;
        // The prompt's copy already carries the overview and date that loadPresentation reads below.
        const prompted = attempt.prompt?.next;
        const next = found !== undefined && prompted?.contentId === found.contentId && prompted.fileId === found.fileId ? { ...prompted, ...found } : found;
        if (next === undefined) {
            const deck = await onDeckPlays(read, attempt.request.contentId, attempt.prompt?.deck.length ? undefined : items => show("ready", { status: "upNext.headingFinished", deck: items }), quality);
            if (current()) show("ready", { status: "upNext.headingFinished", deck });
            return;
        }
        completion.autoplays = true;
        show("ready", { next, status: "upNext.headingEnded", ...(attempt.prompt === undefined ? {} : { deck: attempt.prompt.deck }) });
        this.enrichCard(completion, next);
        void onDeckPlays(read, attempt.request.contentId, undefined, quality).then(deck => {
            const card = this.player.view();
            if (current() && card.phase === "completion" && card.state === "ready") this.player.show({ ...card, deck: deck.map(item => this.shownNext(item) ?? item) });
        }, () => undefined);
        if (!current() || !this.mayAutoplay(attempt)) return;
        if (attempt.offer.credits && attempt.offer.creditsDeadline !== undefined) {
            const remaining = Math.max(0, Math.ceil((attempt.offer.creditsDeadline - this.clock.now()) / 1000));
            if (remaining > 0) this.startAutoplay(completion, remaining);
            else this.advanceNext(undefined, true);
        } else if (attempt.prompt !== undefined) this.advanceNext(undefined, true);
        else this.startAutoplay(completion);
    }

    private enrichCard(completion: Completion, next: PlayRequest): void {
        loadPresentation(this.session, next, completion.abort.signal, enriched => {
            const card = this.player.view();
            if (this.completion === completion && card.phase === "completion" && card.next?.contentId === next.contentId && card.next.fileId === next.fileId) this.player.show({ ...card, next: this.shownNext(enriched) });
        });
    }

    private mayAutoplay(attempt: Attempt): boolean {
        return attempt.autoNext && !attempt.promptDismissed && !this.player.gated();
    }

    private async readAutoNext(attempt: Attempt, read: Read, current: () => boolean): Promise<void> {
        const epoch = attempt.settingsEpoch;
        let value = false;
        try {
            value = (await read(operations.effectiveSettings([AUTO_NEXT_KEY]))).get(AUTO_NEXT_KEY)?.value === true;
        } catch { /* An unreadable setting counts as off, unless an unsettled local choice stands. */ }
        if (current()) this.player.applyAutoNextRead(attempt, epoch, value);
    }

    /** The viewer chose what plays next, or pressed Play Now. */
    playNext(selected?: PlayRequest): void {
        this.advanceNext(selected, false);
    }

    private advanceNext(selected: PlayRequest | undefined, unattended: boolean): void {
        if (unattended && (this.liveAttempt() ?? this.completion?.attempt)?.offer.sleepHeld === true) return;
        if (!unattended) this.stillWatching.recordViewerAction();
        const view = this.player.view();
        const attempt = this.liveAttempt();
        if ((view.phase === "playing" || view.phase === "paused") && attempt && !attempt.prompt && selected) {
            if (!this.player.canPaint(attempt) || attempt.signal.aborted || attempt.request.watchParty || attempt.request.tvReceivedAt !== undefined) return;
            if (selected === attempt.offer.returnTitle) {
                this.beginCompletion(attempt, undefined, { next: selected });
                return;
            }
            // Only a current row item can replace playback. Never trust a caller's file or resume point.
            const next = view.shelf?.items.find(item => item.contentId === selected.contentId && item.fileId === selected.fileId);
            if (!next) return;
            const back = attempt.offer.returnTitle ?? this.previousTitle(attempt, view);
            if (attempt.request.shuffleId !== undefined) this.beginCompletion(attempt, { unattended: false }, { back });
            else this.beginCompletion(attempt, undefined, { next, back });
            return;
        }
        if ((view.phase === "playing" || view.phase === "paused") && attempt?.prompt !== undefined) {
            const request = this.liveNext(attempt, selected);
            if (request === undefined) return;
            // PlayerViewModel.playNextShufflePick: the pick ends, then the Shuffle advances as from the finished card.
            if (attempt.request.shuffleId !== undefined) {
                // PlayerViewModel.playNextShufflePick: cancelShuffleOperations drops a pending Pick Another.
                attempt.offer.pickingAnother?.abort.abort();
                attempt.offer.pickingAnother = undefined;
                this.beginCompletion(attempt, { unattended });
                return;
            }
            if (unattended) this.stillWatching.recordAutoAdvance();
            this.beginCompletion(attempt);
            this.nextStart = request;
            this.nextStartUnattended = unattended;
            return;
        }
        // An On Deck card plays without an Up Next pick: after a finale or a movie there is none (silo-apple 199deab1).
        const completion = this.completion;
        if (view.phase !== "completion" || view.state === "failed" || completion === undefined) return;
        const request = selected ?? view.next;
        if (request === undefined || (request !== view.next && !view.deck?.includes(request))) return;
        if (completion.attempt.session?.canAdvance !== true) {
            // Pressed while the ended session closes: finishCompletion starts it once that lands.
            if (view.state === "finalizing" && completion.attempt.request.shuffleId === undefined) {
                this.nextStart = request;
                this.nextStartUnattended = unattended;
            }
            return;
        }
        const shuffleId = completion.attempt.request.shuffleId;
        if (shuffleId === undefined || request !== view.next) {
            if (unattended) this.stillWatching.recordAutoAdvance();
            this.startNext(request, unattended);
            return;
        }
        if (completion.advancingShuffle) return;
        if (unattended) this.stillWatching.recordAutoAdvance();
        completion.pickingAnother?.abort();
        completion.pickingAnother = undefined;
        completion.advancingShuffle = true;
        // PlayerViewModel.sleepTimerDidExpire cancels an advance in flight (silo-apple 8b41df2e), so it has its own abort.
        const finishedContentId = completion.attempt.request.contentId;
        completion.advanceAbort = this.askShuffle(completion, view, (read, quality) => advanceShufflePick(read, shuffleId, finishedContentId, quality), result => {
            completion.advancingShuffle = false;
            if (result.kind === "lookup_failed") {
                completion.advancedShuffle = { shuffle: result.shuffle, unattended };
                this.pickLookupFailed(completion, result.cause);
            } else if (result.next === undefined) this.shuffleIsOver(completion);
            else this.startNext(result.next, unattended);
        }, () => {
            completion.advancingShuffle = false;
            completion.attempt.promptDismissed = true;
        }, "upNext.shuffleContinueFailed");
    }

    /** PlayerViewModel.pickAnotherShufflePick: the server replaces the announced pick. */
    pickAnother(): void {
        const attempt = this.liveAttempt();
        const playingShuffle = attempt?.request.shuffleId;
        const pick = attempt?.prompt?.next;
        if (attempt !== undefined && playingShuffle !== undefined && pick !== undefined) {
            this.pickAnotherBeforeEnd(attempt, playingShuffle, pick.contentId);
            return;
        }
        const completion = this.completion;
        const view = this.player.view();
        if (completion === undefined || view.phase !== "completion" || view.state !== "ready" || view.shuffle !== true || view.next === undefined || completion.pickingAnother !== undefined || completion.advancingShuffle || completion.advancedShuffle !== undefined) return;
        const shuffleId = completion.attempt.request.shuffleId;
        if (shuffleId === undefined) return;
        this.stillWatching.recordViewerAction();
        const skippedContentId = view.next.contentId;
        const countAgain = (): void => {
            if (completion.attempt.autoNext && !this.player.gated()) this.startAutoplay(completion);
        };
        completion.pickingAnother = this.askShuffle(completion, view, (read, quality) => skipShuffle(read, shuffleId, skippedContentId, quality), result => {
            completion.pickingAnother = undefined;
            if (result.scopeLabel !== undefined) completion.shuffleScopeLabel = result.scopeLabel;
            if (result.kind === "lookup_failed") this.pickLookupFailed(completion, result.cause);
            else if (result.next === undefined) this.shuffleIsOver(completion);
            else {
                this.redrawCard(completion, { status: "upNext.headingShuffle", next: this.shownNext(result.next) });
                this.enrichCard(completion, result.next);
                countAgain();
            }
        }, () => { completion.pickingAnother = undefined; }, "upNext.pickAnotherFailed", countAgain);
    }

    /** One Shuffle request from the finished card, whose countdown stops for it. An answer that comes after the card moved on is dropped. */
    private askShuffle<T>(
        completion: Completion,
        card: FinishedCard,
        ask: (read: Read, quality: string | undefined) => Promise<T>,
        answered: (result: T) => void,
        failed: () => void,
        failure: MessageKey,
        afterFailure?: () => void,
    ): AbortController {
        this.stopCountdown();
        const abort = new AbortController();
        completion.abort.signal.addEventListener("abort", () => abort.abort(), { once: true });
        this.player.show({ ...card, countdown: undefined, shuffleActionError: undefined });
        const current = (): boolean => this.completion === completion && !abort.signal.aborted && !completion.attempt.signal.aborted;
        void this.pickQuality(abort.signal).then(quality => ask(spec => {
            if (!current()) throw abortedError();
            return this.session.call({ ...spec, profileScoped: true, signal: abort.signal });
        }, quality)).then(result => { if (current()) answered(result); }, (error: unknown) => {
            if (!current()) return;
            failed();
            // A 409 leaves nothing to play (ShuffleError.nothingToPlay), which is no failure to report.
            if (error instanceof ApiError && error.status === 409) {
                this.shuffleIsOver(completion);
                return;
            }
            if (this.redrawCard(completion, { shuffleActionError: failure })) afterFailure?.();
        });
        return abort;
    }

    private shuffleIsOver(completion: Completion): void {
        completion.autoplays = false;
        this.redrawCard(completion, { status: "upNext.headingFinished", next: undefined });
    }

    private pickLookupFailed(completion: Completion, cause: unknown): void {
        completion.autoplays = false;
        this.redrawCard(completion, { state: "failed", status: "upNext.headingFinished", next: undefined, retryable: !refused(cause) });
    }

    /** False when the finished card is not on screen. */
    private redrawCard(completion: Completion, change: Partial<FinishedCard>): boolean {
        const card = this.player.view();
        if (card.phase !== "completion") return false;
        const scope = completion.shuffleScopeLabel;
        this.player.show({ ...card, countdown: undefined, shuffleActionError: undefined, ...(scope === undefined ? {} : { shuffleScopeLabel: scope }), ...change });
        return true;
    }

    private startAutoplay(completion: Completion, seconds = AUTOPLAY_COUNTDOWN_SECONDS): void {
        if (this.player.gated() || completion.attempt.offer.sleepHeld === true) return;
        const deadline = this.clock.now() + seconds * 1000;
        const tick = (): void => {
            const view = this.player.view();
            if (this.completion !== completion || completion.abort.signal.aborted || completion.attempt.signal.aborted || completion.attempt.signal !== this.session.authoritySignal || !completion.attempt.session?.canAdvance || view.phase !== "completion" || view.state !== "ready" || view.next === undefined || completion.pickingAnother !== undefined || completion.advancingShuffle || this.player.gated()) return;
            const remaining = Math.max(0, Math.ceil((deadline - this.clock.now()) / 1000));
            if (remaining === 0) { this.advanceNext(undefined, true); return; }
            this.player.show({ ...view, countdown: remaining });
            this.cancelCountdown = this.clock.schedule(tick, 1000);
        };
        tick();
    }

    cancelAutoplay(): void {
        const attempt = this.liveAttempt();
        if (attempt !== undefined) {
            this.cancelCreditsCountdown(attempt);
            attempt.promptDismissed = true;
            attempt.offer.manual = false;
            attempt.offer.credits = false;
            attempt.prompt = undefined;
            this.player.paintRect(attempt);
            this.player.draw(attempt);
        }
        this.stopCountdown();
        const view = this.player.view();
        if (view.phase === "completion" && view.countdown !== undefined) this.player.show({ ...view, countdown: undefined });
    }

    stopShuffling(): void {
        const attempt = this.completion?.attempt ?? this.player.attempt();
        const shuffleId = attempt?.request.shuffleId;
        if (shuffleId === undefined) return;
        this.cancelAutoplay();
        const signal = this.session.authoritySignal;
        // PlayerViewModel.stopShuffling: do not await delete; a failed delete leaves a shuffle the server cleans up.
        void this.session.call({ ...operations.deleteShuffle(shuffleId), profileScoped: true, signal }).catch(() => undefined);
        this.player.close("back");
    }

    keepWatching(): void {
        this.stillWatching.recordViewerAction();
        const attempt = this.player.attempt();
        if (attempt?.live === true) {
            this.cancelAutoplay();
            this.player.resume();
        } else if (attempt?.session?.canAdvance === true && this.completion !== undefined) {
            const end = attempt.plan?.durationSeconds ?? attempt.sourceSeconds;
            // PlayerViewModel.keepWatchingCurrentEpisode (silo-apple fc86b201)
            const request = { ...attempt.request, startSeconds: Math.max(0, Math.min(attempt.stoppedEarlyAt ?? end, end - 10)) };
            this.cancel();
            this.player.play(request);
            const replay = this.player.attempt();
            if (replay !== undefined) replay.promptDismissed = true;
        } else this.player.close("back");
    }

    /** PlayerViewModel.setNextUpAutoPlayEnabled: Off cancels the finished card's countdown, On starts it again for a pick that counts down. */
    autoNextChanged(attempt: Attempt): void {
        if (attempt.live) {
            if (attempt.offer.credits) this.startCreditsCountdownIfNeeded(attempt);
            return;
        }
        const completion = this.completion;
        const view = this.player.view();
        if (completion?.attempt !== attempt || view.phase !== "completion") return;
        if (!attempt.autoNext) {
            this.stopCountdown();
            this.player.show({ ...view, autoNext: false, countdown: undefined });
            return;
        }
        this.player.show({ ...view, autoNext: true });
        if (completion.autoplays && view.state === "ready" && view.next !== undefined && completion.pickingAnother === undefined && !completion.advancingShuffle && this.cancelCountdown === undefined) {
            attempt.promptDismissed = false;
            this.startAutoplay(completion);
        }
    }

    // --- the panel while the video plays ---

    // PlayerViewModel.swift:5628-5678. Returning leaves a Shuffle and never replays a remote start command.
    private previousTitle(attempt: Attempt, view: PlayingView): PlayRequest {
        const { contentId, fileId, episode, episodeNumberEnd } = attempt.request;
        const { title, seriesTitle, seriesId, seasonNumber, episodeNumber, episodeLabels, airDate } = view;
        return {
            contentId, fileId: attempt.plan?.effectiveMediaFileId ?? fileId, startSeconds: attempt.sourceSeconds, title,
            ...(episode && { episode }), ...(seriesId && { seriesId }), seriesTitle, seasonNumber, episodeNumber,
            episodeNumberEnd, episodeLabels, airDate,
        };
    }

    /** PlayerViewModel.swift:5642-5652: Return to <title> stays alive while controls are open and clears once they hide after 30 s. */
    setControlsVisible(visible: boolean): void {
        if (this.controlsVisible === visible) return;
        this.controlsVisible = visible;
        if (visible) return;
        const attempt = this.liveAttempt();
        if (attempt?.offer.returnExpired && attempt.offer.returnTitle !== undefined) {
            delete attempt.offer.returnTitle;
            delete attempt.offer.returnExpired;
            if (!attempt.signal.aborted) this.player.draw(attempt);
        }
    }

    startReturnTimer(attempt: Attempt): void {
        const offer = attempt.offer;
        if (!offer.returnTitle || offer.cancelReturn) return;
        offer.cancelReturn = this.clock.schedule(() => {
            delete offer.cancelReturn;
            if (this.controlsVisible) {
                offer.returnExpired = true;
                return;
            }
            delete offer.returnTitle;
            if (this.liveAttempt() === attempt && !attempt.signal.aborted) this.player.draw(attempt);
        }, 30000);
    }

    // TVPlayerControls.swift:583-597,642-646. The full-page prompt still has one successor.
    private shelf(attempt: Attempt): PlayingView["shelf"] {
        const { offer, request } = attempt;
        if (request.watchParty || request.tvReceivedAt !== undefined || request.extra || offer.episodeLoading) return;
        const first = offer.episode;
        const items = first ? [first, ...(offer.following ?? [])] : offer.deckFailed ? [] : offer.deck;
        if (!items.length) return;
        const kind = !first ? "deck" : first.episode ? "episodes" : "upNext";
        return { kind, items: items.map(item => this.shownNext(item) ?? item) };
    }

    loadEpisodeRow(): void {
        const attempt = this.liveAttempt();
        if (!attempt?.started || attempt.prompt || attempt.signal.aborted || attempt.request.watchParty || attempt.request.tvReceivedAt !== undefined) return;
        attempt.offer.rowRequested = true;
        this.beginDiscovery(attempt);
        void this.expandRow(attempt);
    }

    private async expandRow(attempt: Attempt): Promise<void> {
        const { offer } = attempt;
        if (!offer.rowRequested || !offer.later) return;
        const rest = offer.later;
        delete offer.later;
        try {
            for await (const item of rest) {
                if (this.liveAttempt() !== attempt || attempt.signal.aborted) return;
                (offer.following ??= []).push(item);
                this.player.draw(attempt);
            }
        } catch {
            // Keep already resolved playable files. A failed later season does not invalidate Up Next.
        }
    }

    /** The panel and the button that opens it, as the player's view carries them. */
    view(attempt: Attempt, plan: PlaybackPlan): Pick<PlayingView, "episodes" | "nextButton" | "upNext" | "shelf" | "returnTitle"> {
        // TVPlayerTransportCluster.swift:96-103. On Deck never supplies a next episode.
        const next = attempt.request.watchParty ? undefined : attempt.offer.episode;
        const episodes = {
            ...(this.episodesVisible(attempt) ? { episodes: true as const } : {}),
            ...(next?.episode ? { nextButton: "episode" as const } :
                next && attempt.request.shuffleId ? { nextButton: "shuffle" as const } : {}),
        };
        const prompt = attempt.prompt;
        if (prompt === undefined) {
            const shelf = this.shelf(attempt);
            const { returnTitle } = attempt.offer;
            return { ...episodes, ...(shelf && { shelf }), ...(returnTitle && { returnTitle }) };
        }
        const shuffle = attempt.request.shuffleId !== undefined;
        const scope = shuffle ? prompt.next?.shuffleScopeLabel ?? attempt.request.shuffleScopeLabel : undefined;
        const nothingNext = prompt.next === undefined && prompt.loading !== true;
        const finished = !nothingNext || prompt.failed === true || shuffle || !this.reachedEndCredits(attempt, plan.durationSeconds) ? undefined : finishedTitle(attempt.request);
        return {
            ...episodes,
            upNext: {
                next: this.shownNext(prompt.next), deck: prompt.deck.map(item => this.shownNext(item) ?? item),
                countdown: this.promptCountdown(attempt, plan),
                // Apple's nextUpCountdownTotalSeconds: fixed 10 s over credits, HUD threshold when opened by hand, else the prompt's length.
                countdownTotal: attempt.offer.credits ? AUTOPLAY_COUNTDOWN_SECONDS : attempt.offer.manual ? MANUAL_COUNTDOWN_THRESHOLD_SECONDS : Math.max(1, attempt.promptSeconds ?? 0),
                status: translate(!nothingNext ? (shuffle ? "upNext.headingShuffle" : "upNext.heading") : finished === undefined ? "upNext.headingNothing" : "upNext.headingFinished"),
                ...(finished === undefined ? {} : { finishedTitle: finished }),
                finishedBackdropUrl: finishedBackdrop(attempt, prompt.next),
                ...(attempt.request.episode === true ? { episode: true as const } : {}),
                ...(prompt.loading === true ? { loading: true as const } : {}),
                ...(prompt.failed === true ? { failed: true as const } : {}),
                ...(shuffle ? { shuffle: true as const } : {}),
                ...(scope === undefined ? {} : { shuffleScopeLabel: scope }),
                ...(attempt.offer.pickAnotherError === undefined ? {} : { shuffleActionError: attempt.offer.pickAnotherError }),
            },
        };
    }

    /** A credits countdown whose deadline passed while nothing was drawn fires with the next draw. */
    drawn(attempt: Attempt): void {
        const { credits, creditsDeadline, cancelCreditsTimer } = attempt.offer;
        if (credits && creditsDeadline !== undefined && cancelCreditsTimer === undefined && creditsDeadline <= this.clock.now()) this.startCreditsCountdownIfNeeded(attempt);
    }

    /** A seek landed: one out of the credits closes the panel they opened. */
    moved(attempt: Attempt): void {
        if (attempt.offer.credits && markerAt((attempt.markers?.segments ?? []).filter(segment => segment.kind === "credits"), attempt.sourceSeconds) === undefined) {
            attempt.offer.credits = false;
            this.cancelCreditsCountdown(attempt);
        }
        this.updatePrompt(attempt);
    }

    /** With the panel up near the end, the viewer has finished the video as far as the server is told. */
    finishes(attempt: Attempt): boolean {
        return attempt.prompt !== undefined && (attempt.offer.credits || this.inPromptWindow(attempt));
    }

    /** Reads again, once each, what failed when the viewer opens the panel or skips to the end. */
    private retryFailed(attempt: Attempt): void {
        const offer = attempt.offer;
        if (offer.episodeFailed && !offer.episodeLoading && !offer.episodeManualRetried) { offer.episodeManualRetried = true; this.retryEpisode(attempt); }
        if (offer.deckFailed && !offer.deckLoading && !offer.deckManualRetried) { offer.deckManualRetried = true; this.retryDeck(attempt); }
    }

    /** PlayerViewModel.performCreditsSkip (silo-apple d315ef9c): credits running to EOF open Up Next over playing credits. */
    performCreditsSkip(attempt: Attempt, targetSeconds: number): void {
        const duration = attempt.plan?.durationSeconds;
        if (duration !== undefined && Number.isFinite(duration) && duration > 0 && targetSeconds >= duration - 0.5) {
            if (this.presentNextUpOverCredits(attempt)) return;
        }
        this.player.seek(targetSeconds);
        this.player.draw(attempt);
    }

    /** PlayerViewModel.presentNextUpOverCredits: returns true when Up Next takes over instead of seeking to EOF. */
    private presentNextUpOverCredits(attempt: Attempt): boolean {
        if (attempt.promptSeconds === undefined || attempt.request.watchParty === true || attempt.session?.canAdvance || this.completion !== undefined || attempt.hidden || attempt.busy || !attempt.started) return false;
        if (!this.episodesVisible(attempt)) return false;
        attempt.offer.credits = true;
        attempt.promptDismissed = false;
        if (!attempt.offer.started) this.beginDiscovery(attempt);
        else this.retryFailed(attempt);
        this.publishOffer(attempt);
        return true;
    }

    cancelCreditsCountdown(attempt: Attempt, clearDeadline = true): void {
        attempt.offer.cancelCreditsTimer?.();
        attempt.offer.cancelCreditsTimer = undefined;
        attempt.offer.creditsCountdown = undefined;
        if (clearDeadline) attempt.offer.creditsDeadline = undefined;
    }

    /** PlayerViewModel.startNextUpCountdownIfNeeded for `.credits`: fixed 10 s countdown while credits keep playing. */
    private startCreditsCountdownIfNeeded(attempt: Attempt): void {
        const prompt = attempt.prompt;
        const canRun = attempt.offer.credits
            && prompt !== undefined
            && prompt.loading !== true
            && prompt.failed !== true
            && prompt.next !== undefined
            && attempt.autoNext
            && !this.player.gated()
            && !attempt.promptDismissed
            && attempt.offer.sleepHeld !== true
            && this.completion === undefined;
        if (!canRun) {
            this.cancelCreditsCountdown(attempt);
            return;
        }
        if (attempt.offer.cancelCreditsTimer !== undefined) return;
        const deadline = attempt.offer.creditsDeadline ?? (this.clock.now() + AUTOPLAY_COUNTDOWN_SECONDS * 1000);
        attempt.offer.creditsDeadline = deadline;
        const tick = (): void => {
            if (this.liveAttempt() !== attempt || !attempt.offer.credits || attempt.prompt === undefined || attempt.prompt.next === undefined || !attempt.autoNext || this.player.gated() || attempt.promptDismissed || this.completion !== undefined) {
                this.cancelCreditsCountdown(attempt);
                return;
            }
            const remaining = Math.max(0, Math.ceil((deadline - this.clock.now()) / 1000));
            if (remaining === 0) {
                const phase = this.player.view().phase;
                if (phase !== "playing" && phase !== "paused") {
                    this.cancelCreditsCountdown(attempt, false);
                    return;
                }
                this.cancelCreditsCountdown(attempt);
                this.advanceNext(undefined, true);
                return;
            }
            attempt.offer.creditsCountdown = remaining;
            this.player.draw(attempt);
            attempt.offer.cancelCreditsTimer = this.clock.schedule(tick, 1000);
        };
        tick();
    }

    showUpNext(): void {
        const attempt = this.liveAttempt();
        if (attempt?.started !== true || attempt.plan === undefined || !this.player.canPaint(attempt)) return;
        if (attempt.request.shuffleId !== undefined ? !attempt.offer.episode || attempt.request.watchParty : !this.episodesVisible(attempt)) return;
        this.stillWatching.recordViewerAction();
        attempt.offer.manual = true;
        if (!attempt.offer.started) this.beginDiscovery(attempt);
        else this.retryFailed(attempt);
        this.publishOffer(attempt);
    }

    /** The screen may pass a synopsis copy. Play the offer it came from. */
    private liveNext(attempt: Attempt, selected: PlayRequest | undefined): PlayRequest | undefined {
        const prompt = attempt.prompt;
        if (prompt === undefined) return undefined;
        if (selected === undefined) return prompt.next;
        if (selected === prompt.next || prompt.deck.includes(selected)) return selected;
        if (prompt.next !== undefined && prompt.next.contentId === selected.contentId && prompt.next.fileId === selected.fileId) return prompt.next;
        return prompt.deck.find(item => item.contentId === selected.contentId && item.fileId === selected.fileId);
    }

    /** PlayerViewModel.pickAnotherShufflePick before the end: the server replaces the announced pick while the video plays. */
    private pickAnotherBeforeEnd(attempt: Attempt, shuffleId: string, skippedContentId: string): void {
        const offer = attempt.offer;
        if (offer.pickingAnother !== undefined) return;
        this.stillWatching.recordViewerAction();
        offer.pickAnotherError = undefined;
        const abort = new AbortController();
        const follow = (): void => abort.abort();
        attempt.signal.addEventListener("abort", follow, { once: true });
        const live = (): boolean => this.liveAttempt() === attempt && !abort.signal.aborted;
        const settled = this.pickQuality(abort.signal).then(quality => skipShuffle(spec => this.session.call({ ...spec, profileScoped: true, signal: abort.signal }), shuffleId, skippedContentId, quality)).then(result => {
            if (!live()) return;
            offer.pickingAnother = undefined;
            offer.episode = result.kind === "ok" ? result.next : undefined;
            offer.episodeFailed = result.kind === "lookup_failed";
            this.publishOffer(attempt);
        }, (error: unknown) => {
            if (!live()) return;
            offer.pickingAnother = undefined;
            // A 409 leaves nothing to play (ShuffleError.nothingToPlay), which is no failure to report.
            if (error instanceof ApiError && error.status === 409) offer.episode = undefined;
            else offer.pickAnotherError = "upNext.pickAnotherFailed";
            this.publishOffer(attempt);
        }).finally(() => attempt.signal.removeEventListener("abort", follow));
        offer.pickingAnother = { settled, abort };
        this.player.draw(attempt);
    }

    /** The prompt window opens while the item still plays: it is finished only once it reaches its end credits (silo-apple 199deab1). */
    private reachedEndCredits(attempt: Attempt, duration: number | undefined): boolean {
        if (attempt.offer.credits) return true;
        const start = endCreditsStart(attempt.markers?.segments ?? [], duration, attempt.request.episode === true);
        return start !== undefined && attempt.sourceSeconds >= start;
    }

    private inPromptWindow(attempt: Attempt): boolean {
        const duration = attempt.plan?.durationSeconds;
        if (duration === undefined || duration <= 0 || !attempt.promptSeconds) return false;
        // Past the plan's duration is still the end, not before the window: AVPlay can play a little longer than the plan says.
        return duration - attempt.sourceSeconds <= attempt.promptSeconds;
    }

    private episodesVisible(attempt: Attempt): boolean {
        const offer = attempt.offer;
        if (attempt.request.watchParty === true || attempt.request.shuffleId !== undefined) return false;
        // A film offers only On Deck. Apple's canShowNextUpScreen (PlayerViewModel.swift:1598-1603) has no failure term, so once a retry has
        // failed too the button hides; after the first failure it stays, so the window or Up Next can read again.
        const deckRetryable = offer.deckFailed && (attempt.request.episode === true || !offer.deckRetried);
        if (attempt.request.episode !== true && offer.deckFailed && offer.deckRetried && !offer.deckLoading) return false;
        return attempt.request.episode === true || offer.manual || offer.episodeLoading || offer.deckLoading || offer.episode !== undefined || offer.deck.length > 0 || offer.episodeFailed || deckRetryable;
    }

    private promptCountdown(attempt: Attempt, plan: { durationSeconds: number | undefined }): number | undefined {
        const prompt = attempt.prompt;
        if (prompt === undefined || prompt.loading === true || prompt.failed === true || prompt.next === undefined || !attempt.autoNext || attempt.offer.pickingAnother !== undefined || attempt.offer.sleepHeld === true || this.player.gated()) return undefined;
        if (attempt.offer.credits) return attempt.offer.creditsCountdown;
        const remaining = (plan.durationSeconds ?? Infinity) - attempt.sourceSeconds;
        if (attempt.offer.manual && remaining >= MANUAL_COUNTDOWN_THRESHOLD_SECONDS) return undefined;
        return Math.max(0, Math.ceil(remaining));
    }

    updatePrompt(attempt: Attempt): void {
        if (attempt.request.tvReceivedAt !== undefined || attempt.request.watchParty === true) {
            this.player.flushPendingRect(attempt);
            return;
        }
        if (!this.inPromptWindow(attempt)) {
            attempt.promptDismissed = false;
            if (!attempt.offer.manual && !attempt.offer.credits) this.clearPrompt(attempt);
            else if (attempt.prompt === undefined) this.publishOffer(attempt);
            else this.player.paintRect(attempt);
            this.advanceAtPlanEnd(attempt);
            return;
        }
        if (attempt.promptDismissed || attempt.hidden || attempt.busy) {
            this.player.flushPendingRect(attempt);
            return;
        }
        if (!attempt.offer.started) {
            this.player.flushPendingRect(attempt);
            this.beginDiscovery(attempt);
        } else {
            // Discovery starts at the first frame (#698), so a read that failed then is read once more when the window opens.
            // Each read is retried once on its own: one may still be out when the other's retry starts.
            const offer = attempt.offer;
            if (!offer.episodeWindowRetried && offer.episodeFailed && !offer.episodeLoading) {
                offer.episodeWindowRetried = true;
                this.retryEpisode(attempt);
            }
            if (!offer.deckWindowRetried && offer.deckFailed && !offer.deckLoading) {
                offer.deckWindowRetried = true;
                this.retryDeck(attempt);
            }
            this.publishOffer(attempt);
            this.advanceAtPlanEnd(attempt);
        }
    }

    /** A countdown that reaches the plan's end plays the next item without waiting for the stream to complete. */
    private advanceAtPlanEnd(attempt: Attempt): void {
        const duration = attempt.plan?.durationSeconds;
        if (attempt.plan === undefined || duration === undefined || duration <= 0 || attempt.prompt === undefined || attempt.offer.credits || attempt.hidden || attempt.busy || this.promptCountdown(attempt, attempt.plan) === undefined) return;
        if (duration - attempt.sourceSeconds <= NEXT_UP_END_SECONDS) this.advanceNext(undefined, true);
    }

    beginDiscovery(attempt: Attempt): void {
        const shuffle = attempt.request.shuffleId !== undefined;
        // PlayerViewModel.beginNextUpPostroll: a Shuffle reads its announced pick when the card opens.
        if (attempt.offer.started || attempt.request.tvReceivedAt !== undefined || attempt.request.watchParty === true || attempt.request.extra === true || (shuffle && !attempt.offer.rowRequested && !this.inPromptWindow(attempt))) return;
        attempt.offer.started = true;
        attempt.offer.episodeLoading = attempt.request.episode === true || shuffle;
        attempt.offer.deckLoading = !shuffle;
        void this.discover(attempt);
    }

    private retryEpisode(attempt: Attempt): void {
        attempt.offer.episodeLoading = true;
        attempt.offer.episodeFailed = false;
        void this.discover(attempt, "episode");
    }

    private retryDeck(attempt: Attempt): void {
        attempt.offer.deckRetried = true;
        attempt.offer.deckLoading = true;
        attempt.offer.deckFailed = false;
        void this.discover(attempt, "deck");
    }

    /** A seek does not cancel this read. Only a new attempt or an aborted session does. */
    private async discover(attempt: Attempt, part: "all" | "episode" | "deck" = "all"): Promise<void> {
        const live = (): boolean => this.liveAttempt() === attempt && !attempt.signal.aborted && attempt.signal === this.session.authoritySignal;
        const read: Read = spec => {
            if (!live()) throw abortedError();
            return this.session.call({ ...spec, profileScoped: true, signal: attempt.signal });
        };
        const capRead = this.pickQuality(attempt.signal);
        if (part !== "deck") {
            try {
                if (attempt.autoNextSupported) await this.readAutoNext(attempt, read, live);
                const shuffleId = attempt.request.shuffleId;
                if (shuffleId !== undefined) {
                    // PlayerViewModel.shouldShowNextUpBeforeEnd: a pick with a later part plays it before the Shuffle moves on.
                    const later = await nextShufflePart(read, attempt.request, attempt.plan?.effectiveMediaFileId ?? attempt.request.fileId);
                    const next = later === undefined ? (await refreshShuffle(read, shuffleId, await capRead)).next : undefined;
                    if (!live()) return;
                    attempt.offer.episode = next;
                    attempt.offer.episodeSettled = true;
                    attempt.offer.episodeFailed = false;
                } else if (attempt.request.episode === true) {
                    const fileId = attempt.plan?.effectiveMediaFileId;
                    if (fileId === undefined) throw new ApiError({ kind: "invalid_response", path: "playback_plan.effective_media_file_id" });
                    const later = laterEpisodes(read, attempt.request.contentId, fileId, attempt.request.seriesTitle, await capRead);
                    const first = await later.next();
                    if (!live()) return;
                    attempt.offer.episode = first.done ? undefined : first.value;
                    if (!first.done) {
                        attempt.offer.later = later;
                        void this.expandRow(attempt);
                    }
                    attempt.offer.episodeSettled = true;
                    attempt.offer.episodeFailed = false;
                } else if (live()) {
                    attempt.offer.episode = undefined;
                    attempt.offer.episodeSettled = true;
                    attempt.offer.episodeFailed = false;
                }
            } catch (error) {
                if (!live() || (error instanceof ApiError && error.aborted)) return;
                attempt.offer.episode = undefined;
                attempt.offer.episodeSettled = false;
                attempt.offer.episodeFailed = true;
            } finally {
                if (live()) {
                    attempt.offer.episodeLoading = false;
                    this.publishOffer(attempt);
                }
            }
        }
        if (part === "episode" || !live() || attempt.request.shuffleId !== undefined) return;
        try {
            const quality = await capRead;
            const deck = await readOnDeck(read, attempt.request.contentId, items => {
                if (!live()) return;
                attempt.offer.deck = items.slice();
                this.publishOffer(attempt);
            }, quality);
            if (!live()) return;
            attempt.offer.deck = deck.slice();
            attempt.offer.deckSettled = true;
            attempt.offer.deckFailed = false;
        } catch (error) {
            if (!live() || (error instanceof ApiError && error.aborted)) return;
            attempt.offer.deckFailed = true;
            // A film has nothing else to offer: once a retry fails too, its Up Next panel closes with the button (canShowNextUpScreen).
            // The window retry is spent too, so the button cannot come back while a read loads.
            if (attempt.request.episode !== true && attempt.offer.deckRetried) { attempt.offer.manual = false; attempt.offer.deckWindowRetried = true; }
            attempt.offer.deckSettled = false;
        } finally {
            if (live()) {
                attempt.offer.deckLoading = false;
                this.publishOffer(attempt);
            }
        }
    }

    private publishOffer(attempt: Attempt): void {
        if (this.liveAttempt() !== attempt) return;
        const offer = attempt.offer;
        const canShow = this.player.canPaint(attempt);
        const showManual = offer.manual && canShow;
        const showCredits = offer.credits && !attempt.promptDismissed && canShow;
        const showAuto = !offer.manual && !offer.credits && this.inPromptWindow(attempt) && !attempt.promptDismissed && canShow && !attempt.busy;
        if (!showManual && !showCredits && !showAuto) {
            this.clearPrompt(attempt);
            this.player.draw(attempt);
            return;
        }
        const episodeReady = offer.episodeSettled && !offer.episodeFailed;
        // With nothing after this item, On Deck stays in its own row; it is never offered as Up Next (silo-apple 199deab1).
        const displayed = episodeReady ? offer.episode : undefined;
        const loading = displayed === undefined && (offer.episodeLoading || (offer.deckLoading && !offer.episodeFailed));
        // A failed On Deck read is no lookup error (PlayerViewModel.loadNextUpOnDeckItems empties the deck), so Up Next reads
        // upNext.noNext. Only a failed next-episode lookup shows the failure line: the series may still have a next episode.
        const failed = displayed === undefined && !loading && offer.episodeFailed;
        // An automatic prompt waits for a real choice. A loading or empty read must not shrink the video or move the reported position.
        if (!showManual && !showCredits && displayed === undefined && offer.deck.length === 0) {
            this.clearPrompt(attempt);
            this.player.draw(attempt);
            return;
        }
        attempt.prompt = { next: displayed, deck: offer.deckFailed ? [] : offer.deck, ...(loading ? { loading: true } : {}), ...(failed ? { failed: true } : {}) };
        this.player.paintRect(attempt);
        if (offer.credits) this.startCreditsCountdownIfNeeded(attempt);
        this.player.draw(attempt);
        if (displayed !== undefined && attempt.offer.presentationFor !== displayed.contentId) {
            attempt.offer.presentationFor = displayed.contentId;
            loadPresentation(this.session, displayed, attempt.signal, enriched => {
                if (this.liveAttempt() !== attempt || attempt.offer.episode?.contentId !== displayed.contentId || attempt.prompt?.next?.contentId !== displayed.contentId) return;
                attempt.offer.episode = enriched;
                attempt.prompt = { ...attempt.prompt, next: enriched };
                this.player.draw(attempt);
            });
        }
    }

    private clearPrompt(attempt: Attempt): void {
        if (attempt.offer.manual || attempt.offer.credits) return;
        if (attempt.prompt === undefined && !attempt.rectPending) return;
        attempt.prompt = undefined;
        this.player.paintRect(attempt);
    }

    private shownNext(request: PlayRequest | undefined): PlayRequest | undefined {
        return hideSpoilers(request, this.spoilers?.() ?? { hidesImages: false, hidesOverviews: false });
    }

    // --- lookups both use ---

    /** The Resolution cap that ranks the next pick. A cap read still in flight is waited for; a failed one reads as no cap. */
    private async pickQuality(signal: AbortSignal): Promise<string | undefined> {
        const cap = this.resolutionCap;
        if (cap === undefined) return undefined;
        await cap.ready(signal);
        return cap.quality;
    }
}
