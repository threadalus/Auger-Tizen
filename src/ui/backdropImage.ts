import { onDecoded } from "./screen.ts";

/** One visible backdrop. A new selection supersedes the pending image even while its catalog read is outstanding. */
export function backdropImage(holder: HTMLElement) {
    let requested: string | null | undefined;
    let failed: string | undefined;
    let pending: HTMLImageElement | undefined;
    return (url: string | null | undefined, ready?: (image: HTMLImageElement) => void): void => {
        if (requested === url) return;
        requested = url;
        pending = undefined;
        if (url === null) return; // Still looking up the title.
        if (url === undefined) { holder.replaceChildren(); return; }
        const image = new Image();
        pending = image;
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        onDecoded(image, () => {
            if (pending !== image) return;
            ready?.(image);
            holder.replaceChildren(image);
        });
        image.onerror = () => {
            if (pending !== image) return;
            pending = undefined;
            // The next draw asks once more. Playback draws every second, so a second failure is final.
            if (failed !== url) { failed = url; requested = undefined; }
            holder.replaceChildren();
        };
        image.src = url;
    };
}
