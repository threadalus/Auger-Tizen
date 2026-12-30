import assert from "node:assert/strict";
import { after } from "node:test";
import type { Locator } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { DECLINED_KEY, LATEST_RELEASE_URL } from "../../src/updateCheck.ts";
import { afterPaint, homeDetailsRead, openTv, suiteBrowser, type Tv } from "./support/tv.ts";
import { partitionTests } from "./support/uiShards.ts";

const test = partitionTests(import.meta.filename);
const browser = suiteBrowser();
after(async () => { await browser.close(); });

const BACK = 10009;
const LEFT = 37;
const RIGHT = 39;
const ENTER = 13;
const PLAY = 415;

interface Update { readonly tv: Tv; readonly reads: () => number; readonly launch: () => Promise<void> }

/** Signed in on a remembered profile, then launched as 1.23.0 with 1.24.0 out for a day. */
function updateTest(name: string, storeOpens: boolean, body: (update: Update) => Promise<void>): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "application" });
        const catalog = new FakeCatalog();
        catalog.fileIds.set("movie:m0001", "42");
        tv.fake.catalog = catalog;
        new FakePlayback(tv.fake).items.set("movie:m0001", ["42"]);
        let reads = 0;
        const now = await tv.page.evaluate(() => Date.now());
        await tv.page.route(LATEST_RELEASE_URL, async (route) => {
            reads++;
            await route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: JSON.stringify({ tag_name: "v1.24.0", published_at: new Date(now - 86_400_000).toISOString() }) });
        });
        const home = async (): Promise<void> => { await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor(); };
        try {
            await tv.page.fill("#signin-address", "silo.example.test");
            await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
            await tv.page.locator('[data-screen="code"]').waitFor();
            const code = [...tv.fake.devices.keys()].pop();
            assert.ok(code !== undefined);
            tv.fake.approve(code);
            await tv.jump(5000);
            await tv.page.locator('[data-focus="profile:p-owner"]').click();
            await tv.page.locator('[data-focus="remember"]').click();
            await home();
            await homeDetailsRead(tv);
            assert.equal(reads, 0, "a TV that cannot open other apps never asks GitHub");
            await tv.page.evaluate(opens => window.appHarness.updatesFrom(opens), storeOpens);
            await body({ tv, reads: () => reads, launch: async () => { await tv.page.evaluate(() => window.appHarness.mount()); await home(); } });
            assert.deepEqual(tv.console, []);
        } finally {
            await tv.page.context().close();
        }
    });
}

/** The notice, once Home has finished loading behind it: a Home repaint that takes focus mid-press ends the press. */
async function offered(tv: Tv): Promise<Locator> {
    const dialog = tv.page.getByRole("dialog", { name: "Update Available" });
    await dialog.waitFor();
    await tv.eventually(() => Promise.resolve(tv.pendingReplies === 0), "Home's reads");
    await afterPaint(tv);
    return dialog;
}

updateTest("Update opens TV-Store, and an update left there is offered again next launch", true, async ({ tv, reads, launch }) => {
    await launch();
    const dialog = await offered(tv);
    assert.equal(await dialog.locator("p").textContent(), "Auger 1.24.0 is available. You have 1.23.0.");
    assert.equal(await tv.focused(), "update");
    await tv.remote(RIGHT);
    assert.equal(await tv.focused(), "update-later");
    await tv.remote(LEFT);
    await tv.remote(ENTER);
    await dialog.waitFor({ state: "detached" });
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 1);
    assert.equal(await tv.page.evaluate(() => document.activeElement?.closest('[data-view="home"]') !== null), true, "focus returns to Home");
    assert.equal(await tv.page.evaluate(key => window.appHarness.storage.getItem(key), DECLINED_KEY), null);
    assert.equal(reads(), 1);
    await launch();
    await dialog.waitFor();
    assert.equal(reads(), 2);
});

updateTest("Not Now and Back both keep that version quiet", true, async ({ tv, reads, launch }) => {
    const dialog = tv.page.getByRole("dialog", { name: "Update Available" });
    for (const decline of [async () => { await tv.remote(RIGHT); await tv.remote(ENTER); }, () => tv.remote(BACK)]) {
        await tv.page.evaluate(key => window.appHarness.storage.removeItem(key), DECLINED_KEY);
        await launch();
        await offered(tv);
        await decline();
        await dialog.waitFor({ state: "detached" });
        assert.match(await tv.page.evaluate(key => window.appHarness.storage.getItem(key), DECLINED_KEY) ?? "", /^1\.24\.0 \d+$/);
        const before = reads();
        await launch();
        await tv.eventually(() => Promise.resolve(reads() === before + 1), "the next launch's check");
        await homeDetailsRead(tv);
        assert.equal(await dialog.count(), 0);
    }
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 0);
});

updateTest("without TV-Store, Update explains the other ways", false, async ({ tv, launch }) => {
    await launch();
    const dialog = await offered(tv);
    await tv.remote(ENTER);
    await dialog.getByRole("button", { name: "Done", exact: true }).waitFor();
    assert.match(await dialog.locator("p").textContent() ?? "", /the same way you installed it, such as with Apps2Samsung/);
    assert.equal(await dialog.getByRole("button").count(), 1);
    assert.equal(await tv.focused(), "update-later");
    for (const key of [LEFT, RIGHT]) { await tv.remote(key); assert.equal(await tv.focused(), "update-later"); }
    await tv.remote(ENTER);
    await dialog.waitFor({ state: "detached" });
});

updateTest("the check waits for Home to load", true, async ({ tv, reads }) => {
    const sections = tv.fake.hold("/home/sections");
    const before = tv.fake.requests.length;
    await tv.page.evaluate(() => window.appHarness.mount());
    await tv.eventually(() => Promise.resolve(tv.fake.requests.slice(before).some(request => request.path.startsWith("/home/sections"))), "Home's read");
    await afterPaint(tv);
    assert.equal(reads(), 0);
    sections.release();
    await offered(tv);
    assert.equal(reads(), 1);
});

for (const [where, leave] of [
    ["playback", async (tv: Tv) => {
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().focus();
        await tv.remote(PLAY);
        await tv.page.locator('[data-screen="player"]').waitFor();
    }],
    ["Settings", async (tv: Tv) => {
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('[data-focus="settings"]').click();
        await tv.page.locator('[data-focus="playback"]').waitFor();
    }],
    ["the exit question", async (tv: Tv) => {
        // The first Back moves from Home's rows to the top bar.
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.getByRole("dialog", { name: "Exit Auger?" }).waitFor();
    }],
    ["a card menu", async (tv: Tv) => {
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().focus();
        await tv.down(ENTER);
        await tv.jump(650);
        await tv.up(ENTER);
        await tv.page.getByRole("menu").waitFor();
    }],
    ["a title page", async (tv: Tv) => {
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().click();
        await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    }],
] as const) {
    updateTest(`a check that lands during ${where} shows nothing`, true, async ({ tv, launch }) => {
        let answer = (): void => undefined;
        const held = new Promise<void>(resolve => { answer = resolve; });
        await tv.page.route(LATEST_RELEASE_URL, async (route) => { await held; await route.fallback(); });
        await launch();
        await leave(tv);
        const landed = tv.page.waitForResponse(LATEST_RELEASE_URL);
        answer();
        await (await landed).finished();
        await afterPaint(tv);
        assert.equal(await tv.page.getByRole("dialog", { name: "Update Available" }).count(), 0);
    });
}
