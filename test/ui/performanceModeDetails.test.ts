// Performance Mode on Details (docs/parity-decisions.md): a repaint that adds rows above focus keeps the focused card
// in place (browseFocus.ts focusedTop), and focused Play and cast cards draw no drop shadow. The browse harness never
// runs initPerformanceMode, so each test sets the root attribute itself before mount.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser, Route } from "playwright";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { afterPaint, suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const MOVIE = '[data-section="recently_added"] [data-focus="movie:m0001"]';
const BOX_SET = {
    id: "1241", library_id: "12", title: "Harry Potter Collection", overview: "Wizards.", poster_url: "/art/potter.svg", movie_count: 2, played_count: 0, first_year: 2001, last_year: 2002,
    items: [{ content_id: "movie:m0001", type: "movie", title: "Philosopher's Stone", year: 2001, poster_url: "/art/hp1.svg" }, { content_id: "movie:m0002", type: "movie", title: "Chamber of Secrets", year: 2002, poster_url: "/art/hp2.svg" }],
};

async function start(tv: Tv, details: FakeDetails, on: boolean): Promise<void> {
    tv.fake.catalog = details;
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in", "sign in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    if (on) await tv.page.evaluate(() => document.documentElement.setAttribute("data-performance-mode", ""));
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.page.locator(MOVIE).first().waitFor();
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Home answers delivered");
    await afterPaint(tv);
}

const focusedTop = (tv: Tv): Promise<number | null> => tv.page.evaluate(() => document.activeElement?.closest("[data-focus]")?.getBoundingClientRect().top ?? null);

test("a Details repaint that adds the box set row above focus leaves the focused Related card in place in Performance Mode", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const details = new FakeDetails();
        details.searchCapabilities = { ...details.searchCapabilities, box_sets: true };
        // The box set answer waits until a Related card holds focus, so its row lands above focus.
        let boxSet: Route | undefined;
        await tv.page.route("**/api/v2/catalog/items/movie%3Am0001/box-set?**", route => { boxSet = route; });
        await start(tv, details, true);
        await tv.page.locator(MOVIE).first().click();
        const related = tv.page.locator('[data-detail-section="related"] [data-focus]').first();
        await related.waitFor();
        await tv.page.evaluate(() => document.fonts.ready);
        await tv.jump(500);
        for (let step = 0; step < 8 && await tv.page.locator('[data-detail-section="related"] :focus').count() === 0; step++) { await tv.remote(40); await tv.jump(500); }
        const key = await tv.focused();
        assert.ok(await tv.page.locator('[data-detail-section="related"] :focus').count() > 0, "Down reaches Related");
        await afterPaint(tv);
        const before = await focusedTop(tv);
        assert.equal(await tv.page.locator(".box-set-row").count(), 0, "no box set row before its answer");
        await tv.eventually(async () => boxSet !== undefined, "box set read sent");
        await boxSet!.fulfill({ json: { box_set: BOX_SET } });
        await tv.page.locator(".box-set-row").waitFor();
        await afterPaint(tv);
        assert.equal(await tv.focused(), key, "focus stays on the same Related card");
        const after = await focusedTop(tv);
        assert.ok(before !== null && after !== null && Math.abs(after - before) <= 1, `focused card top moved from ${before} to ${after}`);
        await tv.jump(500);
        await afterPaint(tv);
        const settled = await focusedTop(tv);
        assert.ok(before !== null && settled !== null && Math.abs(settled - before) <= 1, `focused card top settled at ${settled}, was ${before}`);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("focused Details Play and cast cards draw no drop shadow in Performance Mode and keep it by default", async () => {
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            await start(tv, new FakeDetails(), on);
            await tv.page.locator(MOVIE).first().click();
            const play = tv.page.locator(".details-editorial .details-play").first();
            const person = tv.page.locator(".details-people .details-person").first();
            await play.waitFor();
            await person.waitFor();
            await tv.jump(500);
            const shadows: string[] = [];
            for (const [target, art] of [[play, play], [person, person.locator(".browse-art").first()]] as const) {
                await target.focus();
                await tv.jump(500);
                await afterPaint(tv);
                shadows.push(await art.evaluate(node => getComputedStyle(node).boxShadow));
            }
            for (const [index, name] of ["Play", "cast card"].entries()) {
                if (on) assert.equal(shadows[index], "none", `${name} shadow in Performance Mode`);
                else assert.notEqual(shadows[index], "none", `${name} shadow by default`);
            }
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});
