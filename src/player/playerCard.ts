// The page over the player: Up Next, both while the video still plays and once it has ended, and the error page. They share one card,
// its buttons and its focus.
import { textIsRightToLeft } from "../i18n/direction.ts";
import { integerText } from "../i18n/numbers.ts";
import { UP_NEXT_SCREEN, upNextPreviewClip, upNextPreviewLeft } from "./upNextPreview.ts";
import { type MessageKey, translate, translateKnown } from "../i18n/translate.ts";
import { blurEpisodeStill } from "../ui/episodeSpoilers.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { artwork, thumbnailProgress } from "../ui/browseViews.ts";
import { artworkSymbol, defaultArtwork } from "../ui/defaultArtwork.ts";
import { decodedLogoTitle } from "../ui/browseDetails.ts";
import { homeCaption } from "../ui/cardPresentation.ts";
import { episodeText } from "../ui/episodeLabel.ts";
import { AUTOPLAY_COUNTDOWN_SECONDS, type PlaybackError, type PlaybackView, type PlayerControls, type PlayRequest } from "./controller.ts";
import { arrowCounterclockwiseIcon, chevronBackwardIcon, closeIcon, rectangleInsetFilledIcon, playIcon, shuffleIcon, spinnerIcon } from "./playerIcons.ts";
import { heading } from "./headings.ts";
import { labelWithSymbol } from "./symbolLabel.ts";

export function errorText(error: PlaybackError, retryable = true): string {
    switch (error.kind) {
        case "settings":
            return "Could not read this profile's seek intervals. Check the connection and retry.";
        case "terminal":
            // The server's sentence for its own refusal (protocol v3 §7.3).
            return error.message;
        case "unavailable":
            return translate("error.capability_unsupported");
        case "playback_failed":
            return translate(retryable ? "player.error.couldNotStartRetry" : "player.error.couldNotStart");
        case "network":
            // Raised where Apple's player gives up reconnecting (PlayerViewModel.giveUpReconnect with connectionLostMessage).
            return error.noResponse === true ? translate("player.error.serverNoResponse") : translate("player.error.connectionLost");
        case "session_expired":
            return translate("error.playback_session_ended");
        case "installation_changed":
            return translate("error.installation_changed");
        case "revoked":
            return translate("error.invalid_token");
        case "backgrounded":
            return "Playback stopped when you left Auger. Go back and select the title to play again.";
        case "server": {
            const reason = error.reason;
            if (reason === undefined) return translate(retryable ? "player.error.couldNotStartRetry" : "player.error.couldNotStart");
            if ("update" in reason) return translate("update.appRequired");
            // problem.localized's catalog lines (the field code's, else the problem type's), else Apple's HTTP status line.
            // Unlike Apple, never the problem's detail or title: server free text can carry private values onto a shared screen.
            return (reason.fieldCode === undefined ? undefined : translateKnown(`error.field.${reason.fieldCode}`))
                ?? (reason.problemId === undefined ? undefined : translateKnown(`error.${reason.problemId}`))
                ?? translate("errors.apple.v2.httpStatus", { status: String(reason.status) });
        }
    }
}

function warningMark(): HTMLElement {
    const mark = el("span", "player-error-mark");
    mark.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 48 48");
    const triangle = document.createElementNS("http://www.w3.org/2000/svg", "path");
    triangle.setAttribute("class", "player-error-triangle");
    triangle.setAttribute("d", "M20 5a4.6 4.6 0 0 1 8 0l19 33a4.6 4.6 0 0 1-4 7H5a4.6 4.6 0 0 1-4-7Z");
    const bang = document.createElementNS("http://www.w3.org/2000/svg", "path");
    bang.setAttribute("class", "player-error-bang");
    bang.setAttribute("d", "M24 16v12m0 7v1");
    svg.append(triangle, bang);
    mark.append(svg);
    return mark;
}

function finishedHeadline(title: string | undefined, otherwise: MessageKey): string {
    return title === undefined ? translate(otherwise) : translate("upNext.finishedTitle", { title });
}

/** PlayerNextUpScreen.episodeFinishedMessage on tvOS (silo-apple 199deab1): after a movie only On Deck is offered, and nothing without it. */
function finishedMessage(episode: boolean, hasDeck: boolean): string {
    if (!episode) return hasDeck ? translate("upNext.pickFromOnDeck") : "";
    return translate(hasDeck ? "upNext.noNextOnDeck" : "upNext.noNext");
}

const RING_RADIUS = 27.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/** CountdownRing (PlayerView.swift:1777): the seconds left in the language's digits inside a ring of what is left of the countdown. */
function countdownRing(): { readonly element: HTMLElement; set(seconds: number | undefined, total: number | undefined): void } {
    const element = el("div", "player-countdown");
    element.setAttribute("role", "img");
    element.innerHTML = `<svg viewBox="0 0 58 58" aria-hidden="true"><circle class="player-countdown-track" cx="29" cy="29" r="${RING_RADIUS}"/><circle class="player-countdown-progress" cx="29" cy="29" r="${RING_RADIUS}" stroke-dasharray="${RING_LENGTH}" transform="rotate(-90 29 29)"/></svg>`;
    const progress = element.querySelector("circle.player-countdown-progress")!;
    const seconds = el("span", "player-countdown-seconds");
    element.append(seconds);
    element.hidden = true;
    return {
        element,
        set(left, total) {
            element.hidden = left === undefined;
            if (left === undefined) return;
            element.setAttribute("aria-label", translate("upNext.playingNextIn", { seconds: left }));
            seconds.textContent = integerText(left);
            const filled = total === undefined || total <= 0 ? 1 : Math.max(0, Math.min(1, left / total));
            progress.setAttribute("stroke-dashoffset", String(RING_LENGTH * (1 - filled)));
        },
    };
}

/** What the Up Next card shows, however its video got there. */
interface UpNextModel {
    /** The video still plays in the corner, so the page leaves it uncovered. */
    readonly overVideo: boolean;
    /** The ended video is closing: the prompt's page holds as it was. */
    readonly settling?: boolean;
    readonly next: PlayRequest | undefined;
    readonly deck: readonly PlayRequest[];
    /** The next item is still being worked out. */
    readonly working: boolean;
    /** Play Now is offered. */
    readonly ready: boolean;
    readonly retryable: boolean;
    readonly keepWatching: boolean;
    readonly shuffle: boolean;
    readonly scopeLabel: string | undefined;
    readonly actionError: MessageKey | undefined;
    readonly autoNext: boolean | undefined;
    /** Heads the card when no item does. */
    readonly headline: string;
    readonly message: string;
    readonly countdown: number | undefined;
    readonly countdownTotal: number | undefined;
}

function upNextModel(view: PlaybackView): UpNextModel | undefined {
    if (view.phase === "completion") {
        const { next, deck = [], shuffle = false, state } = view;
        // A next item the prompt already showed stays up while it is confirmed.
        const working = (state === "finalizing" || state === "resolving") && next === undefined && view.deck === undefined;
        const ready = state !== "failed" && next !== undefined;
        // This card has no On Deck row for a failed lookup, so it takes Apple's lookupFailedAlone; a failure while the session ended
        // says the progress was not recorded (Apple's playback.invalidSample), since nothing was looked up.
        const message = working || ready ? ""
            : state === "failed" ? translate(view.failure === "session" ? "errors.apple.playback.invalidSample" : "upNext.lookupFailedAlone")
                : (shuffle ? translate("upNext.shuffleDone") : finishedMessage(view.episode === true, deck.length > 0));
        return {
            overVideo: false, settling: state === "finalizing" || state === "resolving", next, deck, working, ready, retryable: state === "failed" && view.retryable,
            keepWatching: view.offersKeepWatching === true, shuffle, scopeLabel: view.shuffleScopeLabel ?? next?.shuffleScopeLabel, actionError: view.shuffleActionError,
            autoNext: ready ? view.autoNext : undefined, headline: finishedHeadline(view.finishedTitle, "upNext.endOfPlayback"), message,
            countdown: view.countdown, countdownTotal: AUTOPLAY_COUNTDOWN_SECONDS,
        };
    }
    if ((view.phase !== "playing" && view.phase !== "paused") || view.upNext === undefined) return undefined;
    const { next, deck, loading: working = false, failed = false, shuffle = false } = view.upNext;
    const ready = !working && !failed && next !== undefined;
    const message = working ? "" : failed ? translate("upNext.lookupFailed") : next !== undefined ? "" : shuffle ? translate("upNext.noNext") : finishedMessage(view.upNext.episode === true, deck.length > 0);
    return {
        overVideo: true, next, deck, working, ready, retryable: false, keepWatching: true, shuffle,
        scopeLabel: view.upNext.shuffleScopeLabel, actionError: view.upNext.shuffleActionError, autoNext: ready ? view.hud?.autoNext : undefined,
        headline: finishedHeadline(view.upNext.finishedTitle, "upNext.almostFinished"), message,
        countdown: ready ? view.upNext.countdown : undefined, countdownTotal: view.upNext.countdownTotal,
    };
}

export interface PlayerCardExits {
    /** Up Next's Exit Playback. */
    leave(): void;
    dismissError(): void;
}

export interface PlayerCard {
    readonly element: HTMLElement;
    /** Draws the page the view calls for, if any. `takesFocus` is false while a panel above the player holds it. */
    draw(view: PlaybackView, takesFocus: boolean): "up_next" | "error" | undefined;
    /** Focuses the page's main button. */
    focus(): void;
    /** What Select would play: a pick replaced mid-press must not start. Undefined when Play Now does not hold focus. */
    selectTarget(): string | undefined;
    playsOnSelect(element: Element | null): boolean;
    upNextKey(key: RemoteKey, layout: RemoteKey): void;
    errorKey(key: RemoteKey): void;
    relabel(): void;
}

export function mountPlayerCard(controls: PlayerControls, baseUrl: string, exits: PlayerCardExits, titleArt: () => boolean): PlayerCard {
    let shown: "up_next" | "error" | undefined;
    let shownNext: PlayRequest | undefined;
    let shownDeck: readonly PlayRequest[] = [];
    let overVideo = false;
    /** Retry plays the title again, where a settings error only reads the settings again. */
    let retriesPlayback = false;
    let drawnBackdropStill: string | undefined;
    let drawnBackdropClip: string | undefined;
    let drawnHero: string | undefined;
    const failure = el("div", "player-error");
    failure.setAttribute("role", "alert");
    const shuffleBadge = el("div", "player-shuffle-badge");
    shuffleBadge.hidden = true;
    const nextHeading = el("div", "player-next-heading");
    const nextSpinner = el("span", "player-next-spinner");
    nextSpinner.setAttribute("aria-hidden", "true");
    nextSpinner.innerHTML = spinnerIcon();
    nextSpinner.hidden = true;
    const failureTitle = el("h1", "player-title");
    nextHeading.append(nextSpinner, failureTitle);
    const synopsis = el("p", "player-next-synopsis");
    const nextSeries = el("p", "player-next-series");
    nextSeries.hidden = true;
    // The show's art fills the page.
    const nextBackdrop = el("div", "player-next-backdrop");
    const nextBackdropArt = el("div", "player-next-backdrop-art");
    nextBackdrop.append(nextBackdropArt);
    nextBackdrop.hidden = true;
    const ring = countdownRing();
    /** The page's large title: the logo where the item has one and the profile shows title art, else its name. */
    const drawHero = (holder: HTMLElement, name: string, logoUrl: string | undefined): void => {
        const logo = titleArt() ? artworkUrl(logoUrl, baseUrl) : undefined;
        const hero = JSON.stringify([holder === nextSeries, name, logo]);
        // Every playback tick draws the page, and a logo on screen must not start over.
        if (drawnHero === hero) return;
        drawnHero = hero;
        decodedLogoTitle(holder, logo, name, () => titleArt() && drawnHero === hero, () => { holder.textContent = name; }, "player-next-logo");
    };
    /** An episode heads with its series over a line of its code and title; anything else is its title alone. */
    const nextTitle = (candidate: PlayRequest | undefined, fallback: string): void => {
        const episode = candidate?.episode === true;
        // PlayerNextUpEpisode.episodeLabel: "S1:E2", "S1·E4–E5" for a multi-episode video, or a date-labeled episode's air date.
        const code = episode && candidate.seasonNumber !== undefined && candidate.episodeNumber !== undefined
            ? episodeText(candidate.seasonNumber, candidate.episodeNumber, "colon", { end: candidate.episodeNumberEnd, labels: candidate.episodeLabels, airDate: candidate.airDate })
            : undefined;
        const series = episode ? candidate.seriesTitle ?? "" : "";
        const title = candidate === undefined ? fallback : code === undefined ? candidate.title : translate("detail.episodeCard.title", { code, title: candidate.title });
        nextSeries.hidden = series === "";
        failureTitle.classList.toggle("player-next-episode-title", series !== "");
        if (series === "") drawHero(failureTitle, title, episode ? undefined : candidate?.logoUrl);
        else {
            failureTitle.textContent = title;
            drawHero(nextSeries, series, candidate?.logoUrl);
        }
    };
    const deck = el("section", "player-next-deck browse-section home-section");
    const keep = el("button", "player-button");
    keep.type = "button";
    keep.setAttribute("data-focus", "keep-watching");
    keep.addEventListener("click", () => controls.keepWatching());
    const failureText = el("p", "player-error-text");
    const mark = warningMark();
    mark.hidden = true;
    const actions = el("div", "player-error-actions");
    const back = el("button", "player-button");
    back.type = "button";
    back.setAttribute("data-focus", "back");
    // PlayerNextUpScreen(onClose: dismissPlayer) (silo-apple fc86b201): Up Next's Exit Playback always leaves the player.
    back.addEventListener("click", () => {
        if (shown === "up_next") exits.leave();
        else exits.dismissError();
    });
    const retry = el("button", "player-button");
    retry.type = "button";
    retry.setAttribute("data-focus", "settings-retry");
    retry.addEventListener("click", () => shown === "up_next" || retriesPlayback ? controls.retryCompletion() : controls.retrySettings());
    const next = el("button", "player-button", "Play next");
    next.type = "button";
    next.setAttribute("data-focus", "play-next");
    next.hidden = true;
    next.addEventListener("click", () => controls.playNext());
    const pickAnother = el("button", "player-button");
    pickAnother.type = "button";
    pickAnother.setAttribute("data-focus", "pick-another");
    pickAnother.hidden = true;
    pickAnother.addEventListener("click", () => controls.pickAnother());
    const shuffleError = el("p", "player-shuffle-error");
    shuffleError.hidden = true;
    // PlayerView.autoPlayFooter: the Auto-play toggle, with Stop shuffling beside it during a shuffle (#807).
    const autoPlayFooter = el("div", "player-autoplay-footer");
    autoPlayFooter.hidden = true;
    const autoPlay = el("button", "player-autoplay-toggle");
    autoPlay.type = "button";
    autoPlay.setAttribute("data-focus", "auto-play");
    autoPlay.hidden = true;
    autoPlay.addEventListener("click", () => controls.toggleAutoNext());
    const stopShuffling = el("button", "player-autoplay-toggle");
    stopShuffling.type = "button";
    stopShuffling.setAttribute("data-focus", "stop-shuffling");
    stopShuffling.hidden = true;
    stopShuffling.addEventListener("click", () => controls.stopShuffling());
    autoPlayFooter.append(autoPlay, stopShuffling);
    const showAutoPlay = (autoNext: boolean | undefined, shuffle = false): void => {
        autoPlay.hidden = autoNext === undefined;
        autoPlay.textContent = translate(autoNext === true ? "upNext.autoPlayOn" : "upNext.autoPlayOff");
        stopShuffling.hidden = autoNext === undefined || !shuffle;
        stopShuffling.textContent = translate("upNext.stopShuffling");
        autoPlayFooter.hidden = autoPlay.hidden && stopShuffling.hidden;
    };
    const showPickAnother = (visible: boolean): void => {
        pickAnother.hidden = !visible;
        if (visible) labelWithSymbol(pickAnother, shuffleIcon(), translate("upNext.pickAnother"), { size: 26, gap: 16 });
    };
    actions.append(next, ring.element, retry, pickAnother, keep, back);
    const card = el("div", "player-error-card");
    card.append(mark, nextHeading, failureText, synopsis, actions);
    failure.append(nextBackdrop, shuffleBadge, nextSeries, card, shuffleError, autoPlayFooter, deck);

    const drawShuffle = (scopeLabel: string | undefined, error: MessageKey | undefined): void => {
        // PlayerView.shuffleBadge and shuffleActionErrorText.
        shuffleBadge.hidden = scopeLabel === undefined || scopeLabel === "";
        if (!shuffleBadge.hidden && scopeLabel !== undefined) labelWithSymbol(shuffleBadge, shuffleIcon(), translate("upNext.shuffling", { scope: scopeLabel }), { size: 19, gap: 10 });
        shuffleError.hidden = error === undefined;
        shuffleError.textContent = error === undefined ? "" : translate(error);
    };
    const drawBackdrop = (model: UpNextModel): void => {
        // The show's art, which a spoiler setting never hides, else the item's own. On Deck lends its art only when nothing is next.
        const { next } = model;
        const still = next === undefined ? artworkUrl(model.deck.find(card => card.hideBackdrop !== true)?.backdropUrl, baseUrl)
            : artworkUrl(next.seriesBackdropUrl, baseUrl) ?? (next.hideBackdrop === true ? undefined : artworkUrl(next.backdropUrl, baseUrl));
        nextBackdrop.hidden = still === undefined;
        if (still !== undefined) {
            if (drawnBackdropStill !== still) {
                drawnBackdropStill = still;
                nextBackdropArt.style.backgroundImage = `url("${still}")`;
            }
            // The video plays under the page, so while it does the layer leaves the preview clear (Apple draws it above).
            const left = upNextPreviewLeft(UP_NEXT_SCREEN.width, textIsRightToLeft());
            const clipPath = model.overVideo ? upNextPreviewClip(left) : "none";
            if (drawnBackdropClip !== clipPath) {
                drawnBackdropClip = clipPath;
                nextBackdrop.style.clipPath = clipPath;
            }
        }
    };
    const drawDeck = (model: UpNextModel): void => {
        const deckHeading = translate("upNext.onDeck");
        const identity = `${deckHeading}||${model.deck.map(card => `${card.contentId}:${card.title}:${card.backdropUrl ?? ""}:${card.hideBackdrop === true ? "1" : "0"}:${card.thumbnailPositionSeconds ?? card.watch?.positionSeconds ?? ""}:${card.durationSeconds ?? ""}`).join("|")}`;
        failure.classList.toggle("player-next-no-deck", model.deck.length === 0);
        if (deck.dataset.items !== identity) {
            const focusedCard = deck.contains(document.activeElement) ? document.activeElement?.getAttribute("data-focus") : undefined;
            deck.dataset.items = identity;
            deck.replaceChildren();
            if (model.deck.length > 0) {
                const title = el("h2", "browse-section-title", deckHeading);
                const glyph = el("span", "home-row-glyph");
                glyph.setAttribute("aria-hidden", "true");
                title.prepend(glyph);
                const row = el("div", "browse-row");
                for (const card of model.deck) {
                    const button = el("button", "browse-card skyline-continue player-next-card");
                    button.type = "button";
                    button.setAttribute("data-focus", `deck:${card.contentId}`);
                    const art = artwork("browse-art", card.backdropUrl, baseUrl, defaultArtwork(artworkSymbol(card.episode === true ? "episode" : "movie")));
                    if (card.hideBackdrop === true) blurEpisodeStill(art);
                    const position = card.thumbnailPositionSeconds ?? card.watch?.positionSeconds;
                    const duration = card.durationSeconds;
                    if (position !== undefined && duration !== undefined && position > 0 && duration > 0) {
                        art.appendChild(thumbnailProgress(position / duration));
                    }
                    const caption = homeCaption({ ...card, type: card.episode === true ? "episode" : "movie", year: card.year }, true);
                    button.append(art, el("span", "browse-card-title", caption.title));
                    if (caption.line !== undefined) button.append(el("span", "browse-card-subtitle", caption.line));
                    button.addEventListener("click", () => {
                        const selected = shownDeck.find(candidate => candidate.contentId === card.contentId);
                        if (selected !== undefined) controls.playNext(selected);
                    });
                    row.appendChild(button);
                }
                deck.append(title, row);
            }
            if (focusedCard !== undefined) {
                Array.from(deck.querySelectorAll<HTMLButtonElement>("button")).find(button => button.getAttribute("data-focus") === focusedCard)?.focus();
            }
        }
    };
    const drawUpNext = (model: UpNextModel, takesFocus: boolean): void => {
        shownNext = model.next;
        shownDeck = model.deck;
        overVideo = model.overVideo;
        synopsis.textContent = model.next?.overview ?? "";
        drawBackdrop(model);
        drawDeck(model);
        drawShuffle(model.scopeLabel, model.actionError);
        next.hidden = !model.ready;
        labelWithSymbol(next, playIcon(), translate(model.next?.episode === true && !model.shuffle ? "settings.playback.nextEpisode" : "upNext.playNow"), { size: 32, gap: 18 });
        showPickAnother(model.ready && model.shuffle);
        retry.textContent = translate("common.retry");
        retry.hidden = !model.retryable;
        showAutoPlay(model.autoNext, model.shuffle);
        nextSpinner.hidden = !model.working;
        // PlayerView: loadingContent shows upNextFinding (upNextPicking in a Shuffle) with no message; finishedContent shows a headline over finishedMessage.
        nextTitle(model.working ? undefined : model.next, model.working ? translate(model.shuffle ? "upNext.picking" : "upNext.finding") : model.headline);
        failureTitle.classList.toggle("player-next-working", model.working);
        failureText.textContent = model.message;
        // A ring that was up keeps its place while the video closes, so the buttons after it do not jump.
        failure.classList.toggle("player-next-settling", model.settling === true && (!ring.element.hidden || failure.classList.contains("player-next-settling")));
        ring.set(model.countdown, model.countdownTotal);
        if (takesFocus && (!failure.contains(document.activeElement) || (document.activeElement instanceof HTMLElement && document.activeElement.hidden))) preferred().focus();
    };
    const drawError = (view: Extract<PlaybackView, { readonly phase: "error" }>, appearing: boolean, takesFocus: boolean): void => {
        retriesPlayback = view.retryable === true;
        // PlayerViewModel.retryButtonTitle (silo-apple 3289bedb, PlayerViewModel.swift:518-520): lost connection uses "Try again", other errors use "Retry".
        labelWithSymbol(retry, arrowCounterclockwiseIcon(), translate(view.error.kind === "network" && view.error.noResponse !== true ? "common.tryAgain" : "common.retry"), { size: 25, gap: 16 });
        retry.hidden = view.error.kind !== "settings" && !view.retryable;
        failureTitle.textContent = translate("player.error.cantPlayTitle");
        failureText.textContent = errorText(view.error, view.retryable === true);
        // TVPlayerErrorCard seeds focus each time it appears, and again when the TV wakes with no pill holding it.
        const held = document.activeElement === back || (document.activeElement === retry && !retry.hidden);
        if (takesFocus && (appearing || !held)) preferred().focus();
    };
    const preferred = (): HTMLButtonElement => shown === "up_next" && !next.hidden ? next : !retry.hidden ? retry : shown === "up_next" && overVideo ? keep : back;

    return {
        element: failure,
        draw(view, takesFocus) {
            const model = upNextModel(view);
            const appearing = view.phase === "error" && shown !== "error";
            shown = model !== undefined ? "up_next" : view.phase === "error" ? "error" : undefined;
            failure.style.display = shown === undefined ? "none" : "";
            failure.classList.toggle("player-error-wall", shown === "error");
            failure.classList.toggle("player-next-up", shown === "up_next");
            keep.hidden = model?.keepWatching !== true;
            synopsis.hidden = deck.hidden = shown !== "up_next";
            mark.hidden = shown !== "error";
            if (shown === "error") labelWithSymbol(back, chevronBackwardIcon(), translate("player.goBack"), { size: 25, gap: 16 });
            else labelWithSymbol(back, closeIcon(), translate("upNext.close"), { size: 24, gap: 16 });
            if (model !== undefined) {
                drawUpNext(model, takesFocus);
                return shown;
            }
            // Reset Up Next-only controls and layers only when leaving Up Next; hiding them before re-applying
            // drops Play Now's focus and retriggers its focus-color CSS transition on every playback tick.
            next.hidden = true;
            showAutoPlay(undefined);
            showPickAnother(false);
            nextSpinner.hidden = true;
            drawShuffle(undefined, undefined);
            nextSeries.hidden = nextBackdrop.hidden = true;
            failureTitle.classList.remove("player-next-episode-title", "player-next-working");
            drawnHero = undefined;
            ring.set(undefined, undefined);
            if (view.phase === "error") drawError(view, appearing, takesFocus);
            return shown;
        },
        focus: () => preferred().focus(),
        selectTarget: () => document.activeElement === next ? JSON.stringify([shownNext?.contentId, shownNext?.fileId]) : undefined,
        playsOnSelect: element => element === next,
        upNextKey(key, layout) {
            // The actions, then the Auto-play footer, then On Deck. Left and Right stay in a row (by the layout), Up and Down move to the
            // next row's first button, if there is one.
            const rows = [[next, retry, pickAnother, keep, back], [autoPlay, stopShuffling], Array.from(deck.querySelectorAll<HTMLButtonElement>("button"))]
                .map(row => row.filter(button => !button.hidden)).filter(row => row.length > 0);
            const row = rows.findIndex(candidates => candidates.some(button => button === document.activeElement));
            const current = rows[row];
            const column = current?.findIndex(button => button === document.activeElement) ?? -1;
            if (key === "stop") controls.back();
            else if (key === "back") controls.keepWatching();
            else if (key === "enter") (current?.[column] ?? rows[0]?.[0])?.click();
            else if (current === undefined) rows[0]?.[0]?.focus();
            // PlayerView.autoPlayToggle / stopShufflingButton onMoveCommand: Up returns to the preferred action, not the row above.
            else if (layout === "up" && (document.activeElement === autoPlay || document.activeElement === stopShuffling)) rows[0]?.[0]?.focus();
            else if (layout === "left" || layout === "right") current[Math.max(0, Math.min(current.length - 1, column + (layout === "left" ? -1 : 1)))]?.focus();
            // With no row that way, focus stays where it is; a row change lands on that row's first button.
            else if (layout === "up" || layout === "down") rows[row + (layout === "up" ? -1 : 1)]?.[0]?.focus();
        },
        errorKey(key) {
            if (!retry.hidden && (key === "up" || key === "down" || key === "left" || key === "right")) {
                (document.activeElement === retry ? back : retry).focus();
            } else if (!retry.hidden && key === "enter" && document.activeElement === retry) {
                retry.click();
            } else if (key === "enter" || key === "back") {
                exits.dismissError();
            }
        },
        relabel() {
            labelWithSymbol(keep, rectangleInsetFilledIcon(), translate("upNext.keepWatching"), { size: 25, gap: 16 });
            retry.textContent = translate("common.retry");
            // The deck is cached by what it shows, so its words are drawn afresh.
            delete deck.dataset.items;
        },
    };
}
