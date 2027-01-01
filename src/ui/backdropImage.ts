import { onDecoded } from "./screen.ts";

/** One visible backdrop. A new selection supersedes the pending image even while its catalog read is outstanding. */
export function backdropImage(holder: HTMLElement) {
    let requested: string | null | undefined;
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
            pending = requested = undefined; // The next draw asks again.
            holder.replaceChildren();
        };
        image.src = url;
    };
}
