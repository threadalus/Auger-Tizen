// Apple TV theme music on the Tizen client: the Settings › Appearance row, and the Details page that plays
// the title's theme, hands off to the video player and stops when the page goes away.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { THEME_MUSIC_ENABLED_KEY, THEME_MUSIC_LOOP_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { FakeThemes } from "../native/support/fakeThemes.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

interface Options { readonly enabled?: boolean; readonly loop?: boolean; readonly available?: boolean }

async function withTv(options: Options, body: (tv: Tv, fakes: { settings: FakeSettings; themes: FakeThemes }) => Promise<void>): Promise<void> {
    const tv = await openTv(browser, { app: "browse" });
    tv.fake.catalog = new FakeDetails();
    const settings = new FakeSettings(tv.fake);
    const themes = new FakeThemes(tv.fake);
    if (options.enabled === true) settings.profile().set(THEME_MUSIC_ENABLED_KEY, true);
    if (options.loop === true) settings.profile().set(THEME_MUSIC_LOOP_KEY, true);
    if (options.available === false) themes.available = false;
    try {
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => window.browseHarness.mount(true));
        await tv.page.locator('[data-view="home"]').waitFor();
        await body(tv, { settings, themes });
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

const events = (tv: Tv): Promise<string[]> => tv.page.evaluate(() => [...window.browseHarness.themeEvents]);
const openMovie = (tv: Tv) => tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').first().click();

async function openAppearance(tv: Tv, anchor = '[data-focus="title-art"]'): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="appearance"]').click();
    await tv.page.locator(anchor).waitFor();
}

test("Theme music cycles Off, Once and Loop in one Title Pages row and writes only this TV", async () => {
    await withTv({ loop: true }, async (tv, { settings }) => {
        settings.remainingRows = true;
        await openAppearance(tv);
        const row = tv.page.locator('[data-focus="theme-music"]');
        await row.focus();
        assert.equal(await tv.page.locator('[data-focus="theme-music-loop"]').count(), 0);
        assert.deepEqual(await row.locator(".settings-segments span").allTextContents(), ["Off", "Once", "Loop"]);
        assert.equal(await row.locator("[aria-current]").textContent(), "Off");
        assert.equal(await tv.page.locator(".settings-help-text").textContent(), "Play a show’s theme while viewing its page.");
        const headers = await tv.page.locator(".settings-section-header").allTextContents();
        assert.deepEqual(headers, ["HOME", "CARDS", "TITLE PAGES"]);
        assert.equal(tv.fake.paths().some(path => path.startsWith("PUT /settings/values/ui.theme_music")), false);
        const id = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(id);
        const device = settings.device("p-owner", id);
        for (const [key, mode, enabled, loop] of [[39, "Once", true, false], [39, "Loop", true, true], [37, "Once", true, false], [37, "Off", false, false]] as const) {
            await tv.remote(key);
            await tv.eventually(async () => device.get(THEME_MUSIC_ENABLED_KEY) === enabled && device.get(THEME_MUSIC_LOOP_KEY) === loop && tv.pendingReplies === 0, mode);
            assert.equal(await tv.focused(), "theme-music");
            assert.equal(await row.locator("[aria-current]").textContent(), mode);
            assert.equal(settings.profile().has(THEME_MUSIC_ENABLED_KEY), false);
            assert.equal(settings.profile().get(THEME_MUSIC_LOOP_KEY), true);
            await tv.remote(40);
            assert.equal(await tv.focused(), "advisory-age");
            await tv.remote(38);
            assert.equal(await tv.focused(), "theme-music");
        }
        assert.equal(tv.fake.paths().filter(path => path === "PUT /settings/values/ui.theme_music_enabled?scope=profile_device").length, 4);
        assert.equal(tv.fake.paths().filter(path => path === "PUT /settings/values/ui.theme_music_loop?scope=profile_device").length, 4);
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Theme Music" });
        await dialog.waitFor();
        assert.deepEqual(await dialog.getByRole("radio").allTextContents(), ["Off", "Once", "Loop"]);
        assert.equal(await dialog.getByRole("radio", { checked: true }).textContent(), "Off");
        await dialog.getByRole("radio", { name: "Loop", exact: true }).click();
        await tv.eventually(async () => device.get(THEME_MUSIC_ENABLED_KEY) === true && device.get(THEME_MUSIC_LOOP_KEY) === true && tv.pendingReplies === 0, "loop saved from picker");
        assert.equal(await tv.focused(), "theme-music");
        assert.equal(await row.locator("[aria-current]").textContent(), "Loop");
        await tv.page.keyboard.press("Enter");
        await dialog.waitFor();
        assert.equal(await dialog.getByRole("radio", { checked: true }).textContent(), "Loop");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "theme-music");
    });
});

for (const loop of [true, false]) test(`the saved ${loop ? "Loop" : "Once"} mode is a single focus stop`, async () => {
    await withTv({ enabled: true, loop }, async (tv, { settings }) => {
        settings.remainingRows = true;
        await openAppearance(tv);
        const row = tv.page.locator('[data-focus="theme-music"]');
        await row.focus();
        assert.equal(await row.locator("[aria-current]").textContent(), loop ? "Loop" : "Once");
        await tv.remote(40);
        assert.equal(await tv.focused(), "advisory-age");
        await tv.remote(38);
        assert.equal(await tv.focused(), "theme-music");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "appearance");
        assert.equal(tv.fake.paths().some(path => path.startsWith("PUT ")), false);
    });
});

test("a save in flight does not stop the D-pad", async () => {
    await withTv({ enabled: true }, async (tv, { settings }) => {
        settings.remainingRows = true;
        await openAppearance(tv);
        const held = tv.fake.hold("/settings/values/ui.theme_music_enabled", true);
        try {
            await tv.page.locator('[data-focus="theme-music"]').focus();
            await tv.remote(39);
            await tv.eventually(async () => tv.fake.requests.some(request => request.method === "PUT" && request.path.includes("ui.theme_music_enabled")), "save waiting");
            assert.equal(await tv.focused(), "theme-music");
            await tv.page.keyboard.press("ArrowDown");
            assert.notEqual(await tv.focused(), "theme-music", "rows ignore presses while saving, but focus still moves");
        } finally { held.release(); }
    });
});

test("opening Details plays the title's first theme; Back fades it out and releases the audio", async () => {
    await withTv({ enabled: true }, async (tv, { themes }) => {
        await openMovie(tv);
        await tv.eventually(async () => (await events(tv)).includes("play"), "theme plays");
        const log = await events(tv);
        assert.match(log[0] ?? "", /^grant https?:\/\/[^/]+\/api\/v2\/catalog\/items\/movie%3Aheat-1995\/themes\/7\/audio\?token=signed$/);
        assert.deepEqual(themes.grants.map(grant => [grant.owner, grant.theme]), [["movie:heat-1995", "7"]]);
        assert.ok(Array.isArray(themes.grants[0]?.body?.accepted_formats) || themes.grants[0]?.body === undefined, "accepted formats come from canPlayType");
        await tv.remote(10009);
        await tv.jump(1000);
        await tv.eventually(async () => (await events(tv)).at(-1) === "teardown", "theme released");
    });
});

test("a profile that has not opted in never asks the server for themes", async () => {
    await withTv({}, async (tv, { themes }) => {
        await openMovie(tv);
        await tv.page.locator('[data-focus="start-over"]').waitFor();
        await tv.jump(2000);
        assert.deepEqual(await events(tv), []);
        assert.equal(themes.capabilityReads, 0);
        assert.deepEqual(themes.grants, []);
    });
});

test("a server that does not report the capability stays silent", async () => {
    await withTv({ enabled: true, available: false }, async (tv, { themes }) => {
        await openMovie(tv);
        await tv.eventually(async () => themes.capabilityReads > 0, "capability asked");
        await tv.jump(2000);
        assert.deepEqual(await events(tv), []);
        assert.deepEqual(themes.grants, []);
    });
});

test("starting playback releases the theme audio before the player opens", async () => {
    await withTv({ enabled: true }, async tv => {
        await openMovie(tv);
        await tv.eventually(async () => (await events(tv)).includes("play"), "theme plays");
        await tv.page.locator('[data-focus="start-over"]').click();
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.length === 1), "player request");
        const log = await events(tv);
        assert.deepEqual(log.slice(-2), ["teardown", "player"], "audio is gone in the turn before AVPlay would open");
        assert.equal(log.filter(entry => entry === "teardown").length, 1);
        await tv.jump(2000);
        assert.deepEqual(await events(tv), log, "nothing starts again while the player is open");
    });
});

test("the app going to the background pauses the theme and coming back resumes it without a new grant", async () => {
    await withTv({ enabled: true }, async (tv, { themes }) => {
        await openMovie(tv);
        await tv.eventually(async () => (await events(tv)).includes("play"), "theme plays");
        const hide = (hidden: boolean): Promise<void> => tv.page.evaluate((value: boolean) => {
            Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
            document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
        await hide(true);
        await tv.jump(1000);
        await tv.eventually(async () => (await events(tv)).at(-1) === "pause", "theme paused");
        await hide(false);
        await tv.eventually(async () => (await events(tv)).at(-1) === "play", "theme resumes");
        assert.equal(themes.grants.length, 1);
    });
});
