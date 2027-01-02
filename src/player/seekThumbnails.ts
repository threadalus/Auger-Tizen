import type { Clock } from "../api/clock.ts";
import { abortedError } from "../api/http.ts";
import { operations } from "../api/operations.ts";
import { thumbnailAt, type SeekThumbnail, type TrickplayManifest } from "../contracts/v2/trickplay.ts";
import type { NativeSession } from "../session/session.ts";

export type SheetImage = Pick<SeekThumbnail, "url" | "sheetWidth" | "sheetHeight">;
/** A preview and the held sheet it is cut from. */
export type SeekPicture = SeekThumbnail & { readonly image: HTMLImageElement };
export type SheetLoader = (sheet: SheetImage, clock: Clock, signal: AbortSignal) => Promise<HTMLImageElement>;

/** `renewalMargin` and `retryBackoff`, ServerTrickplay.swift:73-77 at silo-apple 44089dd. */
const RENEWAL_MARGIN_MS = 30000;
const RETRY_BACKOFF_MS = 30000;

/** The image keeps its JPEG data while it is referenced; Chromium decodes it only once it is drawn. */
export function loadSheetImage(sheet: SheetImage, clock: Clock, signal: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        const finish = (error?: Error): void => {
            cancelTimeout();
            image.onload = null;
            image.onerror = null;
            signal.removeEventListener("abort", abort);
            if (error === undefined) return resolve(image);
            image.removeAttribute("src");
            reject(error);
        };
        const abort = (): void => finish(abortedError());
        const cancelTimeout = clock.schedule(() => finish(new Error("Seek image timed out")), 15000);
        image.onload = () => finish(image.naturalWidth === sheet.sheetWidth && image.naturalHeight === sheet.sheetHeight ? undefined : new Error("Seek image geometry mismatch"));
        image.onerror = () => finish(new Error("Seek image unavailable"));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else image.src = sheet.url;
    });
}

/**
 * One file's previews, as `ServerTrickplaySheets` keeps them (ServerTrickplay.swift:62-283): the list and every sheet load once the
 * picture is up, and a press never restarts a download. Optional decoration; never opens, seeks or reports playback.
 */
export class SeekThumbnails {
    private readonly session: NativeSession;
    private readonly clock: Clock;
    private readonly contentId: string;
    readonly fileId: string;
    private readonly loadSheet: SheetLoader;
    private readonly authority: AbortSignal;
    private readonly lifetime = new AbortController();
    private manifest: TrickplayManifest | undefined;
    private listing: Promise<void> | undefined;
    /** Replaced when a renewed list lays the pictures out again, so work for the old layout is dropped. */
    private held = new Map<number, Pick<SeekPicture, "url" | "image">>();
    private fetches = new Map<number, Promise<void>>();
    private failedAt = new Map<number, number>();
    private renewal: Promise<boolean> | undefined;
    private renewedAt: number | undefined;
    private target = 0;

    constructor(session: NativeSession, clock: Clock, contentId: string, fileId: string, loadSheet: SheetLoader = loadSheetImage) {
        this.session = session;
        this.clock = clock;
        this.contentId = contentId;
        this.fileId = fileId;
        this.loadSheet = loadSheet;
        this.authority = session.authoritySignal;
        this.authority.addEventListener("abort", this.destroy, { once: true });
    }

    /** `loadServerTrickplay`, PlayerViewModel.swift:440-470. A list that failed is read again when this file next starts playing. */
    async start(): Promise<void> {
        if (this.manifest !== undefined || this.listing !== undefined || this.lifetime.signal.aborted) return;
        this.listing = this.read().then(manifest => {
            this.manifest = manifest;
            this.listing = undefined;
        });
        await this.listing;
        await this.prefetch();
    }

    readonly destroy = (): void => {
        this.authority.removeEventListener("abort", this.destroy);
        this.lifetime.abort();
        this.cancel();
        this.manifest = undefined;
        this.held.clear();
    };

    /** Drops the newest target. Downloads carry on for the next one. */
    cancel(): void {
        this.target++;
    }

    /** Only the newest seek target shows. Chapter pictures neither replace it nor each other. */
    async load(seconds: number, signal: AbortSignal, source?: "chapter"): Promise<SeekPicture | undefined> {
        const target = source === "chapter" ? undefined : ++this.target;
        // The Chapters row asks once, before the list is in.
        if (this.listing !== undefined) await this.listing;
        const tile = this.manifest && thumbnailAt(this.manifest, seconds);
        if (tile === undefined) return undefined;
        const held = this.held;
        if (!held.has(tile.sheet)) await this.fetchSheet(tile.sheet);
        const sheet = held.get(tile.sheet);
        if (sheet === undefined || held !== this.held || signal.aborted || this.lifetime.signal.aborted || target !== undefined && target !== this.target) return undefined;
        return { ...tile, ...sheet };
    }

    /** Every sheet in order, one at a time (ServerTrickplay.swift:107-126). */
    private async prefetch(): Promise<void> {
        let held = this.held;
        for (let sheet = 0; this.manifest !== undefined && sheet < this.manifest.sheets.length;) {
            if (!held.has(sheet)) await this.fetchSheet(sheet);
            if (held === this.held) sheet++;
            else {
                held = this.held;
                sheet = 0;
            }
        }
    }

    /** The download under way for a sheet. One that failed waits 30 seconds before it is asked for again. */
    private fetchSheet(sheet: number): Promise<void> {
        const current = this.fetches.get(sheet);
        if (current !== undefined) return current;
        const failed = this.failedAt.get(sheet);
        if (failed !== undefined && this.clock.now() - failed < RETRY_BACKOFF_MS) return Promise.resolve();
        const { held, fetches, failedAt } = this;
        const fetch = this.download(sheet, held).then(() => { failedAt.delete(sheet); }, () => { failedAt.set(sheet, this.clock.now()); }).then(() => { fetches.delete(sheet); });
        fetches.set(sheet, fetch);
        return fetch;
    }

    private async download(sheet: number, held: SeekThumbnails["held"]): Promise<void> {
        if (this.manifest !== undefined && this.manifest.expiresAt - this.clock.now() < RENEWAL_MARGIN_MS) await this.renew();
        try {
            await this.get(sheet, held);
        } catch (error) {
            // DOM image errors do not expose the HTTP status, so any failure renews the links, where Apple TV can wait for a 401 or 403.
            if (this.lifetime.signal.aborted || !await this.renew()) throw error;
            await this.get(sheet, held);
        }
    }

    private async get(sheet: number, held: SeekThumbnails["held"]): Promise<void> {
        const { manifest } = this;
        const tile = held === this.held && manifest && thumbnailAt(manifest, sheet * manifest.columns * manifest.rows * manifest.intervalMs / 1000);
        if (!tile) throw abortedError();
        const image = await this.loadSheet(tile, this.clock, this.lifetime.signal);
        if (!this.lifetime.signal.aborted) held.set(sheet, { url: tile.url, image });
    }

    /** Fresh links for the sheets still to load: one shared read, and not again within 30 seconds (ServerTrickplay.swift:248-283). */
    private renew(): Promise<boolean> {
        if (this.renewal !== undefined) return this.renewal;
        if (this.renewedAt !== undefined && this.clock.now() - this.renewedAt < RETRY_BACKOFF_MS) return Promise.resolve(false);
        this.renewedAt = this.clock.now();
        return this.renewal = this.read().then(renewed => {
            this.renewal = undefined;
            const old = this.manifest;
            if (renewed === undefined || old === undefined) return false;
            this.manifest = renewed;
            if ((["intervalMs", "width", "height", "columns", "rows", "count"] as const).some(key => renewed[key] !== old[key])) {
                this.held = new Map();
                this.fetches = new Map();
                this.failedAt = new Map();
            }
            return true;
        });
    }

    private read(): Promise<TrickplayManifest | undefined> {
        return this.session.call({
            ...operations.watchTrickplay(this.contentId, this.fileId, this.session.http.base.origin), profileScoped: true, signal: this.lifetime.signal,
        }).then(manifest => this.lifetime.signal.aborted ? undefined : manifest, () => undefined);
    }
}
