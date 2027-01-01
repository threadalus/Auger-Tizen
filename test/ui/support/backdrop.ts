import assert from "node:assert/strict";
import type { Page, Route } from "playwright";

export const picture = { contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="teal"/></svg>' };

/** Hold real image responses so the second selection can finish before the first. */
export async function checkBackdrop(page: Page, choose: (id: string) => Promise<void>, shown: () => Promise<string | undefined>) {
    const requests: string[] = [];
    const held = new Map<string, Route>();
    await page.route("**/art/party-*.svg", async route => {
        const id = route.request().url().split("party-")[1]!.split(".")[0]!;
        requests.push(id);
        if (id === "bad" || (id === "retry" && requests.filter(other => other === id).length === 1)) await route.fulfill({ status: 404 });
        else if (id === "old" || id === "new") held.set(id, route);
        else await route.fulfill(picture);
    });
    const waitFor = async (check: () => Promise<boolean>, what: string) => {
        const deadline = performance.now() + 5000;
        while (!(await check())) {
            assert.ok(performance.now() < deadline, `${what}, showing ${await shown()}, requested ${requests}`);
            await page.evaluate(() => undefined);
        }
    };
    await choose("first");
    await waitFor(async () => await shown() === "first", "first image");
    for (const id of ["old", "new"]) {
        await choose(id);
        await waitFor(async () => held.has(id), "request for " + id);
        assert.equal(await shown(), "first", "keep the last picture until its replacement is ready");
    }
    await held.get("new")!.fulfill(picture);
    await waitFor(async () => await shown() === "new", "newest image");
    const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("party-old.svg"));
    await held.get("old")!.fulfill(picture);
    await finished;
    await page.clock.runFor(100);
    assert.equal(await shown(), "new", "late image cannot replace the newer one");
    await choose("bad");
    await waitFor(async () => requests.includes("bad") && await shown() === undefined, "failed image clears stale art");
    for (let draw = 0; draw < 5; draw++) { await choose("bad"); await page.clock.runFor(1000); }
    assert.equal(requests.filter(id => id === "bad").length, 2, "a broken picture is asked for once more, not on every draw");
    await choose("retry");
    await waitFor(async () => requests.includes("retry"), "first try");
    await waitFor(async () => { await choose("retry"); return await shown() === "retry"; }, "the same picture loads after one failure");
    assert.equal(requests.filter(id => id === "retry").length, 2, "a picture that loaded is not asked for again");
    await choose("last");
    await waitFor(async () => await shown() === "last", "recovered image");
    await choose("missing");
    await waitFor(async () => await shown() === undefined, "no image clears stale art");
    // A failed picture is asked for once more, so its two requests count as one here.
    assert.deepEqual(requests.filter((id, index) => id !== requests[index - 1]), ["first", "old", "new", "bad", "retry", "last"]);
}
