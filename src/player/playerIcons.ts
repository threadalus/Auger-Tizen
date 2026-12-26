/** Drawn stand-ins for the Apple TV transport symbols. SF Symbols are not on Tizen. */

const NUMBERED_SECONDS = new Set([5, 10, 15, 30, 45, 60, 75, 90]);

function svg(body: string): string {
    return `<svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">${body}</svg>`;
}

export function playIcon(): string {
    return svg(`<path fill="currentColor" d="M8 5.2v13.6L19 12 8 5.2z"/>`);
}

export function pauseIcon(): string {
    return svg(`<path fill="currentColor" d="M6 5h4.2v14H6zm7.8 0H18v14h-4.2z"/>`);
}

/** tvOS `ProgressView` scaled by `PlayerLoadingSpinner`'s 2×, drawn as the same spoke spinner. */
export function spinnerIcon(): string {
    const spokes = [1, 0.35, 0.35, 0.35, 0.4, 0.5, 0.65, 0.8].map((opacity, spoke) => `<path d="M20 3v8" opacity="${opacity}" transform="rotate(${spoke * 45} 20 20)"/>`).join("");
    return `<svg viewBox="0 0 40 40" focusable="false" aria-hidden="true" stroke="currentColor" stroke-width="4.5" stroke-linecap="round">${spokes}</svg>`;
}

export function closeIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/>`);
}

export function sunIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2.5M12 20.5V23M1 12h2.5M20.5 12H23M4.2 4.2 6 6m12 12 1.8 1.8M4.2 19.8 6 18M18 6l1.8-1.8"/></g>`);
}

/** `forward.end.fill`: the Skip Recap and Skip Credits symbol. */
export function skipToEndIcon(): string {
    return svg(`<g fill="currentColor"><path d="M3.5 5.6v12.8L14 12z"/><rect x="15.6" y="5.6" width="3.4" height="12.8" rx="1"/></g>`);
}

/** `arrow.down.circle.fill`: the undo pill's and the lowered notice's symbol. */
export function arrowDownCircleIcon(): string {
    return svg(`<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="none" stroke="#000" stroke-opacity="0.85" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 7v9m-4-4 4 4 4-4"/>`);
}

/** `arrow.down.circle`: the subtitle search result format symbol. */
export function arrowDownCircleOutlineIcon(): string {
    return svg(`<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M12 7.5v8.5m-3.5-3.5L12 16l3.5-3.5"/>`);
}

/** `info.circle.fill`: the information tone's symbol. */
export function infoCircleIcon(): string {
    return svg(`<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="none" stroke="#000" stroke-opacity="0.85" stroke-width="2" stroke-linecap="round" d="M12 11v6m0-9.4v.1"/>`);
}

/** `exclamationmark.triangle.fill`: the warning tone's symbol. */
export function warningTriangleIcon(): string {
    return svg(`<path fill="currentColor" d="M10.3 3.6a2 2 0 0 1 3.4 0l8.2 14.3a2 2 0 0 1-1.7 3H3.8a2 2 0 0 1-1.7-3z"/><path fill="none" stroke="#000" stroke-opacity="0.85" stroke-width="2" stroke-linecap="round" d="M12 9.5v4.5m0 3v.1"/>`);
}

/** `exclamationmark.triangle`: the subtitle search warning and failure symbol. */
export function warningTriangleOutlineIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M10.4 4.2a1.85 1.85 0 0 1 3.2 0l7.5 13a1.85 1.85 0 0 1-1.6 2.8H4.5a1.85 1.85 0 0 1-1.6-2.8z"/><path fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" d="M12 9.5v4.5"/><circle cx="12" cy="16.8" r="1" fill="currentColor"/>`);
}

/** `rectangle.inset.filled`: Up Next's Keep Watching symbol, a picture frame with the picture inset (semibold stroke). */
export function rectangleInsetFilledIcon(): string {
    return svg(`<rect x="2.5" y="5" width="19" height="14" rx="2.2" fill="none" stroke="currentColor" stroke-width="2.2"/><rect x="5.5" y="8" width="13" height="8" rx="1" fill="currentColor"/>`);
}

/** `info.circle` for Playback's Info row. */
export function infoCircleOutlineIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-9.4v.1"/></g>`);
}

/** `chart.bar` for Playback's Stats row. */
export function chartBarIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M3 12h4v8H3zm7-8h4v16h-4zm7 4h4v12h-4z"/>`);
}

/** `rectangle.stack.fill`. */
export function episodesIcon(): string {
    return svg(`<g fill="currentColor"><path opacity="0.55" d="M7 3.2h11.2A1.6 1.6 0 0 1 19.8 4.8V6H6.2V4.8A1.6 1.6 0 0 1 7 3.2z"/><path opacity="0.8" d="M5 6.2h13.2A1.6 1.6 0 0 1 19.8 7.8V9H4.2V7.8A1.6 1.6 0 0 1 5 6.2z"/><rect x="3" y="9" width="18" height="11" rx="1.8"/></g>`);
}

/** `slider.horizontal.3`: three rules with a knob on each. */
export function optionsIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></g><g fill="currentColor"><circle cx="9" cy="7" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="8" cy="17" r="1.8"/></g>`);
}

/** `speaker.wave.2`: the direct Audio transport button. */
export function speakerWaveIcon(): string {
    return svg(`<path fill="currentColor" d="M4 9h3.2L12 5.2v13.6L7.2 15H4z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M15 9a4.2 4.2 0 0 1 0 6M17.8 6.7a7.4 7.4 0 0 1 0 10.6"/>`);
}

/** `captions.bubble`: the direct Subtitles transport button. */
export function captionsBubbleIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M4.5 5.5h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H12l-3.3 2.8v-2.8H4.5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M6.5 10.5h4M13.5 10.5h4M6.5 14h4M13.5 14h4"/>`);
}

/**
 * Numbered `gobackward.N` / `goforward.N` when Apple has that symbol, otherwise the plain arrow.
 * SeekIntervals.swift numberedSymbolSeconds.
 */
export function skipIcon(direction: "backward" | "forward", seconds: number): string {
    const arc = direction === "backward"
        ? `<path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M19 8.2A7 7 0 1 0 19 16"/><path fill="currentColor" d="M16.6 4.6 20.2 8l-4.6.4z"/>`
        : `<path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M5 8.2A7 7 0 1 1 5 16"/><path fill="currentColor" d="M7.4 4.6 3.8 8l4.6.4z"/>`;
    // Digit box of SF Symbol goforward.30 at TVPlayerTransportCluster's 25pt semibold: 9.25px tall.
    const number = NUMBERED_SECONDS.has(seconds) ? `<text x="12" y="15.2" text-anchor="middle" font-size="8.88" font-weight="600" fill="currentColor">${seconds}</text>` : "";
    return svg(`${arc}${number}`);
}

/** `chevron.forward` at `HUDSettingRowLabel`'s 15pt bold: an 11x15 frame around 8x13 of ink, as in Apple's capture. */
export function chevronForwardIcon(): string {
    return `<svg viewBox="0 0 11 15" focusable="false" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M2.7 2.2 8.3 7.5 2.7 12.8"/></svg>`;
}

/** `arrow.counterclockwise`: the error card's Retry pill. */
export function arrowCounterclockwiseIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M5.1 9A8 8 0 1 0 12 5M15 2l-3 3 3 3"/>`);
}

/** `chevron.backward`: fallback navigation rows inside subtitle dialogs and the error card's Go Back pill. */
export function chevronBackwardIcon(): string {
    return `<svg viewBox="0 0 11 15" focusable="false" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M8.3 2.2 2.7 7.5l5.6 5.3"/></svg>`;
}

/** `chevron.backward.circle`: non-focusable back hint in TVSubtitleDialog's footer. */
export function chevronBackwardCircleIcon(): string {
    return svg(`<circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M13.5 8 9.5 12l4 4"/>`);
}

/** `magnifyingglass`: the Search Subtitles row's symbol. */
export function magnifyingGlassIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.2" cy="10.2" r="6.6"/><path d="M15.2 15.2 21 21"/></g>`);
}

/** `sparkles`: the AI subtitle rows' symbol. One large and two small four-point stars. */
export function sparklesIcon(): string {
    const star = (x: number, y: number, r: number): string => {
        const k = r * 0.22;
        return `M${x} ${y - r}C${x + k} ${y - k} ${x + k} ${y - k} ${x + r} ${y}C${x + k} ${y + k} ${x + k} ${y + k} ${x} ${y + r}C${x - k} ${y + k} ${x - k} ${y + k} ${x - r} ${y}C${x - k} ${y - k} ${x - k} ${y - k} ${x} ${y - r}Z`;
    };
    return svg(`<path fill="currentColor" d="${star(9.5, 13.5, 8)}${star(18.5, 5.5, 3.6)}${star(19, 18, 2.6)}"/>`);
}

/** `waveform`: the Spoken language and Sync to Audio rows' symbol. Six rounded bars. */
export function waveformIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M3.5 10v4M7.5 6.5v11M11.5 3.5v17M15.5 7.5v9M19.5 9.5v5"/>`);
}

/** `globe`: a language row's symbol. */
export function globeIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></g>`);
}

/** `star.fill`: the preferred language's symbol. */
export function starFillIcon(): string {
    return svg(`<path fill="currentColor" d="m12 2.8 2.7 6 6.5.6-4.9 4.3 1.5 6.4L12 16.7 6.2 20.1l1.5-6.4L2.8 9.4l6.5-.6z"/>`);
}

/** `arrow.uturn.backward`: the Reset Timing row's symbol. */
export function uturnBackwardIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M8.5 4 4 8.5 8.5 13M4 8.5h10a5 5 0 0 1 0 10.5H9"/>`);
}

/** `forward.fill`: fast-forward double-arrow glyph for scrubber rate chip and hold-seek indicator. */
export function forwardFillIcon(): string {
    return `<svg viewBox="0 0 24 16" focusable="false" aria-hidden="true"><path fill="currentColor" d="M1.5 2.2A1 1 0 0 1 3 1.4l8.8 5.7a1 1 0 0 1 0 1.8L3 14.6a1 1 0 0 1-1.5-.8V2.2zm11 0A1 1 0 0 1 14 1.4l8.8 5.7a1 1 0 0 1 0 1.8L14 14.6a1 1 0 0 1-1.5-.8V2.2z"/></svg>`;
}

/** `backward.fill`: rewind double-arrow glyph for scrubber rate chip and hold-seek indicator. */
export function backwardFillIcon(): string {
    return `<svg viewBox="0 0 24 16" focusable="false" aria-hidden="true"><path fill="currentColor" d="M22.5 2.2A1 1 0 0 0 21 1.4l-8.8 5.7a1 1 0 0 0 0 1.8l8.8 5.7a1 1 0 0 0 1.5-.8V2.2zm-11 0A1 1 0 0 0 10 1.4L1.2 7.1a1 1 0 0 0 0 1.8L10 14.6a1 1 0 0 0 1.5-.8V2.2z"/></svg>`;
}

/** `arrow.left.arrow.right`: hold-seek speed hint glyph. */
export function arrowsLeftRightIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M7 7 3 11l4 4M3 11h18M17 17l4-4-4-4"/>`);
}

/** `circle.fill`: hold-seek Select/Play hint glyph. */
export function circleFillIcon(): string {
    return svg(`<circle cx="12" cy="12" r="7" fill="currentColor"/>`);
}

/** `shuffle`: Up Next's Shuffling badge and Pick Another button symbol (#778). */
export function shuffleIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h4v4"/><path d="M4 19 20 4"/><path d="M16 20h4v-4"/><path d="M14 14l6 6"/><path d="M4 5l6 6"/></g>`);
}

/** `backward.end.fill`: previous audiobook chapter button. */
export function prevChapterIcon(): string {
    return svg(`<path fill="currentColor" d="M5 5.2a1 1 0 0 1 2 0v13.6a1 1 0 1 1-2 0V5.2zm14.6.9A1 1 0 0 1 21 7v10a1 1 0 0 1-1.5.85l-8.5-5a1 1 0 0 1 0-1.7l8.5-5Z"/>`);
}

/** `forward.end.fill`: next audiobook chapter button. */
export function nextChapterIcon(): string {
    return svg(`<path fill="currentColor" d="M17 5.2a1 1 0 1 1 2 0v13.6a1 1 0 1 1-2 0V5.2zM3.5 6.1A1 1 0 0 1 5 6.1l8.5 5a1 1 0 0 1 0 1.7l-8.5 5A1 1 0 0 1 3.5 17V6.1z"/>`);
}

/** `gauge.medium`: playback speed option symbol. */
export function speedIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4.2 16.5a9 9 0 1 1 15.6 0"/><path d="M12 13l4.2-4.2"/><circle cx="12" cy="14" r="1.4" fill="currentColor"/></g>`);
}

/** `moon`: inactive sleep timer symbol. */
export function moonIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M18.6 14.8A7.5 7.5 0 0 1 9.2 5.4 7.8 7.8 0 1 0 18.6 14.8Z"/>`);
}

/** `moon.fill`: active sleep timer symbol. */
export function moonFilledIcon(): string {
    return svg(`<path fill="currentColor" d="M18.6 14.8A7.5 7.5 0 0 1 9.2 5.4 7.8 7.8 0 1 0 18.6 14.8Z"/>`);
}

/** `list.bullet`: chapters drawer trigger symbol. */
export function chaptersListIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><circle cx="4.5" cy="7" r="1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="17" r="1" fill="currentColor" stroke="none"/><path d="M8.5 7h11M8.5 12h11M8.5 17h11"/></g>`);
}

/** `stop.circle`: stop listening symbol. */
export function stopIcon(): string {
    return svg(`<g fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><rect x="8.8" y="8.8" width="6.4" height="6.4" rx="1" fill="currentColor" stroke="none"/></g>`);
}

/** `checkmark`: selected speed or sleep preset indicator. */
export function checkmarkIcon(): string {
    return svg(`<path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m5.5 12.5 4.2 4.2 8.8-9.2"/>`);
}
