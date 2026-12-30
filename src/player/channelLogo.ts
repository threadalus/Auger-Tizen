// The administrator's logo over a scheduled channel's picture. The rules are "On-screen logo" in silo-server's TV API document.
// The appearance is Apple's LiveTVOnScreenLogo and LiveChannelLogo (silo-apple b54178b4).
import type { Clock } from "../api/clock.ts";
import type { LiveTVChannel, OnScreenLogo } from "../contracts/v2/liveTV.ts";
import type { TimelineMarker } from "../contracts/v2/markers.ts";
import { artworkUrl } from "../ui/browseModel.ts";
import { el } from "../ui/screen.ts";
import type { PlaybackView } from "./controller.ts";

const SCREEN = { width: 1920, height: 1080 };
const SHIFT_MS = 180000;
const SHIFTS = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]] as const;
/** `--silo-fast`: the logo waits until the controls have faded out. */
const CONTROLS_FADE_MS = 120;

const covering = (markers: readonly TimelineMarker[], position: number): TimelineMarker | undefined =>
    markers.find(marker => marker.startSeconds <= position && position < marker.endSeconds);

/** Whether the regular showings have the logo up at `position`, in seconds of the file. */
export function logoIsUp(logo: OnScreenLogo, position: number, quiet: readonly TimelineMarker[]): boolean {
    if (!(position >= 0) || covering(quiet, position)) return false;
    if (logo.everySeconds === 0) return true;
    let start = Math.floor(position / logo.everySeconds) * logo.everySeconds;
    for (let marker = covering(quiet, start); marker; marker = covering(quiet, start)) start = marker.endSeconds;
    return position >= start && position < start + logo.showSeconds;
}

/** The square the logo is fitted into. Undefined while a logo placed in the picture has no picture shape to go by. */
export function logoBox(logo: OnScreenLogo, pictureAspect: number | undefined, fillsPlayer: boolean): { left: number; top: number; side: number; percent: number } | undefined {
    let { width, height } = SCREEN;
    if (logo.anchor === "picture" && !fillsPlayer) {
        if (!pictureAspect) return undefined;
        width = Math.min(width, height * pictureAspect);
        height = width / pictureAspect;
    }
    const percent = width / 100;
    const side = logo.widthPercent * percent;
    const x = logo.marginXPercent * percent, y = logo.marginYPercent * percent;
    return {
        left: (SCREEN.width - width) / 2 + (logo.corner.endsWith("left") ? x : width - x - side),
        top: (SCREEN.height - height) / 2 + (logo.corner.startsWith("top") ? y : height - y - side),
        side, percent,
    };
}

/** The step from the logo's place, -1 to 1 each way. The file position starts over with each program, so the clock moves it. */
export function logoShift(now: number): readonly [number, number] {
    return SHIFTS[Math.floor(now / SHIFT_MS) % SHIFTS.length]!;
}

export interface ChannelLogoSource {
    /** The watched channel as last read. */
    channel(): LiveTVChannel;
    /** When the showing for coming to the channel ends. The next program, a retry and a pause are the same visit. */
    readonly visit: { tuneEndsAt?: number | undefined };
    /** The effective `tv.on_screen_logos`. */
    allowed(signal: AbortSignal): Promise<boolean>;
    markers(fileId: string, signal: AbortSignal): Promise<readonly TimelineMarker[]>;
}

/** One logo per program, under everything else in `section`. It is gone, with its reads, when the program's screen is. */
export function mountChannelLogo(section: HTMLElement, source: ChannelLogoSource, base: string, clock: Clock) {
    const reads = new AbortController();
    let allowed: boolean | undefined;
    let quiet: { fileId: string; markers?: readonly TimelineMarker[] } | undefined;
    let image: HTMLImageElement | undefined;
    let loaded: string | undefined;
    let clearAt: number | undefined;
    let cancel: (() => void) | undefined;
    let view: PlaybackView = { phase: "closed" };

    const readAllowed = (): void => {
        allowed = false;
        source.allowed(reads.signal).then(value => {
            if (reads.signal.aborted) return;
            allowed = value;
            update();
        }, () => { /* A setting that cannot be read draws nothing. */ });
    };
    const readMarkers = (fileId: string): void => {
        const read: NonNullable<typeof quiet> = { fileId };
        quiet = read;
        const settle = (markers: readonly TimelineMarker[]): void => {
            if (reads.signal.aborted) return;
            read.markers = markers;
            update();
        };
        source.markers(fileId, reads.signal).then(settle, () => settle([]));
    };
    const show = (src: string | undefined): void => {
        // A refreshed channel signs the same image again. The one on screen stays.
        if (image && (image.src === src || (src && loaded?.split("?")[0] === src.split("?")[0]))) return;
        image?.remove();
        image = loaded = undefined;
        if (!src) return;
        const next = el("img", "channel-logo");
        next.alt = "";
        next.setAttribute("aria-hidden", "true");
        next.referrerPolicy = "no-referrer";
        next.addEventListener("load", () => {
            if (image !== next) return;
            loaded = src;
            update();
        });
        next.src = src;
        image = next;
        section.prepend(next);
    };
    const update = (): void => {
        cancel?.();
        cancel = undefined;
        const channel = source.channel();
        const logo = channel.onScreenLogo;
        if (!logo) return show(undefined);
        if ((view.phase !== "playing" && view.phase !== "paused") || !view.picture) {
            // A track change loads the stream again. The image stays, since its address is short-lived.
            image?.classList.add("leaving");
            if (image) image.style.opacity = "0";
            return;
        }
        if (allowed === undefined) readAllowed();
        const { fileId, aspect } = view.picture;
        if (logo.avoidCredits && quiet?.fileId !== fileId) readMarkers(fileId);
        show(allowed ? artworkUrl(channel.onScreenLogoUrl, base) : undefined);
        if (!image) return;
        const now = clock.now();
        const markers = logo.avoidCredits ? quiet?.markers : [];
        const box = logoBox(logo, aspect, view.hud?.aspect === "Stretch");
        const position = view.positionSeconds;
        const canShow = loaded !== undefined && box !== undefined && markers !== undefined && clearAt !== undefined && now >= clearAt && !covering(markers, position);
        const { visit } = source;
        if (logo.showOnTune && canShow && view.phase === "playing" && !view.buffering) visit.tuneEndsAt ??= now + logo.showSeconds * 1000;
        const tuned = logo.showOnTune && visit.tuneEndsAt !== undefined && now < visit.tuneEndsAt;
        const up = canShow && (tuned || logoIsUp(logo, position, markers));
        if (box) {
            const [x, y] = logoShift(now);
            const step = box.percent * 0.2;
            image.style.left = box.left + "px";
            image.style.top = box.top + "px";
            image.style.width = image.style.height = box.side + "px";
            image.style.transform = `translate(${x * step}px, ${y * step}px)`;
            image.style.objectPosition = logo.corner.split("_").reverse().join(" ");
            image.style.filter = (logo.style === "white" ? "brightness(0) invert(1) " : "") + `drop-shadow(0 0 ${box.percent * 0.15}px rgba(0,0,0,.45))`;
        }
        // Something else takes the corner now, so the logo does not fade slowly.
        image.classList.toggle("leaving", !canShow);
        image.style.opacity = String(up ? logo.opacityPercent / 100 : 0);
        const due = clearAt !== undefined && now < clearAt ? clearAt : up ? Math.min(tuned ? visit.tuneEndsAt! : Infinity, now - now % SHIFT_MS + SHIFT_MS) : undefined;
        if (due !== undefined) cancel = clock.schedule(update, due - now);
    };
    return {
        /** `clear`: nothing else is drawn over the picture, whose corners the controls use too. */
        draw(next: PlaybackView, clear: boolean): void {
            view = next;
            if (!clear) clearAt = undefined;
            else clearAt ??= clock.now() + CONTROLS_FADE_MS;
            update();
        },
        destroy(): void {
            reads.abort();
            cancel?.();
            image?.remove();
            image = undefined;
        },
    };
}
