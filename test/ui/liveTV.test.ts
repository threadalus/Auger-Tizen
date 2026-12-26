import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { signIn } from "./support/accounts.ts";
import { launchBrowser, openTv, type Tv } from "./support/tv.ts";

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

const probe = "/tv/capabilities";
const tab = '[data-focus="live"]';
const available = fixture("tv_capabilities_available");
const paths = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/tv/")).map(request => request.path);

async function open() {
    const tv = await openTv(browser, { packaged: true });
    tv.fake.catalog = new FakeCatalog();
    const playback = new FakePlayback(tv.fake);
    return { tv, playback };
}

async function visibility(tv: Tv, hidden: boolean) {
    await tv.page.evaluate(value => {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
}

test("Live waits for Profile permission, survives a failed probe, and disappears on revocation", async () => {
    const { tv } = await open();
    try {
        const wait = tv.fake.hold(probe);
        tv.fake.script(probe, { status: 200, body: available }, problem(404, "not_found", "private"), { status: 200, body: { ...available, allowed: false } });
        await signIn(tv);
        assert.equal(await tv.page.locator(tab).count(), 0);
        assert.deepEqual(paths(tv), [probe]);
        assert.equal(tv.fake.requests.find(r => r.path === probe)?.headers["x-profile-id"], "p-owner");
        wait.release();
        await tv.page.locator(tab).waitFor();
        await tv.page.locator('[data-focus="calendar"]').focus();
        await tv.remote(39);
        assert.equal(await tv.focused(), "live");
        assert.deepEqual(paths(tv), [probe]);
        await visibility(tv, false);
        await tv.eventually(async () => paths(tv).length === 2 && !tv.pendingReplies, "recheck");
        assert.equal(await tv.page.locator(tab).count(), 1);
        await visibility(tv, false);
        await tv.eventually(async () => await tv.page.locator(tab).count() === 0, "permission revoked");
        assert.deepEqual(paths(tv), [probe, probe, probe]);
        assert.equal(await tv.focused(), "home");
    } finally { await tv.page.context().close(); }
});
