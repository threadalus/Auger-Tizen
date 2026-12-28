import assert from "node:assert/strict";
import type { Tv } from "./tv.ts";
import type { LibraryMode } from "../../../src/ui/libraryDiscovery.ts";

/** The #1221 widths measure the painted symbol and letters, excluding the SVG and font margins. */
export async function assertNoMatchesLayout(tv: Tv, iconTop: number): Promise<void> {
    const message = tv.page.locator(".browse-empty-state .library-empty");
    await message.waitFor();
    await tv.page.evaluate(() => document.fonts.ready);
    const png = await message.screenshot({ animations: "disabled" });
    const layout = await tv.page.evaluate(async source => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, image.width, image.height).data;
        const box = (selector: string) => document.querySelector(`.browse-empty-state ${selector}`)!.getBoundingClientRect();
        const icon = box(".library-empty-icon"), title = box(".library-empty-title"), clear = box('[data-focus="clear-filters"]');
        const bounds = (top: number, bottom: number) => {
            let left = image.width, right = -1, first = bottom, last = top;
            for (let y = top; y < bottom; y++) for (let x = 0; x < image.width; x++) {
                if (pixels[(y * image.width + x) * 4]! <= 42) continue;
                left = Math.min(left, x);
                right = Math.max(right, x);
                first = Math.min(first, y);
                last = y;
            }
            return [Math.floor(title.x) + left, Math.floor(icon.y) + first, right - left + 1, last - first + 1];
        };
        const split = Math.round(title.top - icon.top);
        return {
            symbol: bounds(0, split), text: bounds(split, image.height),
            clear: [Math.round(clear.x), clear.y, clear.width, clear.height],
            clearGap: clear.top - title.bottom,
        };
    }, `data:image/png;base64,${png.toString("base64")}`);
    // Native 1080p capture at 19669c80. Allow one pixel at antialiased edges.
    const matches = (actual: number[], expected: number[]) => actual.every((value, i) => Math.abs(value - expected[i]!) <= 1);
    assert.ok(matches(layout.symbol, [920, iconTop, 80, 80]), JSON.stringify(layout));
    assert.ok(matches(layout.text, [731, iconTop + 126, 459, 36]), JSON.stringify(layout));
    assert.deepEqual(layout.clear, [858, iconTop + 208, 205, 53]);
    assert.equal(layout.clearGap, 32);
}

/** Library destinations are reached only from the top-bar cascade (TVLibraryPillRow.swift:7-10). */
export async function selectLibraryMode(tv: Tv, mode: LibraryMode): Promise<void> {
    await tv.page.locator('.skyline-roots [aria-current="page"]').evaluate(node => {
        // Keep synthetic focus and remote input in one task so a load cannot enter content between them.
        (node as HTMLElement).focus({ preventScroll: true });
        node.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 40, bubbles: true, cancelable: true }));
        (document.activeElement ?? node).dispatchEvent(new KeyboardEvent("keyup", { keyCode: 40, bubbles: true, cancelable: true }));
    });
    await tv.page.locator(`.skyline-selector [data-focus="section:${mode === "Browse" ? "browse" : mode}"]`).click();
}
