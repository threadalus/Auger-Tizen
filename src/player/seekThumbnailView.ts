import type { PlayerControls } from "./controller.ts";
import type { SeekPicture } from "./seekThumbnails.ts";
import { el } from "../ui/screen.ts";

/** `TVPlayerControls.scrubPreviewCardWidth` at silo-apple 2ef3a171. */
const CARD_WIDTH = 340;
/** SwiftUI line height of SF Pro Rounded Semibold 24, the preview clock. The still is the 180pt frame in `scrubPreviewCard`. */
const PREVIEW_TEXT_LINE = 28.265625;
const PREVIEW_FRAME_HEIGHT = 180;
/**
 * Apple `scrubPreviewLeadingInset`: center the card on the playhead and keep it inside the
 * timeline's horizontal bounds. The inset is the live bar, which is the measured transport
 * inset, so the card follows the puck on this layout.
 */
function placeThumbnail(frame: HTMLElement, parent: HTMLElement, seconds: number, duration: number): void {
    const bar = parent.querySelector(".player-bar");
    if (!(bar instanceof HTMLElement)) return;
    const host = parent.getBoundingClientRect();
    const track = bar.getBoundingClientRect();
    if (host.width <= 0 || track.width <= 0) return;
    const fraction = duration > 0 ? Math.min(Math.max(seconds / duration, 0), 1) : 0;
    const playhead = track.left + track.width * fraction;
    const minimum = track.left;
    const maximum = Math.max(minimum, track.right - CARD_WIDTH);
    const left = Math.min(Math.max(playhead - CARD_WIDTH / 2, minimum), maximum);
    frame.style.left = `${left - host.left}px`;
}

type DecodedSheet = { readonly image: HTMLImageElement; readonly bitmap: ImageBitmap };

/**
 * Chapter cards take turns with one decoded sheet, as Apple's actor does (ServerTrickplay.swift:65-67,148-161), and the last one closes it.
 * A row draws up to 13 cards at once; a sheet each took 172 MB in desktop Chromium, a shared one 4 MB.
 */
let chapterTurn: Promise<unknown> = Promise.resolve();
let chapterSheet: DecodedSheet | undefined;
let chaptersWaiting = 0;
/** Each sheet's drawn cards, kept as long as the player holds the sheet. The row is rebuilt whenever the controls come back, and decoding blocks the page. */
const chapterPictures = new WeakMap<HTMLImageElement, Map<number, HTMLCanvasElement>>();
function drawChapter(image: HTMLImageElement, signal: AbortSignal, draw: (bitmap: ImageBitmap) => void): Promise<void> {
    chaptersWaiting++;
    const drawn = chapterTurn.then(async () => {
        try {
            if (signal.aborted) return;
            if (chapterSheet?.image !== image) {
                chapterSheet?.bitmap.close();
                chapterSheet = undefined;
                chapterSheet = { image, bitmap: await createImageBitmap(image) };
            }
            if (!signal.aborted) draw(chapterSheet.bitmap);
        } finally {
            if (--chaptersWaiting === 0) {
                chapterSheet?.bitmap.close();
                chapterSheet = undefined;
            }
        }
    });
    chapterTurn = drawn.catch(() => undefined);
    return drawn;
}

/** Cuts previews from the sheets the player holds, so a picture never asks the network for anything. At most one request in flight. */
export function createSeekTileRenderer(
    crop: HTMLElement,
    controls: PlayerControls,
    frameWidth: number,
    frameHeight: number,
    onLoaded: (loaded: boolean) => void,
    options?: { readonly coalesce?: boolean; readonly source?: "chapter" },
): { request(seconds: number): void; clear(): void } {
    const coalesce = options?.coalesce === true;
    let active: AbortController | undefined;
    let pendingSeconds: number | undefined;
    const canvas = el("canvas", "player-preview-picture");
    canvas.width = frameWidth;
    canvas.height = frameHeight;

    /** Only the newest sheet stays decoded, about 16 MB (ServerTrickplay.swift:65-67). Drawn from its image, Chromium would keep every sheet decoded. */
    let decoded: DecodedSheet | undefined;
    const release = (): void => {
        decoded?.bitmap.close();
        decoded = undefined;
    };

    /** `.aspectRatio(contentMode: .fill)` in a fixed frame: fills it and keeps the middle (TVPlayerControls.swift:981-985). */
    const draw = (tile: SeekPicture, bitmap: ImageBitmap): void => {
        const scale = Math.max(frameWidth / tile.width, frameHeight / tile.height);
        const width = frameWidth / scale;
        const height = frameHeight / scale;
        canvas.getContext("2d")?.drawImage(bitmap, tile.x + (tile.width - width) / 2, tile.y + (tile.height - height) / 2, width, height, 0, 0, frameWidth, frameHeight);
        if (canvas.parentNode !== crop) crop.replaceChildren(canvas);
    };

    const start = (seconds: number): void => {
        const target = new AbortController();
        active = target;
        const finish = (tile?: SeekPicture): void => {
            if (active !== target) return;
            active = undefined;
            if (!tile) crop.textContent = "";
            else if (decoded) draw(tile, decoded.bitmap);
            onLoaded(tile !== undefined);
            if (pendingSeconds !== undefined) {
                const next = pendingSeconds;
                pendingSeconds = undefined;
                start(next);
            }
        };
        void controls.seekThumbnail(seconds, target.signal, options?.source).then(async (tile) => {
            if (tile === undefined || tile.image === decoded?.image) return tile;
            if (options?.source === "chapter") {
                const pictures = chapterPictures.get(tile.image) ?? new Map<number, HTMLCanvasElement>();
                chapterPictures.set(tile.image, pictures);
                const picture = pictures.get(tile.index);
                if (picture) {
                    canvas.getContext("2d")?.drawImage(picture, 0, 0);
                    if (active === target) crop.replaceChildren(canvas);
                } else {
                    await drawChapter(tile.image, target.signal, bitmap => {
                        draw(tile, bitmap);
                        pictures.set(tile.index, canvas);
                    });
                }
                return tile;
            }
            const bitmap = await createImageBitmap(tile.image);
            if (active !== target) return bitmap.close();
            release();
            decoded = { image: tile.image, bitmap };
            return tile;
        }).then((tile) => finish(tile ?? undefined), () => finish());
    };

    return {
        request(seconds) {
            if (coalesce && active !== undefined) {
                pendingSeconds = seconds;
                return;
            }
            pendingSeconds = undefined;
            active?.abort();
            start(seconds);
        },
        clear() {
            pendingSeconds = undefined;
            active?.abort();
            active = undefined;
            release();
            crop.textContent = "";
            onLoaded(false);
        },
    };
}

/** The last picture stays until the next target has its own (AetherScrubPreviewProvider.swift:98-101). Image requests carry only signed authorization. */
export function mountSeekThumbnail(parent: HTMLElement, controls: PlayerControls): { show(seconds: number, duration: number): void; clear(): void } {
    const frame = el("div", "player-thumbnail");
    const crop = el("div", "player-thumbnail-frame");
    const time = el("p", "player-thumbnail-time");
    time.style.lineHeight = `${PREVIEW_TEXT_LINE}px`;
    crop.style.height = `${PREVIEW_FRAME_HEIGHT}px`;
    frame.append(crop, time);
    frame.setAttribute("aria-hidden", "true");
    frame.hidden = true;
    parent.appendChild(frame);
    const renderer = createSeekTileRenderer(crop, controls, 320, PREVIEW_FRAME_HEIGHT, (loaded) => {
        frame.hidden = !loaded;
    });

    return {
        show(seconds, duration) {
            placeThumbnail(frame, parent, seconds, duration);
            time.textContent = previewClock(seconds);
            renderer.request(seconds);
        },
        clear() {
            renderer.clear();
            time.textContent = "";
            frame.hidden = true;
        },
    };
}

/** `PlayerTimeFormatter.formatHMS`, the same clock as the transport elapsed label. */
function previewClock(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const two = (value: number): string => (value < 10 ? `0${value}` : String(value));
    return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${minutes}:${two(secs)}`;
}
