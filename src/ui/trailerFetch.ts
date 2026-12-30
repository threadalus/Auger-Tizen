import { sleep, systemClock, type Clock } from "../api/clock.ts";
import { ApiError } from "../api/errors.ts";
import type { ItemDetail } from "../contracts/v2/catalog.ts";
import type { decodeTrailerRefresh } from "../contracts/v2/trailers.ts";
import { translate } from "../i18n/translate.ts";
import { trailerCards } from "./trailerRail.ts";

const POLL_MS = 3000;
const WINDOW_MS = 120000;
const MINIMUM_OBSERVATION_MS = 60000;
const SETTLED_POLLS = 5;
const TERMINAL_MS = 3000;

/** Apple TrailerFetchCoordinator: one request, then baseline-relative observation. */
export class TrailerFetch {
    message: string | undefined;
    fetching = false;
    private controller: AbortController | undefined;
    private baseline: ItemDetail | undefined;
    private interrupted = false;
    private interruptedMode: "cooldown" | "poll" | undefined;
    private activeMode: "cooldown" | "poll" | undefined;
    private dismiss: (() => void) | undefined;
    private readonly request: (signal: AbortSignal) => Promise<ReturnType<typeof decodeTrailerRefresh>>;
    private readonly read: (signal: AbortSignal) => Promise<ItemDetail>;
    private readonly found: (detail: ItemDetail) => void;
    private readonly changed: () => void;
    private readonly clock: Clock;

    constructor(
        request: (signal: AbortSignal) => Promise<ReturnType<typeof decodeTrailerRefresh>>,
        read: (signal: AbortSignal) => Promise<ItemDetail>,
        found: (detail: ItemDetail) => void,
        changed: () => void,
        clock: Clock = systemClock,
    ) { this.request = request; this.read = read; this.found = found; this.changed = changed; this.clock = clock; }

    start(baseline: ItemDetail): void {
        if (this.fetching) return;
        // A remount must not turn an interrupted observation into a second POST.
        if (this.interrupted) {
            this.resume();
            return;
        }
        this.baseline = baseline;
        this.interrupted = false;
        this.interruptedMode = undefined;
        this.launch(true);
    }

    stop(resumable = true): void {
        if (this.fetching) {
            this.interrupted = resumable;
            if (resumable) this.interruptedMode = this.activeMode ?? "poll";
        }
        else if (!resumable) this.interrupted = false;
        this.controller?.abort(); this.controller = undefined;
        this.dismiss?.(); this.dismiss = undefined;
        this.fetching = false; this.message = undefined;
        if (!resumable) this.baseline = undefined;
    }

    resume(): void {
        if (!this.interrupted || this.fetching) return;
        this.interrupted = false;
        const mode = this.interruptedMode ?? "poll";
        this.interruptedMode = undefined;
        this.launch(false, mode);
    }

    restore(previous: TrailerFetch): void {
        // Take over an interrupted run or one already resumed on the outgoing owner
        // before loadRoute replaces it, so Back still continues observation.
        if (!previous.interrupted && !previous.fetching) return;
        this.baseline = previous.baseline;
        this.interrupted = true;
        this.interruptedMode = previous.interruptedMode ?? previous.activeMode ?? "poll";
        previous.stop(false);
    }

    private launch(post: boolean, mode: "cooldown" | "poll" = "poll"): void {
        this.dismiss?.();
        const controller = new AbortController(); this.controller = controller;
        this.activeMode = post ? undefined : mode;
        this.fetching = true; this.message = translate("detail.trailerFetch.finding"); this.changed();
        void this.run(post, controller, mode).catch(error => {
            if (controller.signal.aborted) return;
            this.finish(error instanceof ApiError && error.status === 429 ? translate("detail.trailerFetch.rateLimited") : translate("detail.trailerFetch.failed"), controller);
        });
    }

    private finish(message: string | undefined, controller: AbortController): void {
        if (controller.signal.aborted) return;
        this.fetching = false; this.message = message; this.changed();
        if (message !== undefined) this.dismiss = this.clock.schedule(() => {
            if (this.controller !== controller) return;
            this.message = undefined; this.changed();
        }, TERMINAL_MS);
    }

    private async run(post: boolean, controller: AbortController, mode: "cooldown" | "poll"): Promise<void> {
        const baseline = this.baseline;
        if (baseline === undefined) return;
        if (post) {
            const response = await this.request(controller.signal);
            if (controller.signal.aborted) return;
            if (response.status !== "queued") {
                if (response.status === "cooldown") {
                    this.activeMode = "cooldown";
                    await this.finishCooldown(baseline, controller);
                } else {
                    this.finish(response.status === "disabled" ? translate("detail.trailerFetch.disabled") : noNewMessage(baseline), controller);
                }
                return;
            }
            this.activeMode = "poll";
            mode = "poll";
        }
        if (mode === "cooldown") {
            await this.finishCooldown(baseline, controller);
            return;
        }
        const started = this.clock.now();
        const baselineExtras = new Set(localIdentities(baseline));
        const baselineVideos = new Set(remoteIdentities(baseline));
        let signature: string | undefined;
        let settled = 0;
        while (!controller.signal.aborted && this.clock.now() - started < WINDOW_MS) {
            await sleep(this.clock, POLL_MS, controller.signal, () => new Error("Cancelled"));
            let detail: ItemDetail;
            // Failed observations cannot settle the result; the fixed window still ends it.
            try { detail = await this.read(controller.signal); } catch { continue; }
            if (controller.signal.aborted) return;
            if (detail.id !== baseline.id) continue;
            if (localIdentities(detail).some(key => !baselineExtras.has(key))) {
                this.found(detail); this.finish(undefined, controller); return;
            }
            if (remoteIdentities(detail).some(key => !baselineVideos.has(key))) {
                this.finish(translate("detail.trailerFetch.unplayable"), controller); return;
            }
            const current = JSON.stringify({ videos: detail.videos?.map(video => `${video.site.toLowerCase()}:${video.siteKey}`).sort(), extras: detail.extras?.map(extra => extra.contentId).sort(), overview: detail.overview, tagline: detail.tagline, poster: detail.posterUrl, backdrop: detail.backdropUrl, ratings: detail.extra?.ratings });
            settled = current === signature ? settled + 1 : 0;
            signature = current;
            if (settled >= SETTLED_POLLS && this.clock.now() - started >= MINIMUM_OBSERVATION_MS) break;
        }
        this.finish(noNewMessage(baseline), controller);
    }

    private async finishCooldown(baseline: ItemDetail, controller: AbortController): Promise<void> {
        let detail: ItemDetail;
        try {
            detail = await this.read(controller.signal);
        } catch {
            this.finish(translate("detail.trailerFetch.cooldown"), controller);
            return;
        }
        if (controller.signal.aborted || detail.id !== baseline.id) {
            this.finish(translate("detail.trailerFetch.cooldown"), controller);
            return;
        }
        const baselineExtras = new Set(localIdentities(baseline));
        const baselineVideos = new Set(remoteIdentities(baseline));
        if (localIdentities(detail).some(key => !baselineExtras.has(key))) {
            this.found(detail); this.finish(undefined, controller); return;
        }
        if (remoteIdentities(detail).some(key => !baselineVideos.has(key))) {
            this.finish(translate("detail.trailerFetch.unplayable"), controller); return;
        }
        this.finish(translate("detail.trailerFetch.cooldown"), controller);
    }
}

function localIdentities(detail: ItemDetail): string[] {
    return trailerCards(detail.extras, undefined, false).flatMap(card => card.role === "local" ? [card.extra.contentId] : []);
}

function remoteIdentities(detail: ItemDetail): string[] {
    return trailerCards(undefined, detail.videos, true).flatMap(card => card.role === "remote" ? [`${card.site.toLowerCase()}:${card.siteKey}`] : []);
}

function noNewMessage(detail: ItemDetail): string {
    const localCards = trailerCards(detail.extras, undefined, false);
    if (localCards.some(card => card.role === "local" && (card.extra.kind === "trailer" || card.extra.kind === "teaser"))) {
        return translate("detail.trailerFetch.nothingNew");
    }
    if (localCards.length === 0 && trailerCards(undefined, detail.videos, true).some(card => card.role === "remote")) {
        return translate("detail.trailerFetch.unplayable");
    }
    return translate("detail.trailerFetch.notFound");
}
