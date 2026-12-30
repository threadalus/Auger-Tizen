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

/*
 * TVPlayerTransportCluster's symbols (silo-apple 39fedb94), traced from the tvOS capture at one unit per pixel.
 * The disc symbols share a 44px box around the disc's center. A labeled symbol is as wide as its SF Symbol frame, which sets the pill's width.
 */
function transportSvg(body: string, x = 0, width = 44): string {
    return `<svg viewBox="${x} 1 ${width} 44" focusable="false" aria-hidden="true">${body}</svg>`;
}

/** `play.fill` at 30pt semibold. */
export function transportPlayIcon(): string {
    return transportSvg(`<path fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M13 11v24l21.4-12z"/>`);
}

/** `pause.fill` at 30pt semibold. */
export function transportPauseIcon(): string {
    return transportSvg(`<g fill="currentColor"><rect x="12.4" y="10.4" width="7.9" height="25.2" rx="1.2"/><rect x="23.7" y="10.4" width="7.9" height="25.2" rx="1.2"/></g>`);
}

/** Numbered `gobackward.N` / `goforward.N` at 25pt semibold, or the plain arrow when Apple has no numbered symbol. */
export function transportSkipIcon(direction: "backward" | "forward", seconds: number): string {
    const mirror = direction === "forward" ? ` transform="matrix(-1 0 0 1 44 0)"` : "";
    const digits = String(seconds);
    const number = NUMBERED_SECONDS.has(seconds) ? `<text x="22" y="29" text-anchor="middle" font-size="13.8" font-weight="600" textLength="${6.3 * digits.length}" lengthAdjust="spacingAndGlyphs" fill="currentColor">${digits}</text>` : "";
    return transportSvg(`<g${mirror}><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M24.5 11.6A11.7 11.7 0 1 1 15.6 13.2"/><path fill="currentColor" d="M18.3 12l6.6-3.9v7.8z"/></g>${number}`);
}

/** `forward.end.fill` at 25pt semibold. */
export function transportNextIcon(): string {
    return transportSvg(`<g fill="currentColor"><path stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M9.8 12.8v18.8L26 22.2z"/><rect x="26.4" y="12" width="7.4" height="20.4" rx="1.2"/></g>`);
}

/** `xmark` at 25pt semibold. */
export function transportCloseIcon(): string {
    return transportSvg(`<path fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" d="M13.6 14.6l16.8 16.8M30.4 14.6L13.6 31.4"/>`);
}

/** `speaker.wave.2` at 25pt semibold, in its 38px frame. */
export function transportAudioIcon(): string {
    return transportSvg(`<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path stroke-width="2.6" d="M7.2 19.2h5.9l7.3-5.9v19.4l-7.3-5.9H7.2z"/><path stroke-width="2" d="M26.2 18.2a8 8 0 0 1 0 9.6M31.4 15.2a14.4 14.4 0 0 1 0 15.6"/></g>`, 3, 38);
}

const TRANSPORT_BUBBLE = `<path fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" d="M12.4 11.3h17.2a4 4 0 0 1 4 4V26a4 4 0 0 1-4 4h-9l-5.4 4.7V30h-2.8a4 4 0 0 1-4-4V15.3a4 4 0 0 1 4-4z"/>`;

/** `captions.bubble` at 25pt semibold, in its 34px frame. */
export function transportSubtitlesIcon(): string {
    return transportSvg(`${TRANSPORT_BUBBLE}<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.9" d="M13.8 21h3.8M21 21h7.2M13.8 24.4h1.4M18 24.4h4.8M26.2 24.4h2"/>`, 4, 34);
}

/** `quote.bubble` at 25pt semibold, in its 34px frame: the Just said button. */
export function transportQuoteIcon(): string {
    const mark = (x: number): string => `M${x} 19.7a2.75 2.75 0 0 1 2.8-2.7c1.7 0 2.7 1.3 2.7 3.2 0 2.7-1.7 4.5-3.6 4.8a.6.6 0 0 1-.3-1.2c1-.2 1.9-.9 2.2-1.6-.3.2-.8.3-1.3.3a2.7 2.7 0 0 1-2.5-2.8z`;
    return transportSvg(`${TRANSPORT_BUBBLE}<path fill="currentColor" d="${mark(14.9)}${mark(21.6)}"/>`, 4, 34);
}

/** `sparkles` at 25pt semibold, in its 29px frame: the Catch Up button. */
export function transportSparklesIcon(): string {
    const star = (x: number, y: number, r: number): string => {
        const tip = r * 0.92;
        const k = tip * 0.165;
        return `<path stroke-width="${r * 0.16}" d="M${x} ${y - tip}C${x + k} ${y - k} ${x + k} ${y - k} ${x + tip} ${y}C${x + k} ${y + k} ${x + k} ${y + k} ${x} ${y + tip}C${x - k} ${y + k} ${x - k} ${y + k} ${x - tip} ${y}C${x - k} ${y - k} ${x - k} ${y - k} ${x} ${y - tip}Z"/>`;
    };
    return transportSvg(`<g fill="currentColor" stroke="currentColor" stroke-linejoin="round">${star(23.85, 27.4, 10.3)}${star(14.7, 18.6, 5.05)}${star(21, 11.6, 3.15)}</g>`, 7.5, 29);
}

/** `slider.horizontal.3` at 25pt semibold, in its 32px frame. */
export function transportPlaybackIcon(): string {
    return transportSvg(`<g fill="none" stroke="currentColor" stroke-linecap="round"><path stroke-width="2.5" d="M10.3 14.5h11.2M31 14.5h2.7M10.3 22.2h1.9M21.8 22.2h11.9M10.3 29.9h11.2M31 29.9h2.7"/><g stroke-width="1.9"><ellipse cx="26.2" cy="14.5" rx="3.2" ry="2.5"/><ellipse cx="17" cy="22.2" rx="3.2" ry="2.5"/><ellipse cx="26.2" cy="29.9" rx="3.2" ry="2.5"/></g></g>`, 6, 32);
}

/** Playback's row symbols, each in its SF Symbol frame at 20pt semibold and 28px tall (TVPlayerHUDVideoPane.swift, silo-apple 39fedb94). */
function menuRowSvg(width: number, body: string): string {
    return `<svg viewBox="0 0 ${width} 28" focusable="false" aria-hidden="true">${body}</svg>`;
}

/** `rectangle.stack`: Chapters. */
export function menuChaptersIcon(): string {
    return menuRowSvg(26, `<g fill="none" stroke="currentColor" stroke-linecap="round"><rect x="3.8" y="10.6" width="18.4" height="13" rx="2.6" stroke-width="2.1"/><path stroke-width="1.6" d="M6 7.3h14M8.2 4.3h9.6"/></g>`);
}

/** `info.circle`: Info. */
export function menuInfoIcon(): string {
    return menuRowSvg(24, `<circle cx="12" cy="14" r="9" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="11.8" cy="9.8" r="1.4" fill="currentColor"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M10.4 12.8h1.9v5.1M10 18h4.4"/>`);
}

/** `moon.zzz.fill`: Sleep Timer. */
export function menuSleepIcon(): string {
    return menuRowSvg(24, `<path fill="currentColor" d="M9.2 9A8.2 8.2 0 1 0 18.7 18.6 7.8 7.8 0 0 1 9.2 9z"/><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path stroke-width="1.5" d="M13.2 3.9h3.3l-3.3 3.6h3.4"/><path stroke-width="1.4" d="M18.9 8h2.9L18.9 11h3"/><path stroke-width="1.2" d="M14.6 12.4H17l-2.4 2.4H17"/></g>`);
}

/** `chart.bar`: Stats. */
export function menuStatsIcon(): string {
    return menuRowSvg(31, `<g fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="12" width="5.6" height="10.2" rx="1.6"/><rect x="12.6" y="8.8" width="5.6" height="13.4" rx="1.6"/><rect x="22.2" y="6" width="5.6" height="16.2" rx="1.6"/></g>`);
}

/** chevron.up / chevron.down at 25pt semibold. */
export function transportChannelIcon(previous: boolean): string {
    return transportSvg(`<path fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" d="${previous ? "M12.5 27.5l9.5-10 9.5 10" : "M12.5 17.5l9.5 10 9.5-10"}"/>`);
}

/** list.bullet in its 34px frame. */
export function transportChannelsIcon(): string {
    return transportSvg(`<g fill="currentColor"><circle cx="10.8" cy="14.8" r="1.8"/><circle cx="10.8" cy="22.5" r="1.8"/><circle cx="10.8" cy="30.2" r="1.8"/></g><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M17 14.8H33.7M17 22.5H33.7M17 30.2H33.7"/>`, 5, 34);
}

/** dot.radiowaves.left.and.right in its 40px frame. */
export function transportLiveIcon(): string {
    return transportSvg(`<circle cx="22" cy="22.5" r="3.9" fill="currentColor"/><path fill="none" stroke="currentColor" stroke-width="2.65" stroke-linecap="round" d="M14.5 16a10 10 0 0 0 0 13M29.5 16a10 10 0 0 1 0 13M10.3 12.3a15.2 15.2 0 0 0 0 19.4M33.7 12.3a15.2 15.2 0 0 1 0 19.4"/>`, 2, 40);
}
