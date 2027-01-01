import { el } from "../ui/screen.ts";

// TVPlayerCells.swift:88-144. Measure only the focused title, and animate its already drawn text.
export function shelfName(text = ""): HTMLElement {
    const box = el("span", "shelf-name");
    box.append(el("span", "", text));
    return box;
}

export function rollName(button: HTMLElement): void {
    button.querySelectorAll<HTMLElement>(".shelf-name").forEach(measure);
}

function measure(name: HTMLElement): void {
    const hidden = name.scrollHeight - name.clientHeight;
    name.classList.toggle("rolling", hidden > 2);
    if (hidden <= 2) return;
    const lines = hidden / parseFloat(getComputedStyle(name).lineHeight);
    name.style.setProperty("--roll-distance", -hidden + "px");
    name.style.setProperty("--roll-duration", Math.max(0.8, lines) + "s");
}
