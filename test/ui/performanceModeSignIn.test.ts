// Performance Mode on the sign-in backdrop (src/ui/marqueeBackdrop.ts): the light stops drifting when the mode turns on
// mid-screen and drifts again when it turns off, with the viewer's reduced-motion preference left off throughout.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { afterPaint, suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

/** The drawn light buffer, as one string to compare across clock steps. */
async function light(tv: Tv): Promise<string> {
    await afterPaint(tv);
    return tv.page.evaluate(() => {
        const canvas = document.querySelector(".signin .marquee-backdrop-light");
        if (!(canvas instanceof HTMLCanvasElement)) throw new Error("no sign-in backdrop");
        // toDataURL, since repeated getImageData logs a willReadFrequently warning.
        return canvas.toDataURL();
    });
}

/** Distinct buffers seen across `steps` clock jumps, counting the one before the first jump. */
async function framesAcross(tv: Tv, steps: number): Promise<number> {
    const seen = new Set([await light(tv)]);
    for (let step = 0; step < steps; step++) {
        await tv.jump(5000);
        seen.add(await light(tv));
    }
    return seen.size;
}

const toggle = (tv: Tv, on: boolean): Promise<void> => tv.page.evaluate((value) => {
    document.documentElement.toggleAttribute("data-performance-mode", value);
    document.dispatchEvent(new Event("auger-performance-mode-change"));
}, on);

test("the sign-in backdrop stops drifting when Performance Mode turns on and drifts again when it turns off", async () => {
    const tv = await openTv(browser, { app: "application" });
    try {
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        await tv.page.locator(".signin .marquee-backdrop-light").waitFor();
        assert.ok(await framesAcross(tv, 3) > 1, "the default backdrop drifts");

        await toggle(tv, true);
        // The mode's restart draws one still frame; only later steps must match it.
        await tv.jump(0);
        assert.equal(await framesAcross(tv, 3), 1, "Performance Mode holds the light still");

        await toggle(tv, false);
        assert.ok(await framesAcross(tv, 3) > 1, "turning the mode off resumes the drift");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});
