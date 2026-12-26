import { translate } from "../i18n/translate.ts";
import { textIsRightToLeft } from "../i18n/direction.ts";
import type { PlaybackView } from "./controller.ts";
import { UP_NEXT_PREVIEW, upNextPreviewLeft } from "./upNextPreview.ts";
import type { SubtitleAppearance } from "../contracts/v2/subtitles.ts";

const SCREEN_WIDTH = 1920;

export function mountSubtitles(parent: HTMLElement): (view: PlaybackView) => void {
    const viewport = document.createElement("div");
    Object.assign(viewport.style, { position: "absolute", inset: "0", width: `${SCREEN_WIDTH}px`, height: "1080px", pointerEvents: "none", transformOrigin: "0 0" });
    parent.appendChild(viewport);
    const layer = document.createElement("div");
    layer.className = "player-captions";
    layer.setAttribute("aria-live", "off");
    const text = document.createElement("span");
    layer.appendChild(text);
    viewport.appendChild(layer);
    // SECONDARY: the second line, in the primary's style, further from the edge it hugs.
    const secondaryLayer = document.createElement("div");
    secondaryLayer.className = "player-captions-secondary";
    secondaryLayer.setAttribute("aria-live", "off");
    const secondaryText = document.createElement("span");
    secondaryLayer.appendChild(secondaryText);
    viewport.appendChild(secondaryLayer);
    // ASSSubtitleLayer.status: the failure stays over the video until the track loads or changes.
    const status = document.createElement("div");
    status.className = "player-caption-status";
    viewport.appendChild(status);
    return view => {
        // Apple's `player.subtitles.dataLoadFailed`, read on every draw so a language that lands later shows.
        status.textContent = translate("player.subtitles.dataLoadFailed");
        viewport.style.transform = (view.phase === "playing" || view.phase === "paused") && view.upNext !== undefined ? `translate(${upNextPreviewLeft(SCREEN_WIDTH, textIsRightToLeft())}px, ${UP_NEXT_PREVIEW.top}px) scale(${UP_NEXT_PREVIEW.width / SCREEN_WIDTH})` : "none";
        const captions = view.phase === "playing" || view.phase === "paused" ? view.captions : undefined;
        text.textContent = captions?.text ?? "";
        layer.hidden = !captions?.text;
        // Read on a TV to tell an empty layer apart: suppressed, no sidecar, loading, failed, or ready with no cue at this clock reading.
        layer.dataset.state = captions === undefined ? "suppressed" : captions.status ?? "none";
        layer.dataset.cues = String(captions?.cueCount ?? 0);
        layer.dataset.at = captions?.instant === undefined ? "" : captions.instant.toFixed(1);
        status.hidden = captions?.status !== "failed";
        secondaryText.textContent = captions?.secondaryText ?? "";
        secondaryLayer.hidden = !captions?.secondaryText;
        if (captions === undefined) return;
        applySubtitleAppearance(layer, text, captions.appearance, false, 1, captions.brightness);
        applySubtitleAppearance(secondaryLayer, secondaryText, captions.appearance, true, 1, captions.brightness);
    };
}

/** Apple's tvOS cue sizes in points on the 1080-line playfield (SubtitleAppearance.swift:38-45 at silo-apple 449ba47). */
const SUBTITLE_POINTS = { small: 43, medium: 51, large: 58, xlarge: 74, xxlarge: 88 } as const;

/**
 * A cue's CSS font size at `scale` of the playfield (the Settings preview is 0.5, SubtitleAppearancePreview.swift:21).
 * Apple draws the generic families in SF (AetherSubtitleOverlay.swift:571-590). Tizen's bundled Inter stands in for SF Pro, so
 * sans-serif takes the cap scale as every Inter text does; Samsung's serif and monospace faces and a named family are not SF
 * stand-ins, so they draw at raw points, as Apple draws a named family (#789).
 */
export function subtitleFontSize(style: SubtitleAppearance, scale = 1): string {
    const points = SUBTITLE_POINTS[style.fontSize] * scale;
    return style.fontFamily === "sans-serif" ? `calc(${points}px * var(--silo-sf-cap-scale))` : `${points}px`;
}

// Scale the sRGB channels only. Reducing alpha would let more of the video through the letters.
function cueColor(hex: string, opacity: number, brightness: number): string {
    const channel = (start: number) => Math.round(parseInt(hex.slice(start, start + 2), 16) * brightness / 100);
    return `rgba(${channel(1)},${channel(3)},${channel(5)},${opacity / 100})`;
}

/**
 * `AetherSubtitleOverlay.decoratedText` (AetherSubtitleOverlay.swift:294-321, silo-apple 3289bedb):
 * four-corner outline thickness scales with the 1080p point size (`max(0.5, min(2, points * 0.03) * scale)`),
 * and drop shadow layers independently (`1.5px 2px 3px rgba(0, 0, 0, 0.85)` scaled by `scale`).
 */
export function subtitleTextShadow(style: SubtitleAppearance, scale = 1, brightness = 100): string {
    const shadows: string[] = [];
    if (style.textOutline || style.backgroundStyle === "outline") {
        const edge = Math.max(0.5, Math.min(2, SUBTITLE_POINTS[style.fontSize] * 0.03) * scale);
        const px = `${Number(edge.toFixed(2))}px`;
        const color = brightness === 100 ? style.textOutlineColor : cueColor(style.textOutlineColor, 100, brightness);
        shadows.push(
            `${px} ${px} 0 ${color}`,
            `-${px} ${px} 0 ${color}`,
            `${px} -${px} 0 ${color}`,
            `-${px} -${px} 0 ${color}`,
        );
    }
    if (style.backgroundStyle === "shadow") {
        const x = `${Number(Math.max(0.5, 1.5 * scale).toFixed(2))}px`;
        const y = `${Number(Math.max(0.5, 2 * scale).toFixed(2))}px`;
        const blur = `${Number(Math.max(1, 3 * scale).toFixed(2))}px`;
        shadows.push(`${x} ${y} ${blur} rgba(0, 0, 0, 0.85)`);
    }
    return shadows.length === 0 ? "none" : shadows.join(", ");
}

export function subtitleFontFamily(fontFamily: string): string {
    // Samsung's generic sans-serif face has no semibold, so sans-serif uses the bundled Inter (theme.css).
    return `${fontFamily === "sans-serif" ? "Inter" : fontFamily}, sans-serif`;
}

export function applySubtitleAppearance(layer: HTMLElement, text: HTMLElement, style: SubtitleAppearance, secondary = false, scale = 1, brightness = 100): void {
        // AetherSubtitleOverlay.defaultPlacement (:376-434): the primary's inset is 8% at the top and bottom and 27% in the lower
        // third; the second line's is 17% and 36%. Apple places the two independently, so a tall primary can reach the second line.
        layer.style.top = style.position === "top" ? (secondary ? "17%" : "8%") : "auto";
        layer.style.bottom = style.position === "top" ? "auto" : style.position === "lower-third" ? (secondary ? "36%" : "27%") : secondary ? "17%" : "8%";
        // AetherSubtitleOverlay draws the generic families semibold and a named family at its own weight.
        const generic = style.fontFamily === "sans-serif" || style.fontFamily === "serif" || style.fontFamily === "monospace";
        text.style.fontFamily = subtitleFontFamily(style.fontFamily);
        text.style.fontWeight = generic ? "600" : "";
        text.style.fontSize = subtitleFontSize(style, scale);
        text.style.color = cueColor(style.fontColor, style.textOpacity, brightness);
        text.style.backgroundColor = style.backgroundStyle === "box" ? cueColor(style.backgroundColor, style.backgroundOpacity, brightness) : "transparent";
        text.style.textShadow = subtitleTextShadow(style, scale, brightness);
}
