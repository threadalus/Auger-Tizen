import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Locator } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { DECLINED_KEY, LATEST_RELEASE_URL } from "../../src/updateCheck.ts";
import { packUpdate } from "../../scripts/pack-update.ts";
import { signUpdate } from "../../scripts/sign-update.ts";
import { updateUrl } from "../../src/appUpdate.ts";
import { UPDATE_PUBLIC_KEY } from "../../src/updateKey.ts";
import { ageEngine } from "./support/ageEngine.ts";
import { afterPaint, harnessBundle, homeDetailsRead, openTv, suiteBrowser, type Tv } from "./support/tv.ts";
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

/** The card keeps one width in the middle of the screen, with its buttons 16px apart in the middle of it. */
async function assertCard(dialog: Locator, buttons: 1 | 2): Promise<void> {
    const seen = await dialog.evaluate(node => {
        // offsetWidth leaves out the focused button's scale; the middle of a box does not move with it.
        const box = (each: HTMLElement): { middle: number; width: number } => { const { left, right } = each.getBoundingClientRect(); return { middle: Math.round((left + right) / 2), width: each.offsetWidth }; };
        const panel = node.querySelector<HTMLElement>(".confirm-dialog");
        const title = getComputedStyle(node.querySelector("h1")!);
        return { title: [title.textAlign, title.lineHeight], panel: panel === null ? null : box(panel), buttons: [...node.querySelectorAll("button")].map(box) };
    });
    assert.deepEqual(seen, { title: ["center", "46px"], panel: { middle: 960, width: 696 }, buttons: (buttons === 1 ? [960] : [822, 1098]).map(middle => ({ middle, width: 260 })) });
}

updateTest("Update opens TV-Store, and an update left there is offered again next launch", true, async ({ tv, reads, launch }) => {
    await launch();
    const dialog = await offered(tv);
    assert.equal(await dialog.locator("p").textContent(), "Auger 1.24.0 is available. You have 1.23.0.");
    await assertCard(dialog, 2);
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
    await offered(tv);
    await tv.remote(ENTER);
    const dialog = tv.page.getByRole("dialog", { name: "Couldn’t Open TV-Store" });
    await dialog.getByRole("button", { name: "Done", exact: true }).waitFor();
    await assertCard(dialog, 1);
    assert.match(await dialog.locator("p").textContent() ?? "", /the same way you installed it, such as with Apps2Samsung/);
    assert.equal(await dialog.getByRole("button").count(), 1);
    assert.equal(await tv.focused(), "update-later");
    for (const key of [LEFT, RIGHT]) { await tv.remote(key); assert.equal(await tv.focused(), "update-later"); }
    await tv.remote(ENTER);
    await dialog.waitFor({ state: "detached" });
    assert.match(await tv.page.evaluate(key => window.appHarness.storage.getItem(key), DECLINED_KEY) ?? "", /^1\.24\.0 \d+$/);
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

/** Settings' Support & About, with its update row focused. */
async function updateRow(tv: Tv): Promise<Locator> {
    await tv.page.locator('[data-focus="profiles"]').click();
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator('[data-focus="supportAbout"]').click();
    const row = tv.page.locator('[data-focus="check-updates"]');
    await row.waitFor();
    await tv.eventually(() => Promise.resolve(tv.pendingReplies === 0), "Settings' reads");
    await afterPaint(tv);
    await row.focus();
    return row;
}

updateTest("Check for Updates offers a release that was turned down, however new", true, async ({ tv, launch }) => {
    await launch();
    await offered(tv);
    await tv.remote(BACK);
    const row = await updateRow(tv);
    assert.equal(await row.textContent(), "Check for Updates");
    // Too new for the launch notice.
    const published = new Date(await tv.page.evaluate(() => Date.now()) - 3_600_000).toISOString();
    let asked = 0;
    await tv.page.route(LATEST_RELEASE_URL, route => { asked++; return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: JSON.stringify({ tag_name: "v1.24.0", published_at: published }) }); });
    for (const leave of [BACK, ENTER]) {
        const before = asked;
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Update Available" });
        await dialog.waitFor();
        assert.equal(asked, before + 1);
        assert.equal(await tv.focused(), "update");
        await tv.remote(leave);
        await dialog.waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "check-updates", "focus returns to the row");
    }
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 1);
});

updateTest("Check for Updates says when there is nothing newer and when it could not check", true, async ({ tv, launch }) => {
    await launch();
    await offered(tv);
    await tv.remote(BACK);
    const row = await updateRow(tv);
    let asked = 0;
    for (const [tag, says] of [["v1.23.0", "Up to Date"], ["nightly", "Couldn’t Check"]] as const) {
        let answer = (): void => undefined;
        const held = new Promise<void>(resolve => { answer = resolve; });
        await tv.page.route(LATEST_RELEASE_URL, async route => {
            asked++;
            await held;
            await route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: JSON.stringify({ tag_name: tag }) });
        });
        const before = asked;
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await row.textContent() === "Check for UpdatesChecking…", "the check starting");
        await tv.page.keyboard.press("Enter");
        answer();
        await tv.eventually(async () => await row.textContent() === `Check for Updates${says}`, says);
        assert.equal(asked, before + 1, "a second press while checking asks nothing");
        assert.equal(await tv.focused(), "check-updates");
    }
    assert.equal(await tv.page.getByRole("dialog", { name: "Update Available" }).count(), 0);
});

for (const [where, leave] of [
    ["Settings has closed", async (tv: Tv) => {
        const stopped = tv.page.waitForEvent("requestfailed", request => request.url() === LATEST_RELEASE_URL);
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
        await stopped;
    }],
    ["another category is open", async (tv: Tv) => { await tv.page.locator('[data-focus="playback"]').click(); }],
    ["a Settings dialog is open", async (tv: Tv) => {
        await tv.page.locator('[data-focus="privacy"]').click();
        await tv.page.locator('[data-view="settings:privacy"]').waitFor();
    }],
    ["Auger is hidden", async (tv: Tv) => { await tv.page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); }); }],
] as const) {
    updateTest(`a check asked for in Settings shows nothing once ${where}`, true, async ({ tv, launch }) => {
        await launch();
        await offered(tv);
        await tv.remote(BACK);
        const row = await updateRow(tv);
        let answer = (): void => undefined;
        const held = new Promise<void>(resolve => { answer = resolve; });
        await tv.page.route(LATEST_RELEASE_URL, async route => { await held; await route.fallback().catch(() => undefined); });
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await row.textContent() === "Check for UpdatesChecking…", "the check starting");
        await leave(tv);
        const landed = where === "Settings has closed" ? undefined : tv.page.waitForResponse(LATEST_RELEASE_URL);
        answer();
        await (await landed)?.finished();
        await afterPaint(tv);
        assert.equal(await tv.page.getByRole("dialog", { name: "Update Available" }).count(), 0);
    });
}

/** The notice with an in-place install under way. */
async function installing(tv: Tv, launch: () => Promise<void>): Promise<Locator> {
    await tv.page.evaluate(() => window.appHarness.updatesFrom(true, true));
    await launch();
    await offered(tv);
    await tv.remote(ENTER);
    const dialog = tv.page.getByRole("dialog", { name: "Updating Auger" });
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.install !== undefined), "the install");
    assert.equal(await tv.page.evaluate(() => window.appHarness.install?.version), "1.24.0");
    return dialog;
}
const finish = (tv: Tv, result: "ready" | "unavailable" | "failed"): Promise<void> => tv.page.evaluate(result => window.appHarness.install?.finish(result), result);

updateTest("Update downloads in place, shows how far it is, and restarts", true, async ({ tv, launch }) => {
    const dialog = await installing(tv, launch);
    const text = dialog.locator("p");
    assert.equal(await text.textContent(), "Downloading Auger 1.24.0…");
    assert.equal(await dialog.getByRole("button").count(), 1);
    assert.equal(await dialog.getByRole("button").textContent(), "Cancel");
    assert.equal(await tv.focused(), "update-later");
    await assertCard(dialog, 1);
    const bar = dialog.getByRole("progressbar", { name: "Download" });
    assert.equal(await bar.getAttribute("aria-valuenow"), "0");
    await text.evaluate(node => { new MutationObserver(changes => { node.dataset.writes = String(Number(node.dataset.writes ?? 0) + changes.length); }).observe(node, { childList: true }); });
    for (const [share, percent, shown] of [[0.456, "45", "Downloading Auger 1.24.0…"], [0.7, "70", "Downloading Auger 1.24.0…"], [1, "100", "Installing Auger 1.24.0…"]] as const) {
        await tv.page.evaluate(share => window.appHarness.install?.progress(share), share);
        assert.equal(await text.textContent(), shown);
        assert.equal(await bar.getAttribute("aria-valuenow"), percent);
        await tv.eventually(() => bar.evaluate((node, share) => Math.abs((node.firstElementChild?.getBoundingClientRect().width ?? 0) - 600 * share) < 1, share), `the bar at ${percent}%`);
    }
    const fill = bar.locator("div");
    const slide = (): Promise<string> => fill.evaluate(node => getComputedStyle(node).transitionDuration);
    assert.equal(await slide(), "0.2s");
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await slide(), "0s");
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });
    await tv.page.evaluate(() => { document.documentElement.dataset.performanceMode = ""; document.documentElement.dir = "rtl"; });
    assert.equal(await slide(), "0s");
    await tv.page.evaluate(() => window.appHarness.install?.progress(0.5));
    assert.deepEqual(await fill.evaluate(node => { const { left, right } = node.getBoundingClientRect(); return [left, right].map(Math.round); }), [960, 1260], "right to left fills from the right");
    await tv.page.evaluate(() => { delete document.documentElement.dataset.performanceMode; document.documentElement.dir = "ltr"; window.appHarness.install?.progress(1); });
    assert.equal(await text.getAttribute("data-writes"), "3", "a screen reader hears each step change, not every percent");
    assert.equal(await tv.page.evaluate(() => window.appHarness.restarts), 0);
    await finish(tv, "ready");
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.restarts === 1), "the restart");
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 0);
});

updateTest("Cancel and Back stop an update without turning it down", true, async ({ tv, launch }) => {
    for (const key of [ENTER, BACK]) {
        const dialog = await installing(tv, launch);
        await tv.remote(key);
        await dialog.waitFor({ state: "detached" });
        assert.equal(await tv.page.evaluate(() => window.appHarness.install?.signal.aborted), true);
        await finish(tv, "ready");
        await afterPaint(tv);
        assert.equal(await tv.page.evaluate(() => window.appHarness.restarts), 0, "a cancelled update never restarts Auger");
        assert.equal(await tv.page.evaluate(key => window.appHarness.storage.getItem(key), DECLINED_KEY), null);
    }
});

updateTest("a failed update says so and is offered again next launch", true, async ({ tv, launch }) => {
    await installing(tv, launch);
    await finish(tv, "failed");
    const dialog = tv.page.getByRole("dialog", { name: "Couldn’t Update Auger" });
    await dialog.getByRole("button", { name: "Done", exact: true }).waitFor();
    assert.equal(await dialog.locator("p").textContent(), "Try again in Settings, under Support & About.");
    assert.equal(await dialog.getByRole("progressbar").count(), 0);
    await assertCard(dialog, 1);
    assert.equal(await tv.focused(), "update-later");
    await tv.remote(ENTER);
    await dialog.waitFor({ state: "detached" });
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 0);
    await launch();
    await offered(tv);
});

updateTest("a release that needs a new package goes to TV-Store", true, async ({ tv, launch }) => {
    const dialog = await installing(tv, launch);
    await finish(tv, "unavailable");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await tv.page.evaluate(() => window.appHarness.storeRequests), 1);
});

const THROWS = { add: "throw new Error('broken update');", logs: "broken update" };
const BUILT: readonly { readonly what: string; readonly breaks?: { readonly add: string; readonly logs: string }; readonly older?: boolean }[] = [
    { what: "downloads an update, restarts into it and stays on it" },
    { what: "goes back to itself when an update throws while starting", breaks: THROWS },
    { what: "goes back to itself when an update could only show its startup error", breaks: { add: "Object.defineProperty(crypto, 'getRandomValues', { value: undefined });", logs: "Secure random generation is unavailable" } },
    { what: "on an older TV downloads its own bundle, restarts into it and stays on it", older: true },
    { what: "on an older TV goes back to itself when an update throws while starting", breaks: THROWS, older: true },
];
for (const { what, breaks, older = false } of BUILT) test(`the built package ${what}`, async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const testKey = publicKey.toString("base64");
    /** The built script as `version`, trusting this test's key. */
    const as = (version: string, script: string): string => {
        assert.ok(script.includes('"0.0.1"') && script.includes(UPDATE_PUBLIC_KEY));
        return script.replaceAll('"0.0.1"', `"${version}"`).replace(UPDATE_PUBLIC_KEY, testKey);
    };
    const packed = packUpdate();
    const main = older ? "js/main-legacy.js" : "js/main.js";
    const files = JSON.parse((older ? packed.legacy : gunzipSync(packed.bin)).toString("utf8")) as Record<string, string>;
    files[main] = (breaks?.add ?? "") + as("1.24.0", files[main] ?? "");
    const text = JSON.stringify(files);
    const bin = older ? Buffer.from(text) : gzipSync(text);
    const about = { bytes: bin.length, sha256: createHash("sha256").update(bin).digest("hex") };
    const payload = JSON.stringify({ ...JSON.parse(packed.payload) as object, version: "1.24.0", ...(older ? { legacy: about } : about) });
    const saved = new Map<string, string>();

    const tv = await openTv(browser, { packaged: true, prepare: async page => {
        if (older) await ageEngine(page);
        // The page restarts within the error it reports, which can lose Playwright's own event for it.
        await page.addInitScript(() => addEventListener("error", event => { if (event.message !== undefined) localStorage.setItem("test.error", event.message); }, true));
        await page.exposeFunction("saveFile", (path: string, text: string) => { saved.set(path, text); });
    } });
    try {
        tv.fake.catalog = new FakeCatalog();
        const now = await tv.page.evaluate(() => Date.now());
        const open = { "access-control-allow-origin": "*" };
        await tv.page.route(LATEST_RELEASE_URL, route => route.fulfill({ status: 200, headers: open, contentType: "application/json", body: JSON.stringify({ tag_name: "v1.24.0", published_at: new Date(now - 86_400_000).toISOString() }) }));
        await tv.page.route(updateUrl("1.24.0", "json"), route => route.fulfill({ status: 200, headers: open, body: signUpdate(payload, privateKey, testKey) }));
        await tv.page.route(updateUrl("1.24.0", older ? "legacy.bin" : "bin"), route => route.fulfill({ status: 200, headers: open, body: bin }));
        await tv.page.route(`**/tv/${main}`, route => route.fulfill({ status: 200, contentType: "application/javascript", body: as("1.23.0", readFileSync(new URL(`../../dist/wgt/${main}`, import.meta.url), "utf8")) }));
        const platform = await harnessBundle("platform");
        // A TV that can open other apps and has a private folder; what it writes is served back like a file.
        await tv.page.route("**/webapis.js", route => route.fulfill({ status: 200, contentType: "application/javascript", body: `${platform};
            tizen.ApplicationControl = tizen.ApplicationControlData = function () {};
            tizen.application.launchAppControl = function () {};
            tizen.application.getCurrentApplication = () => ({ exit() {}, appInfo: { version: "1.23.0", installDate: new Date(5) } });
            tizen.filesystem = {
                toURI: path => location.origin + "/tv/private/" + path,
                listDirectory: (path, done, failed) => failed(new Error("NotFound")),
                deleteDirectory: (path, recursive, done) => done(),
                openFile: path => { let text = ""; const decoder = new TextDecoder(); return { writeData: data => { text += decoder.decode(data, { stream: true }); }, close: () => { saveFile(path, text); } }; },
            };` }));
        await tv.page.route("**/tv/private/**", route => {
            const path = new URL(route.request().url()).pathname.slice("/tv/private/".length);
            return route.fulfill({ status: saved.has(path) ? 200 : 404, contentType: path.endsWith(".css") ? "text/css" : "application/javascript", body: saved.get(path) ?? "" });
        });
        await tv.page.reload();
        await tv.page.fill("#signin-address", "silo.example.test");
        await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
        await tv.page.locator('[data-screen="code"]').waitFor();
        tv.fake.approve([...tv.fake.devices.keys()].pop() ?? "");
        await tv.jump(5000);
        await tv.page.locator('[data-screen="notice"], [data-screen="profiles"]').first().waitFor();
        if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
        await tv.page.locator('[data-focus="profile:p-owner"]').click();
        await tv.page.locator('[data-focus="ask-every-launch"]').click();
        await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
        await homeDetailsRead(tv);
        await assertCard(await offered(tv), 2);

        const entry = (): Promise<string | null | undefined> => tv.page.evaluate((name: string) => document.querySelector('script[src$="' + name + '"]')?.getAttribute("src"), main);
        const marker = (key: string): Promise<string | null> => tv.page.evaluate(key => localStorage.getItem(key), key);
        assert.equal(await entry(), main);
        const loads: string[] = [];
        tv.page.on("request", request => { if (request.url().endsWith(`/${main}`)) loads.push(new URL(request.url()).pathname); });
        const packaged = `/tv/${main}`, update = `/tv/private/wgt-private/updates/1.24.0/${main}`;
        // Nothing may touch the page while it restarts, so only its requests say where it is.
        const arrived = tv.page.waitForRequest(request => new URL(request.url()).pathname === (breaks === undefined ? update : packaged));
        await tv.remote(ENTER);
        await arrived;
        await tv.page.locator('[data-view="change-account"]').waitFor();
        if (breaks !== undefined) {
            assert.deepEqual(loads, [update, packaged]);
            assert.equal(await entry(), main);
            assert.equal(await marker("auger.update.bad"), "1.24.0");
            assert.equal(await marker("auger.update.ready"), null);
            assert.match(await marker("test.error") ?? "", new RegExp(`${breaks.logs}$`));
            assert.deepEqual(tv.console.filter(line => line !== `pageerror: ${breaks.logs}`), []);
            return;
        }
        for (const visit of ["restart", "next launch"]) {
            await tv.page.locator('[data-view="change-account"]').waitFor();
            assert.deepEqual([...new Set(loads)], [update], visit);
            await tv.eventually(async () => await marker("auger.update.starting") === null, "the first screen settling the update");
            assert.equal(await marker("auger.update.ready"), `1.24.0 1.23.0@5${older ? " legacy" : ""}`);
            assert.equal(await tv.page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].some(font => font.status === "loaded"); }), true, "the packaged fonts still load");
            await tv.page.reload();
        }
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});
