import { el } from "../ui/screen.ts";

export interface SymbolMetrics {
    /** Apple point size, scaled by `--silo-sf-cap-scale`. */
    readonly size: number;
    /** Space between the symbol and the label in pixels (Apple HStack spacing). */
    readonly gap?: number;
}

/** A button drawn as Apple's Label: its symbol, then its words. The symbol is hidden from assistive technology, so the name is the words. */
export function labelWithSymbol(button: HTMLElement, symbol: string, label: string, metrics?: SymbolMetrics): void {
    const cacheKey = `${label}|${metrics?.size ?? ""}|${metrics?.gap ?? ""}`;
    // The card redraws on every playback tick: leave an unchanged label alone.
    if (button.dataset.symbolLabel === cacheKey && button.querySelector(".player-button-symbol") !== null) return;
    const glyph = el("span", "player-button-symbol");
    if (metrics !== undefined) {
        glyph.style.setProperty("--player-symbol-size", `calc(${metrics.size}px * var(--silo-sf-cap-scale))`);
        if (metrics.gap !== undefined) glyph.style.setProperty("--player-symbol-gap", `${metrics.gap}px`);
    }
    glyph.innerHTML = symbol;
    button.replaceChildren(glyph, document.createTextNode(label));
    button.dataset.symbolLabel = cacheKey;
}
