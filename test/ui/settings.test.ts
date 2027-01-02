import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { decodeDiagnosticsReportHash, DIAGNOSTICS_RELAY_URL, DIAGNOSTICS_REPORT_URL } from "../../src/diagnostics.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { APP_LANGUAGE_KEY, AUDIO_KEY, AUDIOBOOK_SEEK_BACK_KEY, HDR_KEY, HIDDEN_KEY, LIVE_BUFFER_KEY, QUALITY_KEY, BITRATE_KEY, SEEK_BACK_KEY, SUBTITLE_LANGUAGE_KEY, SUBTITLE_MODE_KEY, SHOW_FORCED_KEY, SUBTITLE_SYNC_KEY } from "../../src/contracts/v2/settings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { assertPickerFits } from "./support/settingsPicker.ts";
import { assertSignOutDialog } from "./support/signOutDialog.ts";
import { assertDisabledRowsFullBrightness } from "./support/disabledRows.ts";
import { focusSettingsRow, holdSettingsRow } from "./support/settingsRowPress.ts";
import { afterPaint, suiteBrowser, openTv, pauseTvClock, readLive, trackReplyBodies, type Tv } from "./support/tv.ts";

const DOLBY_VISION_KEY = "player.dolby_vision_enabled";
const SEEK_CACHE_KEY = "player.seek_cache_enabled";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function setup(devicePlayback = false, accountRole?: string | null, allowAudiobooks = false, inventoryRevision?: 4 | 15 | 33) {
    const tv = await openTv(browser, { app: "browse", ...(process.env.SETTINGS_CAPTURE_DIR === undefined ? {} : { video: process.env.SETTINGS_CAPTURE_DIR }) });
    tv.fake.catalog = new FakeCatalog();
    const settings = new FakeSettings(tv.fake);
    settings.devicePlayback = devicePlayback;
    settings.revision = inventoryRevision ?? 24;
    if (accountRole !== undefined) tv.fake.accountRole = accountRole;
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in", "sign in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    if (inventoryRevision !== undefined) await tv.page.evaluate(() => { window.browseHarness.offerSwitchServer = true; });
    await tv.page.evaluate(allow => { window.browseHarness.allowAudiobooks = allow; window.browseHarness.mount(true); }, allowAudiobooks);
    await tv.page.locator('[data-view="home"]').waitFor();
    // Home reads title art and poster badges when it loads; let those settle before scripting settings replies.
    if (settings.revision >= 16) await tv.eventually(async () => ["keys=ui.title_art", "keys=ui.card_overlays"].every(key => tv.fake.requests.some(request => request.path.startsWith("/settings/values/effective?") && request.path.includes(key))), "Home settings reads");
    return { tv, settings };
}
/**
 * Call before Settings opens, then await the result before counting requests. Once its rows are ready, Settings still checks
 * capabilities a second time and then reads the app language where the Server offers one.
 */
async function trackSettingsReads(tv: Tv): Promise<() => Promise<void>> {
    const checks = (): number => tv.fake.paths().filter(path => path === "GET /settings/contract/capabilities").length;
    const before = checks();
    const read = await trackReplyBodies(tv, "/settings/contract/capabilities", 200);
    return async () => {
        await tv.eventually(async () => checks() >= before + 2 && await read() >= checks() - before, "Settings checked capabilities twice");
        await afterPaint(tv);
        await tv.eventually(async () => tv.pendingReplies === 0, "Settings and app language loaded");
    };
}

async function openSettings(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).count(), 1, "avatar menu exposes Settings");
    await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
}

for (const full of [true, false]) test(`Settings inventory on a ${full ? "fully featured" : "legacy"} server`, async () => {
    const { tv, settings } = await setup(full, undefined, true, full ? 33 : 4);
    const general = ["remember-profile", "paired-profile"];
    const pages = ["customize-rows:home", "customize-rows:12", "customize-rows:13", "customize-rows:14", "customize-rows:15"];
    const playback = ["quality", "bitrate"];
    const video = ["seek-back", "seek-forward", "audiobook-seek-back", "audiobook-seek-forward"];
    const subtitles = ["subtitle-language", "subtitle-mode", "subtitle-forced",
        "appearance-fontSize", "appearance-fontFamily", "appearance-fontColor", "appearance-textOpacity", "appearance-backgroundStyle", "appearance-backgroundOpacity",
        "appearance-backgroundColor", "appearance-textOutline", "appearance-position", "brightness-sdr", "brightness-hdr", "subtitle-device", "reset-appearance"];
    const expected = {
        general: [...general, ...full ? ["app-language", "metadata-language"] : [], "show-audiobooks", "experimental-watchParty", ...full ? ["not-interested"] : [], "performance-mode"],
        appearance: full ? [...pages, "poster-size", "poster-profile-default", "title-art", "title-art-all", "theme-music", "advisory-age", "spoiler-images", "spoiler-overviews"] : pages,
        playback: full ? [...playback, "buffering-mode", "learned-limit", "connection-speed", "audio", "next-episode", "skip-intros", "skip-recaps", "skip-credits", "still-watching", ...video, "hdr", "reset-playback"] : [...playback, "audio", "still-watching"],
        subtitles: full ? subtitles : [],
        accountServer: ["manage-servers"],
        supportAbout: ["send-diagnostics", "share-diagnostics", "auto-diagnostics", "clear-diagnostics", "privacy", "acknowledgements"],
    };
    try {
        if (full) {
            const device = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
            assert.ok(device);
            settings.device("p-owner", device).set(QUALITY_KEY, "auto");
            settings.device("p-owner", "client:tv").set("ui.card_presentation", { poster_size: "large", caption: "title_metadata" });
            settings.remainingRows = settings.recapRows = settings.bufferingRows = settings.hdrRows = settings.profileSubtitles = true;
            settings.subtitleBrightness = settings.subtitleSync = settings.homeOptionRows = true;
            tv.fake.script("/capabilities/not-interested", { status: 200, body: { state: "available", allowed: true } });
            tv.fake.script("/capabilities/metadata-ai", { status: 200, body: { revision: "test", allowed: true, state: "available", on_view: "button" } });
            tv.fake.script("/playback/capabilities", { status: 200, body: fixture("playback_capability_available") });
            tv.fake.script("/playback/connection", { status: 200, body: { connection: "remote", learned_limit: { kbps: 44000, observed_at: "2026-01-02T12:00:00Z", expires_at: "2026-01-09T12:00:00Z" } } });
        }
        const start = tv.fake.requests.length;
        const settled = await trackSettingsReads(tv);
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
        const keys = (selector: string) => tv.page.locator(selector).evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        assert.deepEqual(await keys(".settings-categories [data-focus]"), ["settings-profile", ...Object.keys(expected), "settings-signout"]);
        await settled();
        const requests = tv.fake.requests.length;
        const actual: Record<string, (string | null)[]> = {};
        for (const category of Object.keys(expected)) {
            if (category !== "general") await tv.remote(40);
            assert.equal(await tv.focused(), category);
            actual[category] = await keys(".settings-pane [data-focus]");
            if (full && process.env.SETTINGS_CAPTURE_DIR) {
                await tv.jump(300);
                await tv.page.screenshot({ path: `${process.env.SETTINGS_CAPTURE_DIR}/${category}.png` });
            }
            const enabled = await keys('.settings-pane [data-focus]:not([aria-disabled="true"])');
            if (enabled.length === 0) continue;
            await tv.remote(39);
            for (const [index, key] of enabled.entries()) {
                if (index > 0) await tv.remote(40);
                assert.equal(await tv.focused(), key, `${category} row ${index}`);
            }
            if (full || category !== "playback") {
                await tv.remote(37);
                assert.equal(await tv.focused(), category);
                await tv.page.keyboard.press("Enter");
                assert.equal(await tv.focused(), enabled[0]);
            }
            await tv.remote(10009);
            assert.equal(await tv.focused(), category);
        }
        assert.deepEqual(actual, expected);
        assert.equal(tv.fake.requests.length, requests);
        assert.deepEqual(tv.fake.requests.slice(start).filter(r => r.method !== "GET"), []);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("returning to Appearance updates Show Advisory Age in place and keeps the last answer on failure", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const key = "catalog.show_advisory_age";
    const path = `/settings/values/effective?keys=${key}`;
    const reads = () => tv.fake.requests.filter(r => r.path === path).length;
    const foreground = async () => {
        await tv.page.evaluate(() => {
            for (const hidden of [true, false]) {
                Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
                document.dispatchEvent(new Event("visibilitychange"));
            }
        });
        await afterPaint(tv);
        await tv.eventually(async () => !tv.pendingReplies, "foreground reads settled");
        await afterPaint(tv);
    };
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await settled();
        await foreground();
        assert.equal(reads(), 0, "General does not refresh Show Advisory Age");
        await tv.page.locator('[data-focus="appearance"]').click();
        const advisory = tv.page.locator('[data-focus="advisory-age"]');
        await advisory.focus();
        const pane = tv.page.locator(".settings-pane");
        const top = await pane.evaluate(el => { el.scrollTop = 237; return el.scrollTop; });
        assert.equal(top, 237);
        const focused = await advisory.elementHandle();
        assert.equal(await advisory.getAttribute("aria-checked"), "false");
        settings.profile().set(key, true);
        await foreground();
        assert.equal(reads(), 1);
        assert.equal(await advisory.getAttribute("aria-checked"), "true");
        assert.equal(await focused.evaluate(el => el === document.activeElement), true);
        assert.equal(await pane.evaluate(el => el.scrollTop), top);

        tv.fake.script(path, problem(500, "internal", "Unavailable"));
        await foreground();
        assert.equal(reads(), 2);
        assert.equal(await advisory.getAttribute("aria-checked"), "true");
        assert.equal(await focused.evaluate(el => el === document.activeElement), true);
        assert.equal(await pane.evaluate(el => el.scrollTop), top);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => settings.profile().get(key) === false, "select toggles the refreshed value");
        assert.equal(tv.fake.requests.filter(r => r.method === "PUT" && r.path.includes(key)).length, 1);
    } finally { await tv.page.context().close(); }
});

test("Appearance keeps the Title Pages heading and Show Advisory Age help on a server without title art", async () => {
    const { tv, settings } = await setup(false, undefined, true, 15);
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        await tv.page.locator('[data-focus="advisory-age"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="title-art"]').count(), 0);
        const order = await tv.page.locator('.settings-pane .settings-section-header, [data-focus="advisory-age"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus") ?? node.textContent));
        assert.equal(order[order.indexOf("advisory-age") - 1], "TITLE PAGES");
        assert.equal(await helpFor(tv, "advisory-age"), "Suggested viewer ages. Doesn’t restrict playback.");
    } finally { await tv.page.context().close(); }
});

// TVSettingsView.swift:514-517 (silo-apple 449ba47): a server with a name of its own shows its address on a second row (#773).
test("Account & Server adds Address under a server's own name (#773)", async () => {
    const { tv } = await setup();
    try {
        await tv.page.evaluate(() => window.browseHarness.seedServerName("Living room library"));
        await openSettings(tv);
        await tv.page.locator('[data-focus="accountServer"]').click();
        await tv.page.locator(".settings-info-row").first().waitFor();
        const rows = await tv.page.locator(".settings-info-row").evaluateAll(nodes => nodes.map(row => [row.firstElementChild?.textContent, row.querySelector(".settings-row-value")?.textContent]));
        assert.deepEqual(rows.slice(0, 2), [["Server", "Living room library"], ["Address", "https://silo.example.test"]]);
    } finally { await tv.page.context().close(); }
});

// Tizen-only owner setting (docs/parity-decisions.md): the browse harness keeps no store for it, so only the live root attribute is checked.
test("General ends with a PERFORMANCE row that is Off by default and turns Performance Mode on in place", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const row = tv.page.getByRole("switch", { name: "Performance Mode", exact: true });
        assert.equal(await row.getAttribute("aria-checked"), "false");
        await row.focus();
        assert.equal(await row.locator(".settings-switch").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0.26)");
        assert.equal(await tv.page.evaluate(() => document.documentElement.hasAttribute("data-performance-mode")), false);
        await row.click();
        assert.equal(await row.getAttribute("aria-checked"), "true");
        assert.equal(await row.locator(".settings-switch").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(48, 209, 88)");
        assert.equal(await tv.focused(), "performance-mode", "focus stays on the toggled row");
        assert.equal(await tv.page.evaluate(() => document.documentElement.hasAttribute("data-performance-mode")), true);
        const headers = await tv.page.locator(".settings-pane .settings-section-header").allTextContents();
        assert.equal(headers.at(-1), "PERFORMANCE");
        await row.click();
        assert.equal(await row.getAttribute("aria-checked"), "false");
        assert.equal(await tv.page.evaluate(() => document.documentElement.hasAttribute("data-performance-mode")), false);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Settings rail paints the six filled category symbols", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.keyboard.press("ArrowRight");
        await tv.jump(300);
        for (const [key, width, height] of [["general", 22, 22], ["playback", 16, 18], ["subtitles", 22, 20], ["appearance", 28, 18], ["accountServer", 28, 18], ["supportAbout", 21, 21]] as const) {
            const icon = tv.page.locator(`[data-focus="${key}"] .settings-category-icon svg`);
            const encoded = (await icon.locator("..").screenshot()).toString("base64");
            const ink = await tv.page.evaluate(async data => {
                const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
                const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
                const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
                const pixels = context.getImageData(0, 0, image.width, image.height).data;
                let left = image.width, right = -1, top = image.height, bottom = -1;
                for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
                    if ((pixels[(y * image.width + x) * 4] ?? 0) <= 150) continue;
                    left = Math.min(left, x); right = Math.max(right, x);
                    top = Math.min(top, y); bottom = Math.max(bottom, y);
                }
                return { width: right - left + 1, height: bottom - top + 1 };
            }, encoded);
            assert.ok(Math.abs(ink.width - width) <= 1 && Math.abs(ink.height - height) <= 1, `${key}: painted ${ink.width}×${ink.height}, expected approximately ${width}×${height}`);
            assert.equal(await icon.locator('path[fill="currentColor"]').count(), 1);
        }
        assert.equal(await tv.page.locator('.settings-category-icon').first().evaluate(node => getComputedStyle(node).width), "32px");
    } finally { await tv.page.context().close(); }
});

test("Settings rail subtitles stay regular and muted through focus changes", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const subtitle = tv.page.locator('[data-focus="general"] .settings-category-detail');
        const appearance = () => subtitle.evaluate(node => {
            const style = getComputedStyle(node);
            return { weight: style.fontWeight, size: style.fontSize, opacity: style.opacity, color: style.color };
        });
        assert.deepEqual(await appearance(), { weight: "400", size: "15.0118px", opacity: "0.62", color: "rgb(6, 6, 8)" });
        await tv.page.keyboard.press("ArrowRight");
        assert.deepEqual(await appearance(), { weight: "400", size: "15.0118px", opacity: "0.62", color: "rgb(244, 244, 247)" });
        await tv.remote(10009);
        assert.deepEqual(await appearance(), { weight: "400", size: "15.0118px", opacity: "0.62", color: "rgb(6, 6, 8)" });
    } finally { await tv.page.context().close(); }
});

test("Settings uses drawn semibold chevrons for profile and navigation rows and step arrows for choices", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        for (const [key, height, opacity] of [["settings-profile", "17px", "0.5"], ["paired-profile", "17px", "0.5"]]) {
            const chevron = tv.page.locator(`[data-focus="${key}"] .settings-chevron`);
            assert.deepEqual(await chevron.evaluate(node => ({ tag: node.tagName, height: getComputedStyle(node).height, opacity: getComputedStyle(node).opacity, hidden: node.getAttribute("aria-hidden"), text: node.textContent })),
                { tag: "svg", height, opacity, hidden: "true", text: "" });
        }
        assert.equal(await tv.page.locator('[data-focus="remember-profile"] .settings-chevron').count(), 0);
        const arrows = tv.page.locator('[data-focus="remember-profile"] .settings-step-arrow');
        assert.equal(await arrows.count(), 2);
        assert.deepEqual(await arrows.first().evaluate(node => ({ tag: node.tagName, height: getComputedStyle(node).height, hidden: node.getAttribute("aria-hidden"), text: node.textContent })),
            { tag: "svg", height: "17px", hidden: "true", text: "" });
    } finally { await tv.page.context().close(); }
});

test("Settings aligns Sign Out with Apple's category icon and text columns", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.keyboard.press("ArrowRight");
        await tv.jump(300);
        const columns = await tv.page.evaluate(() => {
            const category = document.querySelector('[data-focus="supportAbout"]')!;
            const signout = document.querySelector('[data-focus="settings-signout"]')!;
            const text = [...signout.childNodes].find(node => node.nodeType === Node.TEXT_NODE)!;
            const range = document.createRange(); range.selectNodeContents(text);
            return {
                rowLeft: signout.getBoundingClientRect().left - category.getBoundingClientRect().left,
                width: signout.getBoundingClientRect().width,
                iconLeft: signout.querySelector('.settings-signout-icon')!.getBoundingClientRect().left - category.querySelector('.settings-category-icon')!.getBoundingClientRect().left,
                textLeft: range.getBoundingClientRect().left - category.querySelector('.settings-category-title')!.getBoundingClientRect().left,
                padding: getComputedStyle(signout).paddingLeft,
            };
        });
        assert.deepEqual(columns, { rowLeft: 0, width: 472, iconLeft: 0, textLeft: 0, padding: "20px" });
    } finally { await tv.page.context().close(); }
});

test("Settings pins Sign Out below the categories at the foot of the rail", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        for (const height of [1080, 1200]) {
            await tv.page.setViewportSize({ width: 1920, height });
            const placement = await tv.page.evaluate(() => {
                const last = document.querySelector('[data-focus="supportAbout"]')!.getBoundingClientRect();
                const signout = document.querySelector('[data-focus="settings-signout"]')!.getBoundingClientRect();
                return { gap: signout.top - last.bottom, height: signout.height, bottom: innerHeight - signout.bottom };
            });
            assert.deepEqual(placement, { gap: height - 990, height: 58, bottom: 126 });
        }
    } finally { await tv.page.context().close(); }
});

test("Settings profile placeholder paints Apple's dark circle at rest and on focus", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        for (const focused of [false, true]) {
            if (focused) {
                await tv.page.locator('[data-focus="settings-profile"]').focus();
                await tv.jump(300);
            }
            const avatar = tv.page.locator('.settings-profile .navigation-avatar');
            const encoded = (await avatar.screenshot()).toString("base64");
            const pixel = await tv.page.evaluate(async data => {
                const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
                const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
                const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
                return [...context.getImageData(10, Math.floor(image.height / 2), 1, 1).data];
            }, encoded);
            assert.deepEqual(pixel, [14, 15, 18, 255], `filled circle ${focused ? "on focus" : "at rest"}`);
            assert.deepEqual(await avatar.evaluate(node => {
                const style = getComputedStyle(node);
                const fallback = node.querySelector('.navigation-avatar-fallback')!;
                return { width: style.width, height: style.height, radius: style.borderRadius, color: style.color, size: getComputedStyle(fallback).fontSize, weight: getComputedStyle(fallback).fontWeight, initial: fallback.textContent };
            }), { width: "62px", height: "62px", radius: "50%", color: "rgb(237, 237, 237)", size: "21.08px", weight: "600", initial: "L" });
        }
    } finally { await tv.page.context().close(); }
});

test("Settings Sign Out uses Apple's medium font, cap height and destructive colour", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const appearance = await tv.page.locator('[data-focus="settings-signout"]').evaluate(node => {
            const style = getComputedStyle(node);
            const canvas = document.createElement("canvas"); const context = canvas.getContext("2d")!;
            context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const metrics = context.measureText("Sign Out");
            return { size: Number.parseFloat(style.fontSize), weight: style.fontWeight, color: style.color, capHeight: context.measureText("H").actualBoundingBoxAscent, inkWidth: metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight };
        });
        assert.ok(Math.abs(appearance.size - 25 * .9685) < .001, `25pt in the existing Inter/SF cap-height scale: ${appearance.size}`);
        assert.equal(appearance.weight, "500");
        assert.equal(appearance.color, "rgb(255, 69, 58)");
        assert.ok(Math.abs(appearance.capHeight - 25 * .7046) < 1, `Apple's cap height: ${appearance.capHeight}`);
        assert.ok(appearance.inkWidth < 105, `Sign Out ink should be smaller than the previous bold label: ${appearance.inkWidth}`);
    } finally { await tv.page.context().close(); }
});

test("Settings offers Outline between Drop Shadow and None and saves it without a second text outline", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await tv.page.getByRole("button", { name: /Background Style/ }).click();
        const options = tv.page.getByRole("radio");
        assert.deepEqual(await options.allInnerTexts(), ["Box", "Drop Shadow", "Outline", "None"]);
        await tv.page.getByRole("radio", { name: "Outline", exact: true }).click();
        await tv.eventually(async () => JSON.stringify(settings.profile().get("playback.subtitle_appearance"))?.includes('"backgroundStyle":"outline"') === true, "Outline saved");
        assert.equal(tv.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.subtitle_appearance")).length, 1);
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { backgroundStyle: "outline" });
        assert.equal(await tv.page.getByRole("switch", { name: /Text Outline/ }).getAttribute("aria-checked"), "true");
        const shadow = await tv.page.locator(".settings-dock .settings-subtitle-preview span").evaluate(node => getComputedStyle(node).textShadow);
        assert.match(shadow, /0\.87px 0\.87px 0px/);
        assert.doesNotMatch(shadow, /0\.75px 1px 1\.5px/);
    } finally { await tv.page.context().close(); }
});

test("Settings treats a saved Outline style as on and clears the style when switched off", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const key = "playback.subtitle_appearance";
    settings.profile().set(key, { backgroundStyle: "outline", textOutline: false, position: "top" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const toggle = tv.page.getByRole("switch", { name: /Text Outline/ });
        assert.equal(await toggle.getAttribute("aria-checked"), "true");
        await toggle.click();
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "false", "Outline disabled");
        assert.deepEqual(settings.profile().get(key), { backgroundStyle: "none", textOutline: false, position: "top" });
        assert.equal(tv.fake.requests.filter(request => request.method === "PUT" && request.path.includes(key)).length, 1);
    } finally { await tv.page.context().close(); }
});

test("the subtitle preview draws sans-serif in the bundled semibold face", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const preview = tv.page.locator(".settings-dock .settings-subtitle-preview span");
        await preview.waitFor();
        const face = (): Promise<{ family: string; weight: string }> => preview.evaluate(node => {
            const style = getComputedStyle(node);
            return { family: style.fontFamily.replaceAll('"', ""), weight: style.fontWeight };
        });
        assert.deepEqual(await face(), { family: "Inter, sans-serif", weight: "600" });
        for (const [label, family] of [["Serif", "serif, sans-serif"], ["Monospace", "monospace, sans-serif"]] as const) {
            await tv.page.getByRole("button", { name: /Font Family/ }).click();
            await tv.page.getByRole("radio", { name: label, exact: true }).click();
            await tv.eventually(async () => (await face()).family === family, `${label} preview face`);
            assert.deepEqual(await face(), { family, weight: "600" });
        }
        // Selecting Drop Shadow scales the drop-shadow and outline offsets by the preview's 0.5 factor (#780).
        await tv.page.getByRole("button", { name: /Background Style/ }).click();
        await tv.page.getByRole("radio", { name: "Drop Shadow", exact: true }).click();
        await tv.eventually(async () => (await preview.evaluate(node => getComputedStyle(node).textShadow)).includes("0.75px 1px 1.5px"), "scaled preview drop shadow");
        const shadowOnly = await preview.evaluate(node => getComputedStyle(node).textShadow);
        assert.equal(shadowOnly, "rgba(0, 0, 0, 0.85) 0.75px 1px 1.5px");
        await tv.page.getByRole("switch", { name: /Text Outline/ }).click();
        await tv.eventually(async () => (await preview.evaluate(node => getComputedStyle(node).textShadow)).includes("0.87px"), "scaled preview outline + drop shadow");
        const outlineAndShadow = await preview.evaluate(node => getComputedStyle(node).textShadow);
        assert.ok(outlineAndShadow.includes("0.87px 0.87px 0px") && outlineAndShadow.includes("0.75px 1px 1.5px"), outlineAndShadow);
    } finally { await tv.page.context().close(); }
});

test("sliders fill to the saved level and a preview at the top clears its SDR and HDR chips", async () => {
    const { tv, settings } = await setup();
    settings.revision = 32;
    settings.remainingRows = settings.subtitleBrightness = true;
    settings.profile().set("playback.subtitle_brightness", { sdr: 50, hdr: 10 });
    settings.profile().set("playback.subtitle_appearance", { position: "top", backgroundOpacity: 75 });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const level = (key: string) => tv.page.locator(`[data-focus="${key}"]`).evaluate(row => {
            const track = row.querySelector<HTMLElement>(".settings-slider-track")!.getBoundingClientRect();
            const fill = row.querySelector<HTMLElement>(".settings-slider-fill")!.getBoundingClientRect();
            return { value: row.getAttribute("aria-valuenow"), ratio: Math.round((fill.width / track.width) * 1000) / 1000 };
        });
        // Brightness starts at 10%, so 50% is four ninths of the way and 10% sits at the start of the track.
        assert.deepEqual(
            [await level("brightness-sdr"), await level("brightness-hdr"), await level("appearance-backgroundOpacity"), await level("appearance-textOpacity")],
            [{ value: "50", ratio: 0.444 }, { value: "10", ratio: 0 }, { value: "75", ratio: 0.75 }, { value: "100", ratio: 1 }],
        );
        assert.equal(await tv.page.locator(".settings-dock .settings-subtitle-preview").evaluate(node => getComputedStyle(node).paddingTop), "56px");
    } finally { await tv.page.context().close(); }
});

test("Settings pins its rail, resets pane scroll and keeps modal background geometry", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = settings.profileSubtitles = true;
    try {
        await openSettings(tv);
        await pauseTvClock(tv);
        const rail = await tv.page.evaluate(() => {
            const first = document.querySelector<HTMLElement>('[data-focus="general"]')!;
            const second = document.querySelector<HTMLElement>('[data-focus="appearance"]')!;
            for (const animation of first.getAnimations()) animation.finish();
            return { width: Number(first.getBoundingClientRect().width.toFixed(3)), height: Number(first.getBoundingClientRect().height.toFixed(3)), pitch: Number((second.getBoundingClientRect().top - first.getBoundingClientRect().top).toFixed(3)), icons: document.querySelectorAll('.settings-category-icon').length };
        });
        // The focused 472×78 row grows around its centre by Apple's 1.012.
        assert.deepEqual(rail, { width: 477.664, height: 78.936, pitch: 83.468, icons: 6 });
        const railDetails = await tv.page.evaluate(() => ({
            signOutIcon: document.querySelector('[data-focus="settings-signout"] svg') !== null,
            iconSize: getComputedStyle(document.querySelector('.settings-category-icon svg')!).width,
            profileGap: getComputedStyle(document.querySelector('.settings-profile')!).gap,
            versionInRail: !!document.querySelector(".settings-categories .settings-version"),
        }));
        assert.deepEqual(railDetails, { signOutIcon: true, iconSize: "22px", profileGap: "16px", versionInRail: false });
        await tv.page.locator('[data-focus="subtitles"]').click();
        const appearance = await tv.page.evaluate(() => {
            const first = document.querySelector('[data-focus="appearance-fontSize"]')!.getBoundingClientRect();
            const second = document.querySelector('[data-focus="appearance-fontFamily"]')!.getBoundingClientRect();
            return { height: first.height, pitch: second.top - first.top,
                order: [...document.querySelectorAll('.settings-dock .settings-subtitle-preview, .settings-pane [data-focus^="appearance-"], .settings-pane [data-focus="reset-appearance"]')].map(node => node.getAttribute('data-focus') ?? 'preview') };
        });
        assert.equal(appearance.height, 62);
        assert.equal(appearance.pitch, 70);
        assert.deepEqual(appearance.order.slice(0, 2), ["appearance-fontSize", "appearance-fontFamily"]);
        const previewBox = await tv.page.evaluate(() => {
            const pane = document.querySelector<HTMLElement>(".settings-pane");
            const preview = document.querySelector<HTMLElement>(".settings-subtitle-preview");
            if (pane === null || preview === null) return null;
            const previous = pane.style.maxHeight;
            pane.style.maxHeight = "320px";
            const box = preview.getBoundingClientRect();
            const style = getComputedStyle(preview);
            const result = {
                height: box.height,
                width: box.width,
                flexShrink: style.flexShrink,
                minHeight: style.minHeight,
                constrained: pane.scrollHeight > pane.clientHeight,
                direction: getComputedStyle(pane).flexDirection,
            };
            pane.style.maxHeight = previous;
            return result;
        });
        assert.deepEqual(previewBox, { height: 230, width: 390, flexShrink: "0", minHeight: "0px", constrained: true, direction: "column" });
        assert.deepEqual(appearance.order.slice(-2), ["reset-appearance", "preview"]);
        assert.equal(await tv.page.locator('[data-focus="metadata-language"]').count(), 0, "Metadata Language belongs to General");
        assert.equal(await tv.page.locator('[data-focus="appearance-textOutlineColor"]').count(), 0);
        await focusPaneRow(tv, "appearance-backgroundStyle");
        await tv.jump(300);
        const before = await tv.page.evaluate(() => ({ rail: document.querySelector('.settings-categories')!.getBoundingClientRect().top, header: document.querySelector('.settings-pane-header')!.getBoundingClientRect().top, top: document.querySelector('.settings-pane')!.scrollTop }));
        assert.ok(before.top > 0);
        await tv.page.locator('[data-focus="appearance-backgroundStyle"]').click();
        assert.deepEqual(await tv.page.getByRole("radio").allTextContents(), ["Box", "Drop Shadow", "Outline", "None"]);
        assert.equal(await tv.page.getByText("Choose an option", { exact: true }).count(), 1);
        assert.equal(await tv.page.getByRole("dialog").getByText("Back to close", { exact: true }).count(), 1);
        // TVSettingsComponents.swift:1073-1104 (39fedb94): title and "Choose an option" 6 pt apart, 42 bold and 19 regular, the hint 17
        // medium, then a 1 pt siloChromeRestingBorder divider above the options, all times the cap scale.
        const header = await tv.page.evaluate(() => {
            const card = document.querySelector<HTMLElement>(".settings-modal[role=dialog]")!;
            const title = card.querySelector<HTMLElement>(".browse-title")!;
            const subtitle = card.querySelector<HTMLElement>(".settings-picker-subtitle")!;
            const hint = card.querySelector<HTMLElement>(".settings-picker-hint")!;
            const divider = card.querySelector<HTMLElement>(".settings-picker-divider")!;
            const options = card.querySelector<HTMLElement>(".settings-modal-options")!;
            const cap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale"));
            const css = (node: HTMLElement): CSSStyleDeclaration => getComputedStyle(node);
            return {
                follows: title.nextElementSibling === subtitle,
                gap: Math.round(subtitle.getBoundingClientRect().top - title.getBoundingClientRect().bottom),
                sizes: [title, subtitle, hint].map(node => Math.round(parseFloat(css(node).fontSize) / cap * 100) / 100),
                weights: [css(title).fontWeight, css(subtitle).fontWeight, css(hint).fontWeight],
                divider: { height: divider.getBoundingClientRect().height, color: css(divider).backgroundColor, beforeOptions: divider.nextElementSibling === options },
            };
        });
        assert.deepEqual(header, { follows: true, gap: 6, sizes: [42, 19, 17], weights: ["700", "400", "500"], divider: { height: 1, color: "rgba(255, 255, 255, 0.06)", beforeOptions: true } });
        const during = await tv.page.evaluate(() => ({ rail: document.querySelector('.settings-categories')!.getBoundingClientRect().top, header: document.querySelector('.settings-pane-header')!.getBoundingClientRect().top }));
        assert.equal(during.rail, before.rail, JSON.stringify(await tv.page.evaluate(() => [...document.querySelectorAll(".settings, .settings-panes, .settings-pane, .settings-categories")].map(n => ({name: n.className, height: n.clientHeight, scroll: n.scrollTop, rect: n.getBoundingClientRect().toJSON(), style: getComputedStyle(n).overflowY})))));
        assert.equal(during.header, before.header);
        const save = tv.fake.hold("/settings/values/playback.subtitle_appearance", true);
        await tv.page.getByRole("radio", { name: "Drop Shadow", exact: true }).click();
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "PUT" && request.path.includes("playback.subtitle_appearance")), "appearance save pending");
        const savingHeader = await tv.page.locator('.settings-pane-header').evaluate(node => node.getBoundingClientRect().top);
        save.release();
        assert.equal(savingHeader, before.header, "saving rerenders keep the background pane offset");
        await tv.page.getByRole("dialog").waitFor({ state: "detached" });
        await tv.page.locator('[data-focus="general"]').click();
        assert.equal(await tv.page.locator('.settings-pane').evaluate(node => node.scrollTop), 0);
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await tv.page.locator('.settings-pane').evaluate(node => node.scrollTop), 0, "returning to a category starts at the top too");
    } finally { await tv.page.context().close(); }
});

test("Settings rail rows animate focus and snap pressed until Select release opens the pane", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const row = tv.page.locator('[data-focus="playback"]');
        await focusSettingsRow(row);
        await holdSettingsRow(tv, row);
        assert.equal(await tv.focused(), "playback", "the rail waits for release");
        await tv.page.keyboard.up("Enter");
        await tv.eventually(async () => await tv.focused() === "quality", "release opens the pane");
    } finally { await tv.page.context().close(); }
});

test("Settings pane rows snap on press and cancellation, then open on Select release", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="quality"]');
        await focusSettingsRow(row);
        await holdSettingsRow(tv, row);
        assert.equal(await tv.page.getByRole("radio").count(), 0, "holding does not open the picker");
        await tv.page.keyboard.press("Shift");
        assert.equal(await row.getAttribute("data-pressed"), null);
        assert.deepEqual(await row.evaluate(node => ({ transform: getComputedStyle(node).transform, animations: node.getAnimations().length })),
            { transform: "matrix(1.012, 0, 0, 1.012, 0, 0)", animations: 0 }, "ending a press snaps back without animating");
        await tv.page.keyboard.up("Enter");
        assert.equal(await tv.page.getByRole("radio").count(), 0, "the cancelled release does not run");
        await holdSettingsRow(tv, row);
        await tv.page.keyboard.up("Enter");
        await tv.page.getByRole("radio").first().waitFor();
    } finally { await tv.page.context().close(); }
});

test("Acknowledgements Done uses Settings row focus and pressed motion and closes on release", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.locator('[data-focus="acknowledgements"]').click();
        const row = tv.page.locator('[data-focus="done"]');
        await focusSettingsRow(row);
        await holdSettingsRow(tv, row);
        assert.equal(await tv.page.locator(".acknowledgements-panel").count(), 1);
        await tv.page.keyboard.up("Enter");
        await tv.page.locator(".acknowledgements-panel").waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "acknowledgements");
    } finally { await tv.page.context().close(); }
});

test("subtitle brightness saves both Profile levels, reopens and clears only the TV override", async () => {
    const { tv, settings } = await setup();
    const key = "playback.subtitle_brightness";
    settings.revision = 32;
    settings.remainingRows = settings.subtitleBrightness = settings.subtitleSync = true;
    settings.profile().set(key, { hdr: 63, dolbyVision: 47 });
    const appearance = { fontSize: "small", textOpacity: 88 };
    settings.profile().set("playback.subtitle_appearance", appearance);
    settings.profile().set(SUBTITLE_SYNC_KEY, 350);
    const toggle = tv.page.locator('[data-focus="subtitle-device"]');
    const row = (range: string) => tv.page.locator(`[data-focus="brightness-${range.toLowerCase()}"]`);
    const choose = async (range: string, value: number) => {
        const locator = row(range);
        await locator.focus();
        for (let guard = 0; guard < 25; guard++) {
            const current = Number(await locator.getAttribute("aria-valuenow"));
            if (current === value) break;
            await tv.remote(value > current ? 39 : 37);
            await locator.locator(".settings-row-value").filter({ hasText: `${value > current ? Math.min(value, Math.ceil((current + 1) / 5) * 5) : Math.max(value, Math.floor((current - 1) / 5) * 5)}%` }).waitFor();
            await tv.page.locator(`[data-focus="brightness-${range.toLowerCase()}"]:not([aria-disabled])`).waitFor();
        }
        assert.equal(await locator.locator(".settings-row-value").textContent(), value + "%");
    };
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await row("HDR").count(), 1);
        assert.equal(await row("Dolby Vision").count(), 0);
        assert.equal(await row("SDR").locator(".settings-row-value").textContent(), "100%");
        assert.equal(await row("HDR").locator(".settings-row-value").textContent(), "63%");
        assert.deepEqual(await tv.page.locator('[data-focus^="brightness-"], [data-focus="subtitle-device"], [data-focus="reset-appearance"]').evaluateAll(rows => rows.map(row => row.getAttribute("data-focus"))),
            ["brightness-sdr", "brightness-hdr", "subtitle-device", "reset-appearance"]);
        await row("HDR").focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("dialog").count(), 0, "brightness sliders have no Select picker");
        await tv.remote(39);
        await row("HDR").locator(".settings-row-value").filter({ hasText: "65%" }).waitFor();
        await tv.page.locator('[data-focus="brightness-hdr"]:not([aria-disabled])').waitFor();
        await tv.remote(37);
        await row("HDR").locator(".settings-row-value").filter({ hasText: "60%" }).waitFor();
        await tv.page.locator('[data-focus="brightness-hdr"]:not([aria-disabled])').waitFor();
        await choose("SDR", 90);
        await choose("HDR", 40);
        const previewColor = () => tv.page.locator(".settings-subtitle-preview span").evaluate(node => getComputedStyle(node).color);
        assert.equal(await previewColor(), "rgba(102, 102, 102, 0.88)", "preview follows the edited HDR range");
        const saved = { sdr: 90, hdr: 40, dolbyVision: 47 };
        assert.deepEqual(settings.profile().get(key), saved);
        await tv.remote(10009);
        await tv.remote(10009);
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const levels = () => tv.page.locator('[data-focus^="brightness-"]:not([role="switch"]) .settings-row-value').allTextContents();
        assert.deepEqual(await levels(), ["90%", "40%"]);
        await toggle.click();
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "true", "brightness override on");
        assert.equal(await tv.focused(), "subtitle-device", "focus stays on the unified switch after enabling it");
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Style, timing, and brightness stay on this device.");
        await choose("SDR", 70);
        assert.equal(await previewColor(), "rgba(179, 179, 179, 0.88)", "preview follows the edited SDR range");
        const warning = tv.page.locator(".settings-low-legibility");
        assert.equal(await warning.count(), 0);
        await choose("HDR", 10);
        assert.equal(await warning.count(), 1, "HDR at 10% is hard to read");
        const device = tv.fake.requests.find(request => request.path.includes(key))?.headers["x-silo-device-id"];
        assert.ok(device);
        assert.deepEqual(settings.device("p-owner", device).get(key), { sdr: 70, hdr: 10, dolbyVision: 47 });
        assert.deepEqual(settings.device("p-owner", device).get("playback.subtitle_appearance"), appearance);
        assert.equal(settings.device("p-owner", device).get(SUBTITLE_SYNC_KEY), 350);
        settings.profile().set(key, { sdr: 40, hdr: 35, dolbyVision: 47 });
        settings.profile().set("playback.subtitle_appearance", { fontSize: "large" });
        settings.profile().set(SUBTITLE_SYNC_KEY, -200);
        await toggle.click();
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "false", "brightness override off");
        assert.equal(await tv.focused(), "subtitle-device", "focus stays on the unified switch after disabling it");
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Shared across your devices.");
        assert.deepEqual(await levels(), ["40%", "35%"]);
        assert.equal(await warning.count(), 0);
        await choose("SDR", 20);
        assert.equal(await warning.count(), 1, "SDR at 20% is hard to read");
        await choose("SDR", 90);
        assert.equal(await warning.count(), 0);
        assert.equal(settings.device("p-owner", device).has(key), false);
        assert.deepEqual(settings.profile().get(key), { sdr: 90, hdr: 35, dolbyVision: 47 });
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "large" });
        assert.equal(settings.profile().get(SUBTITLE_SYNC_KEY), -200);
        assert.equal(settings.device("p-owner", device).has("playback.subtitle_appearance"), false);
        assert.equal(settings.device("p-owner", device).has(SUBTITLE_SYNC_KEY), false);
    } finally { await tv.page.context().close(); }
});

test("a style-only subtitle TV override is completed when a brightness row is edited", async () => {
    const { tv, settings } = await setup();
    settings.revision = 32;
    settings.remainingRows = settings.subtitleBrightness = settings.subtitleSync = true;
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const profileBrightness = { sdr: 70, hdr: 45, dolbyVision: 33 };
    const profileAppearance = { fontSize: "large" };
    settings.profile().set("playback.subtitle_brightness", profileBrightness);
    settings.profile().set("playback.subtitle_appearance", profileAppearance);
    settings.profile().set(SUBTITLE_SYNC_KEY, 350);
    settings.device("p-owner", deviceId).set("playback.subtitle_appearance", { fontSize: "small" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const toggle = tv.page.locator('[data-focus="subtitle-device"]');
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "true", "legacy style override on");
        await tv.page.locator('[data-focus="brightness-sdr"]').focus();
        for (const expected of ["65%", "60%", "55%"]) {
            await tv.remote(37);
            await tv.page.locator('[data-focus="brightness-sdr"] .settings-row-value').filter({ hasText: expected }).waitFor();
            await tv.page.locator('[data-focus="brightness-sdr"]:not([aria-disabled])').waitFor();
        }
        await tv.eventually(async () => tv.pendingReplies === 0 && await tv.page.getByRole("slider", { name: /SDR Brightness/ }).count() === 1, "style-only brightness save");
        assert.equal(await tv.focused(), "brightness-sdr");
        assert.deepEqual(settings.device("p-owner", deviceId).get("playback.subtitle_brightness"), { sdr: 55, hdr: 45, dolbyVision: 33 });
        assert.equal(settings.device("p-owner", deviceId).get(SUBTITLE_SYNC_KEY), 350);
        assert.deepEqual(settings.profile().get("playback.subtitle_brightness"), profileBrightness);
    } finally { await tv.page.context().close(); }
});

test("a failed unified subtitle switch keeps its partial state and retries the missing values", async () => {
    const { tv, settings } = await setup();
    settings.revision = 32;
    settings.remainingRows = settings.subtitleBrightness = settings.subtitleSync = true;
    settings.profile().set("playback.subtitle_appearance", { fontSize: "small" });
    settings.profile().set("playback.subtitle_brightness", { sdr: 70, hdr: 45 });
    settings.profile().set(SUBTITLE_SYNC_KEY, 350);
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const brightnessPath = "/settings/values/playback.subtitle_brightness?scope=profile_device";
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        tv.fake.script(brightnessPath, problem(503, "unavailable", "Try again"));
        const toggle = tv.page.locator('[data-focus="subtitle-device"]');
        await toggle.click();
        await tv.page.getByRole("alert").waitFor();
        assert.match(await tv.page.getByRole("alert").textContent() ?? "", /Could not confirm|Try again/);
        assert.equal(await tv.focused(), "subtitle-device");
        assert.equal(await toggle.getAttribute("aria-checked"), "true");
        assert.deepEqual(settings.device("p-owner", deviceId).get("playback.subtitle_appearance"), { fontSize: "small" });
        assert.equal(settings.device("p-owner", deviceId).has("playback.subtitle_brightness"), false);
        await tv.page.getByRole("button", { name: "Check and retry", exact: true }).click();
        await tv.eventually(async () => await toggle.getAttribute("aria-checked") === "true"
            && settings.device("p-owner", deviceId).has("playback.subtitle_brightness")
            && settings.device("p-owner", deviceId).has(SUBTITLE_SYNC_KEY)
            && await tv.focused() === "subtitle-device", "unified subtitle retry");
        assert.equal(await tv.focused(), "subtitle-device", "retry returns focus to the switch");
        assert.deepEqual(settings.device("p-owner", deviceId).get("playback.subtitle_brightness"), { sdr: 70, hdr: 45, dolbyVision: 100 });
        assert.equal(settings.device("p-owner", deviceId).get(SUBTITLE_SYNC_KEY), 350);
    } finally { await tv.page.context().close(); }
});

test("Profile-only brightness offers the TV switch only when style has a device scope", async () => {
    for (const styling of [false, true]) {
        const { tv, settings } = await setup();
        settings.revision = 32;
        settings.remainingRows = styling;
        settings.subtitleBrightness = true;
        settings.brightnessScopes = ["profile"];
        try {
            await openSettings(tv);
            await tv.page.locator('[data-focus="subtitles"]').click();
            assert.equal(await tv.page.getByRole("slider", { name: /HDR Brightness/ }).count(), 1);
            assert.equal(await tv.page.locator('[data-focus="subtitle-device"]').count(), styling ? 1 : 0);
        } finally { await tv.page.context().close(); }
    }
});

test("Settings omits subtitle brightness below revision 32 and without the key", async () => {
    for (const [revision, offered] of [[31, true], [32, false]] as const) {
        const { tv, settings } = await setup();
        settings.revision = revision;
        settings.subtitleBrightness = offered;
        settings.remainingRows = true;
        try {
            await openSettings(tv);
            await tv.page.locator('[data-focus="subtitles"]').click();
            await tv.page.locator('[data-focus="appearance-fontSize"]').waitFor();
            assert.equal(await tv.page.locator('[data-focus^="brightness-"]').count(), 0);
            assert.equal(tv.fake.requests.some(request => request.path.includes("playback.subtitle_brightness")), false);
        } finally { await tv.page.context().close(); }
    }
});

test("remaining settings expose only honoured rows and save profile appearance", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const aiReads = () => tv.fake.requests.filter(request => request.path === "/capabilities/metadata-ai").length;
    try {
        // Browse checks translation support independently when Home starts.
        const before = aiReads();
        await openSettings(tv);
        assert.equal(aiReads(), before, "Settings needs no metadata AI request");
        await tv.page.locator('[data-focus="appearance"]').click();
        assert.equal(await tv.page.getByRole("button", { name: /Poster Size/ }).count(), 1, "Poster Size row is available");
        await tv.page.getByRole("button", { name: /Poster Size/ }).click();
        await tv.page.getByRole("radio", { name: "Large", exact: true }).click();
        await tv.page.locator('[data-focus="poster-size"]:not([aria-disabled])').waitFor();
        assert.deepEqual(settings.device("p-owner", "client:tv").get("ui.card_presentation"), { poster_size: "large", caption: "title_metadata" });
        const posterWrite = tv.fake.requests.find(request => request.method === "PUT" && request.path.includes("ui.card_presentation"));
        assert.equal(posterWrite?.path, "/settings/values/ui.card_presentation?scope=profile_client");
        assert.equal(posterWrite?.headers["x-silo-client-family"], "tv");
        await tv.page.getByRole("switch", { name: "Show Advisory Age", exact: true }).click();
        await tv.eventually(async () => settings.profile().get("catalog.show_advisory_age") === true, "advisory profile write");
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.getByRole("button", { name: "Next episode, Auto-play" }).click();
        await tv.page.getByRole("radio", { name: "Ask", exact: true }).click();
        await tv.page.getByRole("button", { name: "Next episode, Ask", disabled: false }).waitFor();
        assert.equal(tv.fake.requests.find(request => request.method === "PUT" && request.path.includes("auto_play_next"))?.path, "/settings/values/playback.auto_play_next?scope=profile_device");
        assert.equal(settings.profile().has("playback.auto_play_next"), false);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await tv.page.getByRole("button", { name: /Font Size/ }).click();
        await tv.page.getByRole("radio", { name: "Small", exact: true }).click();
        await tv.eventually(async () => JSON.stringify(settings.profile().get("playback.subtitle_appearance"))?.includes('"fontSize":"small"') === true, "appearance profile write");
        await tv.page.locator('[data-focus="appearance-fontSize"]').waitFor();
        const caption = await tv.page.locator(".settings-subtitle-preview span").evaluate(node => {
            const element = node as HTMLElement;
            return { fontSize: element.style.fontSize, align: getComputedStyle(element).textAlign, weight: getComputedStyle(element).fontWeight };
        });
        // Small's 43 pt at the preview's half size, times the cap scale for the bundled sans-serif (#789).
        assert.deepEqual(caption, { fontSize: "calc(21.5px * var(--silo-sf-cap-scale))", align: "center", weight: "600" });
        const previewLook = () => tv.page.locator(".settings-subtitle-preview").evaluate(node => {
            const box = node.getBoundingClientRect();
            const text = node.querySelector("span") as HTMLElement;
            const rect = text.getBoundingClientRect();
            const style = getComputedStyle(node);
            const textStyle = getComputedStyle(text);
            const range = document.createRange(); range.selectNodeContents(text);
            return {
                gradient: style.backgroundImage,
                border: style.borderTopWidth,
                radius: style.borderTopLeftRadius,
                padding: textStyle.padding,
                textRadius: textStyle.borderTopLeftRadius,
                centred: Math.abs((rect.left + rect.right) / 2 - (box.left + box.right) / 2) < 1,
                hugsText: rect.width < box.width - 32 && Math.abs(rect.width - range.getBoundingClientRect().width - 20) < 1,
                bottomGap: Math.round(box.bottom - rect.bottom),
            };
        });
        assert.deepEqual(await previewLook(), {
            gradient: "linear-gradient(to right bottom, rgb(46, 54, 69), rgb(13, 15, 23))",
            border: "0px",
            radius: "22px",
            padding: "4px 10px",
            textRadius: "4px",
            centred: true,
            hugsText: true,
            bottomGap: 12,
        });
        assert.equal(await tv.page.locator(".settings-subtitle-preview span").evaluate(node => getComputedStyle(node).lineHeight), "24.9873px", "the line scales with the Small preview size (25.8 px times the cap scale)");
        await tv.page.locator('[data-focus="appearance-position"]').focus();
        await tv.remote(39);
        await tv.page.locator('[data-focus="appearance-position"]:not([aria-disabled]) [aria-current]', { hasText: "Lower Third" }).waitFor();
        assert.equal((await previewLook()).bottomGap, 33);
        await tv.remote(39);
        await tv.page.locator('[data-focus="appearance-position"]:not([aria-disabled]) [aria-current]', { hasText: "Top" }).waitFor();
        assert.equal(await tv.page.locator(".settings-subtitle-preview").evaluate(node => Math.round((node.querySelector("span") as Element).getBoundingClientRect().top - node.getBoundingClientRect().top)), 12);
        await tv.page.locator('[data-focus="appearance-position"]').click();
        await tv.page.getByRole("radio", { name: "Bottom", exact: true }).click();
        await tv.page.locator('[data-focus="appearance-position"]:not([aria-disabled]) [aria-current]', { hasText: "Bottom" }).waitFor();
        const deviceId = tv.fake.requests.find(request => request.path === "/settings/contract/capabilities")?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        await tv.page.getByRole("switch", { name: "This device only", exact: true }).click();
        await tv.eventually(async () => settings.device("p-owner", deviceId).has("playback.subtitle_appearance"), "device appearance copied");
        await tv.page.locator('[data-focus="appearance-fontColor"]').focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("dialog").count(), 0, "swatch rows adjust in place with no Select picker");
        for (let step = 0; step < 5; step++) await tv.remote(39);
        await tv.eventually(async () => JSON.stringify(settings.device("p-owner", deviceId).get("playback.subtitle_appearance"))?.includes('"fontColor":"#ef4444"') === true, "device appearance write");
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "small", position: "bottom" });
        await tv.page.locator('[data-focus="appearance-fontColor"]:not([aria-disabled])').waitFor();
        await tv.page.getByRole("switch", { name: "This device only", exact: true }).click();
        await tv.eventually(async () => await tv.page.getByRole("switch", { name: "This device only", exact: true }).getAttribute("aria-checked") === "false", "profile appearance restored");
        assert.equal(await tv.page.getByRole("alert").count(), 0, "device reset is confirmed at the deleted scope");
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "small", position: "bottom" });
        await tv.page.getByRole("switch", { name: "This device only", exact: true }).click();
        await tv.eventually(async () => await tv.page.getByRole("switch", { name: "This device only", exact: true }).getAttribute("aria-checked") === "true", "device override enabled again");
        await tv.page.getByRole("button", { name: "Reset subtitle style", exact: true }).click();
        await tv.page.getByRole("button", { name: "Reset", exact: true }).click();
        await tv.page.locator('[data-focus="reset-appearance"]').waitFor();
        assert.equal(JSON.stringify(settings.device("p-owner", deviceId).get("playback.subtitle_appearance")).includes('"fontSize":"large"'), true);
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "small", position: "bottom" });
        await tv.page.locator('[data-focus="general"]').click();
        await tv.page.getByRole("button", { name: /Metadata Language/ }).click();
        await tv.page.getByRole("radio", { name: "fr", exact: true }).click();
        await tv.eventually(async () => settings.profile().get("catalog.metadata_language") === "fr", "metadata profile write");
        await tv.page.locator('[data-focus="metadata-language"]').waitFor();
        assert.equal(await helpFor(tv, "metadata-language"), "Titles, descriptions, and artwork when available.");
        assert.equal(aiReads(), before, "Metadata Language works without an AI capability check");
        await tv.page.locator('[data-focus="accountServer"]').click();
        // TVSettingsView.swift:514-517: Address shows only when the server's name is not its URL (#773).
        await tv.page.locator(".settings-info-row").first().waitFor();
        assert.equal(await tv.page.getByText("Address", { exact: true }).count(), 0, "with no server name the Server row already shows the URL");
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.getByRole("button", { name: "Privacy Policy", exact: true }).click();
        assert.equal(await tv.page.getByRole("img", { name: "Privacy Policy QR code" }).count(), 1);
        assert.equal(await tv.page.getByRole("button", { name: /HDR|Dolby Vision|Lossless|Seek Cache/ }).count(), 0);
        assert.doesNotMatch(await tv.page.locator(".settings-detail").innerText(), /With HDR off/);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "privacy");
    } finally { await tv.page.context().close(); }
});

test("revision 25 subtitle rows and Next episode stay available without incidental writes", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 25;
    settings.profileSubtitles = true;
    const contract = fixture("settings_contract_ok");
    const definitions = [
        { key: SUBTITLE_MODE_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: ["profile"], value_schema: { type: "enum", values: [{ value: "auto", label: "Auto" }, { value: "always", label: "Always" }, { value: "off", label: "Off" }] }, default_value: "auto", recommended_control: "select" },
        { key: SHOW_FORCED_KEY, introduced_in: 1, persistence: "remote", allowed_scopes: ["profile"], value_schema: { type: "boolean" }, default_value: true, recommended_control: "switch" },
        ...(fixture("settings_rows_216").definitions as { key: string }[]).filter(def => def.key === "playback.auto_play_next"),
        { key: "playback.next_up_prompt_seconds", introduced_in: 1, persistence: "remote", allowed_scopes: ["profile", "profile_device"], value_schema: { type: "integer", minimum: 0, maximum: 120 }, default_value: 30, recommended_control: "slider" },
    ];
    tv.fake.script("/settings/contract", { status: 200, body: { ...contract, revision: 25, definitions: [...contract.definitions as object[], ...definitions] } });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await tv.page.locator('[data-focus="subtitle-mode"]').count(), 1);
        assert.equal(await tv.page.getByRole("switch", { name: "Show Forced Subtitles", exact: true }).count(), 1);
        await tv.page.locator('[data-focus="playback"]').click();
        assert.deepEqual(await tv.page.locator('[data-focus="next-episode"] .settings-segments span').allTextContents(), ["Auto-play", "Ask"]);
        assert.equal(tv.fake.requests.some(request => request.path.includes("playback.next_up_enabled")), false);
        assert.equal(tv.fake.requests.some(request => request.method === "PUT" && request.path.includes("playback.")), false);
        const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        assert.equal(settings.device("p-owner", deviceId).has("playback.next_up_prompt_seconds"), false);
        assert.equal(settings.profile().has("playback.next_up_prompt_seconds"), false);
        assert.equal(await tv.page.getByRole("alert").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("Next episode is one button, Left/Right step modes without leaving the row and Select opens the picker", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 33;
    settings.remainingRows = true;
    settings.profile().set("playback.next_up_prompt_seconds", 30);
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="next-episode"]');
        const selected = row.locator('[aria-current="true"]');
        const episodeRows = await tv.page.locator('.settings-pane [data-focus]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")).filter(id => ["auto-next", "next-up", "next-episode", "skip-intros", "skip-credits"].includes(id ?? "")));
        assert.deepEqual(episodeRows, ["next-episode", "skip-intros", "skip-credits"]);
        assert.deepEqual(await row.locator(".settings-segments span").allTextContents(), ["Auto-play", "Ask", "Off"]);
        assert.equal(await row.locator(".settings-custom").count(), 0);
        assert.equal(await row.getAttribute("aria-label"), "Next episode, Auto-play");
        assert.equal(await selected.evaluate(node => getComputedStyle(node).backgroundColor), "rgba(255, 255, 255, 0.2)");
        await settled();
        const reads = tv.fake.requests.length;
        await focusSettingsRow(row);
        assert.equal(await row.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(244, 244, 247)");
        assert.equal(await selected.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(6, 6, 8)");
        await tv.remote(40);
        assert.equal(await tv.focused(), "skip-intros");
        await tv.remote(38);
        assert.equal(await tv.focused(), "next-episode");
        await tv.remote(37);
        assert.equal(await tv.focused(), "next-episode");
        assert.equal(tv.fake.requests.length, reads);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
        await row.focus();
        const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        const device = settings.device("p-owner", deviceId);
        for (const [key, mode, enabled, auto] of [[39, "Ask", true, false], [39, "Off", false, false]] as const) {
            await tv.remote(key);
            await tv.page.getByRole("button", { name: `Next episode, ${mode}`, exact: true, disabled: false }).waitFor();
            assert.equal(await selected.textContent(), mode);
            assert.equal(await tv.focused(), "next-episode");
            assert.equal(await row.locator(".settings-custom").textContent(), "Custom");
            assert.equal(await tv.page.getByRole("dialog").count(), 0);
            assert.equal(device.get("playback.next_up_enabled"), enabled);
            assert.equal(device.get("playback.auto_play_next"), auto);
            assert.equal(device.has("playback.next_up_prompt_seconds"), false);
            assert.equal(settings.profile().get("playback.next_up_prompt_seconds"), 30);
        }
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Next episode" });
        assert.deepEqual(await dialog.getByRole("radio").allTextContents(), ["Auto-play", "Ask", "Off"]);
        await dialog.getByRole("radio", { name: "Auto-play", exact: true }).click();
        await tv.page.getByRole("button", { name: "Next episode, Auto-play", exact: true, disabled: false }).waitFor();
        assert.equal(await tv.focused(), "next-episode");
        assert.equal(device.get("playback.next_up_enabled"), true);
        assert.equal(device.get("playback.auto_play_next"), true);
        assert.equal(device.has("playback.next_up_prompt_seconds"), false);
        assert.equal(settings.profile().get("playback.next_up_prompt_seconds"), 30);
    } finally { await tv.page.context().close(); }
});

test("Auto-skip recaps switches on this TV, then Reset playback restores the Profile value", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 39;
    settings.remainingRows = settings.recapRows = true;
    const key = "playback.auto_skip_recap";
    settings.profile().set(key, true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.getByRole("switch", { name: "Auto-skip recaps", exact: true });
        assert.equal(await row.getAttribute("aria-checked"), "true");
        assert.equal(await row.locator(".settings-custom").count(), 0);
        await focusSettingsRow(tv.page.locator('[data-focus="skip-intros"]'));
        await tv.remote(40);
        assert.equal(await tv.focused(), "skip-recaps");
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), 'Skip "previously on" recaps automatically when Silo can detect them.');
        await tv.page.keyboard.press("Enter");
        await row.locator(".settings-custom").waitFor();
        assert.equal(await row.getAttribute("aria-checked"), "false");
        assert.equal(await tv.focused(), "skip-recaps");
        await tv.remote(40);
        assert.equal(await tv.focused(), "skip-credits");
        await tv.page.locator('[data-focus="reset-playback"]').click();
        await tv.page.locator('[data-focus="confirm-playback-reset"]').click();
        await tv.page.getByRole("alertdialog").waitFor({ state: "detached" });
        assert.equal(await row.getAttribute("aria-checked"), "true");
        assert.equal(await row.locator(".settings-custom").count(), 0);
        assert.equal(settings.profile().get(key), true);
        assert.equal(await tv.page.locator('[data-focus="reset-playback"]').count(), 0);
    } finally { await tv.page.context().close(); }
});

for (const [name, defined, live] of [["with", true, true], ["without its definition", false, true], ["without Live TV", true, false]] as const) test(`Playback offers channel logos ${name}`, async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 39;
    settings.channelLogos = defined;
    const key = "tv.on_screen_logos";
    try {
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), allowed: live } });
        await tv.page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
        if (live) await tv.page.locator('[data-focus="live"]').waitFor();
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.getByRole("switch", { name: "Channel logos on screen", exact: true });
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(await row.count(), defined && live ? 1 : 0);
        assert.equal(await tv.page.getByText("Live TV and Virtual Channels", { exact: false }).count(), defined && live ? 1 : 0);
        if (!defined || !live) return;
        assert.equal(await row.getAttribute("aria-checked"), "true");
        await focusSettingsRow(row);
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Show a channel's logo in the corner of the picture. Turn it off if you are worried about screen burn-in.");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => settings.profile().get(key) === false && await row.getAttribute("aria-checked") === "false", "saved for the Profile");
        assert.equal(await tv.focused(), "channel-logos");
        assert.equal(await row.locator(".settings-custom").count(), 0);
        await tv.remote(40);
        assert.equal(await tv.focused(), "audio");
    } finally { await tv.page.context().close(); }
});

test("Reset playback for this device clears all three Next episode overrides, including the saved time", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 33;
    settings.remainingRows = true;
    settings.profile().set("playback.next_up_enabled", false);
    settings.profile().set("playback.next_up_prompt_seconds", 30);
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const device = settings.device("p-owner", deviceId);
    device.set("playback.next_up_prompt_seconds", 60);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="next-episode"]');
        assert.equal(await row.locator(".settings-custom").textContent(), "Custom");
        assert.equal(await row.locator('[aria-current="true"]').textContent(), "Off");
        await row.click();
        await tv.page.getByRole("radio", { name: "Auto-play", exact: true }).click();
        await tv.page.getByRole("button", { name: "Next episode, Auto-play", disabled: false }).waitFor();
        assert.equal(device.get("playback.next_up_prompt_seconds"), 60);
        assert.equal(device.get("playback.next_up_enabled"), true);
        assert.equal(device.get("playback.auto_play_next"), true);
        await tv.page.locator('[data-focus="reset-playback"]').click();
        await tv.page.locator('[data-focus="confirm-playback-reset"]').click();
        await tv.page.getByRole("alertdialog").waitFor({ state: "detached" });
        assert.equal(await row.locator('[aria-current="true"]').textContent(), "Off");
        assert.equal(await row.locator(".settings-custom").count(), 0);
        assert.equal(await tv.page.locator('[data-focus="reset-playback"]').count(), 0);
        assert.equal(await tv.focused(), "seek-forward");
        for (const key of ["playback.next_up_prompt_seconds", "playback.next_up_enabled", "playback.auto_play_next"] as const) {
            assert.equal(device.has(key), false);
            assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path === `/settings/values/${key}?scope=profile_device`).length, 1);
        }
        assert.equal(settings.profile().get("playback.next_up_prompt_seconds"), 30);
        assert.equal(settings.profile().get("playback.next_up_enabled"), false);
    } finally { await tv.page.context().close(); }
});

test("a partial Next episode save stays unconfirmed until Check and retry completes the missing write", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 33;
    settings.remainingRows = true;
    const auto = "/settings/values/playback.auto_play_next?scope=profile_device";
    const enabled = "/settings/values/playback.next_up_enabled?scope=profile_device";
    const writes = () => tv.fake.requests.filter(r => r.method === "PUT").map(r => r.path);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await pauseTvClock(tv);
        await tv.page.evaluate(() => window.browseHarness.enqueuePlayerSetting("playback.auto_play_next", true));
        tv.fake.script(auto, problem(503, "unavailable", "Try again"), problem(503, "unavailable", "Try again"));
        await tv.page.locator('[data-focus="next-episode"]').focus();
        await tv.remote(39);
        await tv.page.getByRole("alert").waitFor();
        assert.match(await tv.page.getByRole("alert").innerText(), /Could not confirm/);
        await tv.jump(60_000);
        assert.deepEqual(writes(), [enabled, auto]);
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => writes().length === 3 && await tv.page.getByRole("alert").count() === 1, "retry failed");
        assert.equal(await tv.focused(), "retry");
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("button", { name: "Next episode, Ask", disabled: false }).waitFor();
        assert.equal(await tv.focused(), "next-episode");
        assert.equal(await tv.page.getByRole("alert").count(), 0);
        assert.deepEqual(writes(), [enabled, auto, auto, auto]);
    } finally { await tv.page.context().close(); }
});

test("Playback reset ignores hardware, subtitle and inherited choices", async () => {
    const { tv, settings } = await setup(true);
    settings.hdrRows = settings.remainingRows = true;
    settings.profile().set(QUALITY_KEY, "720p");
    const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const device = settings.device("p-owner", deviceId);
    device.set(HDR_KEY, false);
    device.set("playback.subtitle_appearance", { fontSize: "small" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const reset = tv.page.locator('[data-focus="reset-playback"]');
        assert.equal(await reset.count(), 0);
        await tv.page.locator('[data-focus="bitrate"]').click();
        await tv.page.getByRole("radio", { name: "6 Mbps", exact: true }).click();
        await reset.click();
        const dialog = tv.page.getByRole("alertdialog", { name: "Reset playback for this device?" });
        await dialog.getByText("Clears this device’s playback overrides. Subtitles and hardware settings stay as they are.").waitFor();
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await reset.count(), 0);
        assert.equal(await tv.focused(), "hdr");
        assert.deepEqual(tv.fake.requests.filter(r => r.method === "DELETE").map(r => r.path), [`/settings/values/${BITRATE_KEY}?scope=profile_device`]);
        assert.equal(device.get(HDR_KEY), false);
        assert.deepEqual(device.get("playback.subtitle_appearance"), { fontSize: "small" });
        assert.equal(settings.profile().get(QUALITY_KEY), "720p");
    } finally { await tv.page.context().close(); }
});

for (const failure of [undefined, QUALITY_KEY, BITRATE_KEY]) test(
    failure === BITRATE_KEY ? "Playback profile reset retries the remaining overrides after a partial failure"
        : `Playback profile reset confirms and clears device overrides with retry=${failure !== undefined}`,
    async () => {
    const { tv, settings } = await setup(true);
    settings.profile().set(QUALITY_KEY, "720p");
    const deviceId = tv.fake.requests.find(request => request.headers['x-silo-device-id'])?.headers['x-silo-device-id'];
    assert.ok(deviceId);
    const device = settings.device('p-owner', deviceId);
    device.set(QUALITY_KEY, "1080p");
    device.set(BITRATE_KEY, 1500);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.getByRole('button', { name: 'Reset playback for this device', exact: true }).click();
        const alertDialog = tv.page.getByRole('alertdialog');
        await alertDialog.waitFor();
        assert.equal(await tv.page.locator('.dialog-behind').count(), 1);
        assert.equal(await tv.focused(), 'cancel-playback-reset');
        await tv.remote(39);
        assert.equal(await tv.focused(), 'confirm-playback-reset');
        assert.equal(await alertDialog.getByRole('button', { name: 'Reset', exact: true }).count(), 1);
        await tv.remote(37);
        assert.equal(await tv.focused(), 'cancel-playback-reset');
        const playbackLayout = await tv.page.evaluate(() => {
            const confirm = document.querySelector('[data-focus="confirm-playback-reset"]');
            const cancel = document.querySelector('[data-focus="cancel-playback-reset"]');
            if (confirm === null || cancel === null) return null;
            return {
                confirmLeft: confirm.getBoundingClientRect().left,
                cancelLeft: cancel.getBoundingClientRect().left,
                confirmColor: getComputedStyle(confirm).color,
                destructive: confirm.classList.contains('skyline-destructive'),
            };
        });
        assert.ok(playbackLayout !== null && playbackLayout.confirmLeft > playbackLayout.cancelLeft);
        assert.equal(playbackLayout.destructive, true);
        assert.equal(playbackLayout.confirmColor, 'rgb(255, 69, 58)');
        await tv.remote(10009);
        assert.equal(await tv.focused(), "reset-playback");
        assert.equal(device.get(QUALITY_KEY), '1080p');
        await tv.page.getByRole('button', { name: 'Reset playback for this device', exact: true }).click();
        if (failure !== undefined) tv.fake.script(`/settings/values/${failure}?scope=profile_device`, problem(503, 'unavailable', 'Try again'));
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        if (failure !== undefined) {
            await alertDialog.getByRole('button', { name: 'Check and retry', exact: true }).waitFor();
            if (failure === BITRATE_KEY) {
                assert.equal(device.has(QUALITY_KEY), false);
                assert.equal(device.get(BITRATE_KEY), 1500);
            }
            assert.equal(await tv.page.locator('[data-focus="confirm-playback-reset"]').getAttribute('aria-disabled'), 'true');
            const alertErrorColor = await alertDialog.locator('[role="alert"]').evaluate(node => getComputedStyle(node).color);
            assert.equal(alertErrorColor, 'rgb(255, 105, 97)');
            await tv.remote(37);
            assert.equal(await tv.focused(), 'cancel-playback-reset');
            await tv.remote(39);
            assert.equal(await tv.focused(), 'retry');
            await tv.remote(37);
            assert.equal(await tv.focused(), 'cancel-playback-reset');
            await tv.remote(37);
            assert.equal(await tv.focused(), 'cancel-playback-reset', 'skipDisabled keeps Left on Cancel');
            await tv.remote(39);
            assert.equal(await tv.focused(), 'retry');
            await tv.jump(5000);
            await tv.page.keyboard.press("Enter");
        }
        await tv.eventually(async () => !device.has(QUALITY_KEY) && !device.has(BITRATE_KEY), 'device playback reset');
        assert.equal(settings.profile().get(QUALITY_KEY), '720p');
        const deletes = tv.fake.requests.filter(r => r.method === 'DELETE');
        assert.ok(deletes.every(r => r.path.includes('scope=profile_device')));
        if (failure === BITRATE_KEY) assert.equal(deletes.filter(r => r.path.includes(QUALITY_KEY)).length, 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Cancelling a partial Playback reset lets the next reset clear the new device override", async () => {
    const { tv, settings } = await setup(true);
    const profile = settings.profile();
    profile.set(QUALITY_KEY, "720p");
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const device = settings.device("p-owner", deviceId);
    device.set(QUALITY_KEY, "1080p");
    device.set(BITRATE_KEY, 1500);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const reset = tv.page.getByRole("button", { name: "Reset playback for this device", exact: true });
        const dialog = tv.page.getByRole("alertdialog", { name: "Reset playback for this device?" });
        const confirm = dialog.getByRole("button", { name: "Reset", exact: true });
        await reset.click();
        tv.fake.script(`/settings/values/${BITRATE_KEY}?scope=profile_device`, problem(503, "unavailable", "Try again"));
        await confirm.click();
        await dialog.getByRole("button", { name: "Check and retry", exact: true }).waitFor();
        assert.equal(device.has(QUALITY_KEY), false);
        assert.equal(device.get(BITRATE_KEY), 1500);

        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        const retry = tv.page.locator(".settings-pane").getByRole("button", { name: "Check and retry", exact: true });
        const qualityRow = tv.page.locator('[data-focus="quality"]:not([aria-disabled="true"])');
        await tv.jump(5000);
        await retry.click();
        await qualityRow.waitFor();
        assert.equal(device.has(BITRATE_KEY), false);

        await qualityRow.click();
        const quality = tv.page.getByRole("radio", { name: "480p", exact: true });
        await quality.click();
        await quality.waitFor({ state: "detached" });
        assert.equal(device.get(QUALITY_KEY), "480p");
        assert.equal(profile.get(QUALITY_KEY), "720p");

        const requestsBefore = tv.fake.requests.length;
        await reset.click();
        await confirm.click();
        await dialog.waitFor({ state: "detached" });
        const deletes = tv.fake.requests.slice(requestsBefore).filter(request => request.method === "DELETE");
        assert.deepEqual(deletes.map(request => request.path), [`/settings/values/${QUALITY_KEY}?scope=profile_device`]);
        assert.equal(device.has(QUALITY_KEY), false);
        assert.equal(device.has(BITRATE_KEY), false);
        assert.equal(profile.get(QUALITY_KEY), "720p");
    } finally { await tv.page.context().close(); }
});

test("Playback reset alert grows for long wrapped button labels without vertical clipping", async () => {
    const { tv, settings } = await setup(true);
    settings.device('p-owner', tv.fake.requests.find(r => r.headers['x-silo-device-id'])!.headers['x-silo-device-id']!).set(QUALITY_KEY, "1080p");
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.getByRole('button', { name: 'Reset playback for this device', exact: true }).click();
        const fit = await tv.page.locator('[data-focus="confirm-playback-reset"]').evaluate(node => {
            node.textContent = "Використовувати налаштування профілю";
            const style = getComputedStyle(node);
            return { clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, minHeight: style.minHeight };
        });
        assert.equal(fit.minHeight, "66px");
        assert.ok(fit.scrollHeight <= fit.clientHeight, JSON.stringify(fit));
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Subtitle appearance reset uses the Settings confirmation for profile and device scopes with retry", async () => {
    const { tv, settings } = await setup(true);
    settings.remainingRows = true;
    settings.profile().set("playback.subtitle_appearance", { fontSize: "small", position: "bottom" });
    const deviceId = tv.fake.requests.find(request => request.headers['x-silo-device-id'])?.headers['x-silo-device-id'];
    assert.ok(deviceId);
    let held: { release(): void } | undefined;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await tv.page.getByRole("button", { name: "Reset subtitle style", exact: true }).click();
        const alertDialog = tv.page.getByRole("alertdialog");
        await alertDialog.waitFor();
        assert.equal(await tv.page.locator(".dialog-behind").count(), 1);
        assert.equal(await tv.focused(), "cancel");
        assert.equal(await alertDialog.getByText("Reset subtitle style?", { exact: true }).count(), 1);
        assert.equal(await alertDialog.getByText("This restores this profile's subtitle appearance to the defaults on all devices.", { exact: true }).count(), 1);
        const appearanceLayout = await tv.page.evaluate(() => {
            const confirm = document.querySelector('[data-focus="reset"]');
            const cancel = document.querySelector('[data-focus="cancel"]');
            if (confirm === null || cancel === null) return null;
            return {
                confirmLeft: confirm.getBoundingClientRect().left,
                cancelLeft: cancel.getBoundingClientRect().left,
                confirmColor: getComputedStyle(confirm).color,
                destructive: confirm.classList.contains("skyline-destructive"),
            };
        });
        assert.ok(appearanceLayout !== null && appearanceLayout.confirmLeft > appearanceLayout.cancelLeft);
        assert.equal(appearanceLayout.destructive, true);
        assert.equal(appearanceLayout.confirmColor, "rgb(255, 69, 58)");
        await tv.remote(10009);
        assert.equal(await alertDialog.count(), 0);
        assert.equal(await tv.focused(), "reset-appearance");
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "small", position: "bottom" });
        await tv.page.getByRole("switch", { name: "This device only", exact: true }).click();
        await tv.eventually(async () => await tv.page.getByRole("switch", { name: "This device only", exact: true }).getAttribute("aria-checked") === "true", "device override enabled");
        await tv.page.getByRole("button", { name: "Reset subtitle style", exact: true }).click();
        await alertDialog.waitFor();
        assert.equal(await alertDialog.getByText("This restores this TV's subtitle appearance to the defaults.", { exact: true }).count(), 1);
        tv.fake.script(`/settings/values/playback.subtitle_appearance?scope=profile_device`, problem(503, "unavailable", "Try again"));
        held = tv.fake.hold("/settings/values/playback.subtitle_appearance", true);
        await tv.remote(39);
        assert.equal(await tv.focused(), "reset");
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator('[data-focus="cancel"]').getAttribute("aria-disabled") === "true", "Cancel disabled while reset is in flight");
        assert.equal(await alertDialog.getByRole("status").textContent(), "Saving…");
        assert.equal(await tv.down(10009), true, "Back is consumed during appearance reset");
        await tv.up(10009);
        assert.equal(await alertDialog.count(), 1, "Back is ignored while appearance reset is in flight");
        held.release();
        await alertDialog.getByRole("button", { name: "Check and retry", exact: true }).waitFor();
        assert.equal(await alertDialog.locator('[role="alert"]').evaluate(node => getComputedStyle(node).color), "rgb(255, 105, 97)");
        await tv.remote(37);
        assert.equal(await tv.focused(), "cancel");
        await tv.remote(39);
        assert.equal(await tv.focused(), "retry");
        await tv.jump(5000);
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="reset-appearance"]').waitFor();
        assert.equal(await alertDialog.count(), 0);
        assert.equal(await tv.focused(), "reset-appearance");
        assert.equal(JSON.stringify(settings.device("p-owner", deviceId).get("playback.subtitle_appearance")).includes('"fontSize":"large"'), true);
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "small", position: "bottom" });
        assert.deepEqual(tv.console, []);
    } finally { held?.release(); await tv.page.context().close(); }
});

test("Playback reset alert shows Saving status in flight and clears stale reset queue after Reload settings", async () => {
    const { tv, settings } = await setup(true);
    settings.bufferingRows = true;
    settings.profile().set(QUALITY_KEY, "720p");
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const device = settings.device("p-owner", deviceId);
    device.set(QUALITY_KEY, "1080p");
    device.set("playback.buffering_quality_mode", "never");
    let held: { release(): void } | undefined;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.getByRole("button", { name: "Reset playback for this device", exact: true }).click();
        const alertDialog = tv.page.getByRole("alertdialog");
        await alertDialog.waitFor();
        tv.fake.script(`/settings/values/${QUALITY_KEY}?scope=profile_device`, problem(403, "forbidden", "Denied"));
        held = tv.fake.hold(`/settings/values/${QUALITY_KEY}`, true);
        await tv.remote(39);
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator('[data-focus="cancel-playback-reset"]').getAttribute("aria-disabled") === "true", "Cancel disabled while playback reset is in flight");
        assert.equal(await alertDialog.getByRole("status").textContent(), "Saving…");
        assert.equal(await tv.down(10009), true, "Back is consumed during Playback reset");
        await tv.up(10009);
        assert.equal(await alertDialog.count(), 1);
        held.release();
        await alertDialog.getByRole("button", { name: "Reload settings", exact: true }).waitFor();

        // Scope changes on the server before Reload settings: QUALITY_KEY becomes profile-only, while buffering remains profile_device.
        settings.devicePlayback = false;
        await alertDialog.getByRole("button", { name: "Reload settings", exact: true }).click();
        await tv.eventually(async () => await alertDialog.getByRole("button", { name: "Reload settings", exact: true }).count() === 0, "reload completed");

        const requestsBefore = tv.fake.requests.length;
        await alertDialog.getByRole("button", { name: "Reset", exact: true }).click();
        await tv.eventually(async () => !device.has("playback.buffering_quality_mode"), "remaining device override cleared");
        const newDeletes = tv.fake.requests.slice(requestsBefore).filter(r => r.method === "DELETE").map(r => r.path);
        assert.equal(newDeletes.some(path => path.includes(QUALITY_KEY)), false, `unexpected delete for ${QUALITY_KEY}: ${newDeletes.join(", ")}`);
        assert.equal(settings.profile().get(QUALITY_KEY), "720p");
        assert.deepEqual(tv.console, []);
    } finally { held?.release(); await tv.page.context().close(); }
});

test("Subtitles warns on low legibility below the preview and previews Font Family on focus", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await tv.page.locator(".settings-low-legibility").count(), 0);

        await tv.page.getByRole("button", { name: /Background Style/ }).click();
        await tv.page.getByRole("radio", { name: "Drop Shadow", exact: true }).click();
        await tv.page.locator('[data-focus="appearance-fontColor"]').focus();
        for (let step = 0; step < 8; step++) await tv.remote(39);
        const warning = tv.page.locator(".settings-low-legibility");
        await warning.waitFor();
        assert.equal(await warning.textContent(), "Low legibility — very transparent or dark text without a box or outline can be hard to read.");
        const ordered = await tv.page.evaluate(() => {
            const preview = document.querySelector(".settings-dock .settings-subtitle-preview");
            const footer = document.querySelector(".settings-dock .settings-low-legibility");
            const toggle = document.querySelector('[data-focus="subtitle-device"]');
            const follows = (a: Element | null, b: Element | null): boolean => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
            return follows(preview, footer) && follows(toggle, preview);
        });
        assert.equal(ordered, true);

        await tv.page.getByRole("button", { name: /Background Style/ }).click();
        await tv.page.getByRole("radio", { name: "Box", exact: true }).click();
        await warning.waitFor({ state: "detached" });

        await tv.page.locator('[data-focus="appearance-textOpacity"]').focus();
        for (let step = 0; step < 15; step++) await tv.remote(37);
        await warning.waitFor();
        await tv.eventually(async () => JSON.stringify(settings.profile().get("playback.subtitle_appearance"))?.includes('"textOpacity":25') === true, "25% opacity saved");
        for (let step = 0; step < 15; step++) await tv.remote(39);
        await warning.waitFor({ state: "detached" });
        await tv.eventually(async () => JSON.stringify(settings.profile().get("playback.subtitle_appearance"))?.includes('"textOpacity":100') === true && tv.pendingReplies === 0, "100% opacity saved");
        await tv.page.locator('[data-focus="appearance-textOpacity"]:not([aria-disabled])').waitFor();

        const requestsBefore = tv.fake.requests.length;
        await tv.page.getByRole("button", { name: /Font Family/ }).click();
        const dialog = tv.page.getByRole("dialog", { name: "Font Family" });
        await dialog.waitFor();
        assert.equal(await dialog.locator(".settings-subtitle-preview").count(), 1);
        assert.deepEqual(await dialog.getByRole("radio").evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label"))), ["Sans-serif", "Serif", "Monospace"]);
        assert.deepEqual(await dialog.locator(".settings-font-sample").allTextContents(), ["Subtitle sample", "Subtitle sample", "Subtitle sample"]);
        assert.deepEqual(await dialog.locator(".settings-font-sample").evaluateAll(nodes => nodes.map(node => (node as HTMLElement).style.fontFamily)), ["Inter, sans-serif", "serif, sans-serif", "monospace, sans-serif"]);
        const previewFont = (): Promise<string> => dialog.locator(".settings-subtitle-preview span").evaluate(node => (node as HTMLElement).style.fontFamily);
        assert.equal(await previewFont(), "Inter, sans-serif");
        await tv.remote(40);
        assert.equal(await tv.focused(), "choice:serif");
        assert.equal(await previewFont(), "serif, sans-serif");
        await tv.remote(40);
        assert.equal(await tv.focused(), "choice:monospace");
        assert.equal(await previewFont(), "monospace, sans-serif");
        assert.equal(tv.fake.requests.length, requestsBefore, "moving focus in Font Family issues zero network requests");
        await tv.remote(10009);
        await dialog.waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "appearance-fontFamily");
        assert.equal(await tv.page.locator(".settings-dock .settings-subtitle-preview span").evaluate(node => (node as HTMLElement).style.fontFamily), "Inter, sans-serif");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const count of [2, 3]) test(`Settings fits a short list of ${count} quality options`, async () => {
    const { tv, settings } = await setup();
    try {
        const contract = fixture("settings_contract_ok");
        const definitions = contract.definitions as { key: string; value_schema: { values: unknown[] } }[];
        const quality = definitions.find(def => def.key === QUALITY_KEY)!;
        quality.value_schema.values.length = count - 1; // The first row is Use Profile Setting.
        tv.fake.script("/settings/contract", { status: 200, body: { ...contract, revision: settings.revision } });
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="quality"]').click();
        await assertPickerFits(tv, count);
    } finally { await tv.page.context().close(); }
});

test("Settings swatches and sliders adjust in place while choice pickers keep measured focus bounds", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    settings.profile().set("playback.subtitle_appearance", { textOutline: true });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        for (const key of ["fontColor", "backgroundColor", "textOutlineColor", "textOpacity"]) {
            const row = tv.page.locator(`[data-focus="appearance-${key}"]`);
            if (key.endsWith("Color")) assert.ok(await row.locator(".settings-swatch").count() > 0);
            else assert.equal(await row.locator(".settings-slider").count(), 1);
            await row.focus();
            await tv.page.keyboard.press("Enter");
            assert.equal(await tv.page.getByRole("dialog").count(), 0, `${key} has no Select picker`);
            assert.equal(await tv.focused(), "appearance-" + key);
        }
        for (const key of ["fontSize", "backgroundStyle", "position"]) {
            const row = tv.page.locator(`[data-focus="appearance-${key}"]`);
            await row.click();
            await tv.jump(350);
            const dialog = tv.page.getByRole("dialog");
            const selected = dialog.getByRole("radio", { checked: true });
            assert.equal(await selected.evaluate(node => node === document.activeElement), true);
            assert.equal(await dialog.locator(".settings-swatch").count(), 0);
            const box = (await selected.boundingBox())!;
            // The rounded focus fill measures 690 × 65 inside the scaled CSS box.
            assert.deepEqual([Math.round(box.width), Math.round(box.height)], [692, 66]);
            if (key === "fontSize") {
                await assertPickerFits(tv, 5);
                assert.equal(Math.round((await dialog.boundingBox())!.height), 566);
                assert.ok(Math.abs(box.y - 566) <= 1, JSON.stringify(box));
            }
            await tv.remote(10009);
            assert.equal(await tv.focused(), "appearance-" + key);
        }
    } finally { await tv.page.context().close(); }
});

test("measured Settings pickers centre the selected choice and privacy handoff", async () => {
    const { tv, settings } = await setup(true);
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="remember-profile"]').click();
        assert.equal(await tv.page.getByRole("dialog").count(), 1);
        assert.equal(await tv.page.getByRole("radio", { checked: true }).evaluate(node => node === document.activeElement), true);
        assert.equal(await tv.page.getByRole("dialog").getByText("Show Who's Watching whenever you return to Auger.", { exact: true }).count(), 1);
        assert.equal(await tv.page.locator('.settings-checkmark').count(), 1);
        const offset = await tv.page.locator(".settings-checkmark").evaluate(node => {
            const mark = node.getBoundingClientRect(), option = node.parentElement!.getBoundingClientRect();
            return mark.top + mark.height / 2 - (option.top + option.height / 2);
        });
        assert.ok(Math.abs(offset) < 1, `checkmark offset ${offset}`);
        const check = (await tv.page.locator(".settings-checkmark").boundingBox())!;
        assert.ok(Math.abs(check.x - 1254) <= 1, `checkmark x ${check.x}`);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "remember-profile");
        assert.equal(await tv.page.locator('[data-focus="settings-back"]').count(), 0);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="quality"]').click();
        assert.equal(await tv.page.locator('.settings-modal [data-focus]').first().getAttribute("data-focus"), "reset");
        assert.equal(await tv.focused(), "reset");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.locator('[data-focus="privacy"]').click();
        assert.equal(await tv.page.getByRole("dialog").count(), 1);
        assert.deepEqual(await tv.page.getByRole("dialog").evaluate(node => [node.clientWidth, node.clientHeight]), [1152, 468]);
        assert.equal(await tv.focused(), "back", "Privacy Done keeps initial focus inside the text column");
        assert.equal(await tv.page.locator('.settings-privacy-copy [data-focus="back"]').count(), 1);
        const hand = await tv.page.locator('.settings-privacy-copy > svg path').evaluate(node => {
            const bounds = (node as SVGGraphicsElement).getBBox();
            return { y: bounds.y, height: bounds.height };
        });
        assert.ok(hand.y >= 0 && hand.y + hand.height <= 24, "the hand stays inside its icon viewBox");
        assert.equal(await tv.page.getByText("Scan this code with your phone or tablet to read Silo's privacy policy.", { exact: true }).count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "privacy");
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="still-watching"]').click();
        await tv.page.getByRole("radio", { name: "20 episodes", exact: true }).click();
        await tv.page.locator('[data-focus="still-watching"]').click();
        const selected = tv.page.getByRole("radio", { name: "20 episodes", exact: true });
        const inList = async (): Promise<boolean> => selected.evaluate(node => {
            const list = node.closest(".settings-modal-options");
            if (list === null) return false;
            const bounds = node.getBoundingClientRect();
            const viewport = list.getBoundingClientRect();
            return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
        });
        await tv.jump(250);
        assert.equal((await tv.page.getByRole("dialog").boundingBox())!.height, 760);
        assert.equal(await inList(), true, "selected option opens inside its scroll viewport");
        for (let index = 0; index < 20; index++) await tv.remote(38);
        for (let index = 0; index < 20; index++) await tv.remote(40);
        await tv.jump(250);
        assert.equal(await tv.focused(), "still-watching:20");
        assert.equal(await inList(), true, "remote movement reveals the last option");
    } finally { await tv.page.context().close(); }
});

for (const openPrivacy of [false, true]) test(openPrivacy
    ? "a delayed poster save leaves the Privacy dialog and its focus intact"
    : "a settling poster save preserves navigation after leaving its row", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const held = tv.fake.hold("/settings/values/ui.card_presentation", true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        await tv.page.locator('[data-focus="poster-size"]').focus();
        await tv.remote(39);
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "PUT" && request.path.includes("ui.card_presentation")), "poster save waiting");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.locator('[data-focus="privacy"]').focus();
        const privacy = tv.page.getByRole("dialog", { name: "Privacy Policy" });
        if (openPrivacy) {
            await tv.page.keyboard.press("Enter");
            await privacy.waitFor();
        }
        const pane = await tv.page.locator(".settings-pane").elementHandle();
        held.release();
        await tv.eventually(async () => settings.device("p-owner", "client:tv").has("ui.card_presentation"), "poster save settled");
        await tv.page.getByRole("status").waitFor({ state: "detached" });
        await tv.page.waitForFunction(node => node !== null && !node.isConnected, pane);
        await tv.jump(0);
        if (openPrivacy) {
            assert.equal(await privacy.count(), 1);
            assert.equal(await tv.focused(), "back");
            await tv.page.keyboard.press("Enter");
        }
        assert.equal(await tv.focused(), "privacy");
    } finally { held.release(); await tv.page.context().close(); }
});

for (const retry of [false, true]) test(`a delayed Poster Size ${retry ? "retry" : "save"} leaves the current Profile Selection option focused`, async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const path = "/settings/values/ui.card_presentation?scope=profile_client";
    const writes = () => tv.fake.requests.filter(request => request.method === "PUT" && request.path === path);
    let held: { release(): void } | undefined;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        // Right steps from Standard to Large directly on the row.
        const large = tv.page.locator('[data-focus="poster-size"]');
        if (retry) {
            tv.fake.script(path, problem(503, "unavailable", "Try again"));
            await large.focus();
            await tv.remote(39);
            await tv.page.getByRole("alert").waitFor();
            assert.equal(writes().length, 1);
        }
        held = tv.fake.hold(path, true);
        if (retry) {
            await tv.page.getByRole("button", { name: "Check and retry" }).click();
        } else {
            await large.focus();
            await tv.remote(39);
        }
        await tv.eventually(async () => writes().length === (retry ? 2 : 1), "poster write pending");
        if (retry) await large.focus();
        assert.equal(await tv.focused(), "poster-size");
        await tv.page.keyboard.press("Enter");
        await tv.jump(0);
        assert.equal(writes().length, retry ? 2 : 1, "a pending write blocks the same row");
        await tv.page.locator('[data-focus="general"]').click();
        await tv.page.locator('[data-focus="remember-profile"]').click();
        await tv.remote(40);
        assert.equal(await tv.focused(), "launch:afterOneHour");
        const dialog = tv.page.getByRole("dialog", { name: "Profile Selection" });
        const before = await dialog.elementHandle();
        held.release();
        await tv.page.waitForFunction(node => node !== null && !node.isConnected, before);
        assert.equal(await dialog.count(), 1);
        assert.equal(await tv.focused(), "launch:afterOneHour");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "remember-profile");
        await tv.page.locator('[data-focus="appearance"]').click();
        await tv.page.getByRole("button", { name: /Poster Size.*Large/ }).waitFor();
        assert.equal(await tv.page.getByRole("alert").count(), 0);
        assert.equal(writes().length, retry ? 2 : 1);
        assert.deepEqual(tv.console, []);
    } finally { held?.release(); await tv.page.context().close(); }
});

test("appearance edits reject an intervening change instead of replacing unrelated fields", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    settings.profile().set("playback.subtitle_appearance", { fontSize: "small" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await tv.page.locator('[data-focus="appearance-fontColor"]').focus();
        settings.profile().set("playback.subtitle_appearance", { fontSize: "large" });
        await tv.remote(39);
        await tv.page.getByRole("alert").filter({ hasText: "The setting changed on another device." }).waitFor();
        assert.deepEqual(settings.profile().get("playback.subtitle_appearance"), { fontSize: "large" });
        assert.equal(tv.fake.requests.filter(request => request.method === "PUT" && request.path.includes("subtitle_appearance")).length, 0);
    } finally { await tv.page.context().close(); }
});

test("poster controls are omitted and Server Support is shown when the server cannot support synced interface settings", async () => {
    for (const missing of ["revision", "family", "batch", "shortcuts", "scope"] as const) {
        const { tv, settings } = await setup();
        settings.remainingRows = true;
        if (missing === "revision") settings.revision = 4;
        if (missing === "family") settings.clientFamilies = [];
        if (missing === "batch") settings.supportsBatchedEffective = false;
        if (missing === "shortcuts") settings.supportsAtomicShortcuts = false;
        if (missing === "scope") settings.scopes = ["profile", "profile_device"];
        try {
            await openSettings(tv);
            await tv.page.locator('[data-focus="appearance"]').click();
            assert.equal(await tv.page.locator('[data-focus="poster-size"]').count(), 0);
            const headers = await tv.page.locator(".settings-pane .settings-section-header").allTextContents();
            assert.ok(headers.includes("SERVER SUPPORT"), missing);
            assert.equal(headers.includes("CARDS"), false, "no empty poster section");
            await tv.page.getByText("Update this Silo server to use synced interface settings.", { exact: true }).waitFor();
            await tv.page.locator('[data-focus="playback"]').click();
            await tv.page.locator('[data-focus="quality"]').waitFor();
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});

test("Show Advisory Age controls the detail badge when the server supplies an age", async () => {
    for (const enabled of [false, true]) {
        const { tv, settings } = await setup();
        settings.profile().set("catalog.show_advisory_age", enabled);
        await tv.page.route("**/catalog/items/movie%3Am0001*", async route => { await route.fulfill({ status: 200, json: { ...fixture("get_catalog_item_ok"), content_id: "movie:m0001", advisory_age: 13 } }); });
        try {
            await tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').focus();
            await tv.page.keyboard.press("Enter");
            await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
            const chip = tv.page.locator(".details-editorial [data-advisory-age]");
            if (enabled) {
                await chip.waitFor();
                assert.equal(await chip.textContent(), "13+");
                assert.equal(await tv.page.locator(".details-editorial .browse-meta").count(), 1);
            } else {
                await tv.page.locator(".details-editorial .browse-meta").waitFor();
                assert.equal(await chip.count(), 0);
            }
        } finally { await tv.page.context().close(); }
    }
});

test("Use Synced TV Settings appears under Sync Source above Cards and removes only the older poster device override", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    settings.device("p-owner", deviceId).set("ui.card_presentation", { poster_size: "compact", caption: "title_metadata" });
    settings.device("p-owner", "client:tv").set("ui.card_presentation", { poster_size: "large", caption: "title_metadata" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        assert.equal(await tv.page.locator('[data-focus="poster-size"]').getAttribute("aria-disabled"), "true");
        assert.equal(await tv.page.locator('[data-focus="poster-profile-default"]').count(), 0);
        await tv.page.locator('[data-focus="use-synced-tv"]').focus();
        const layout = await tv.page.evaluate(() => {
            const headers = [...document.querySelectorAll(".settings-pane .settings-section-header")].map(node => node.textContent);
            const syncSource = [...document.querySelectorAll(".settings-pane .settings-section-header")].find(node => node.textContent === "SYNC SOURCE");
            const cards = [...document.querySelectorAll(".settings-pane .settings-section-header")].find(node => node.textContent === "CARDS");
            const button = document.querySelector('[data-focus="use-synced-tv"]');
            const footer = document.querySelector(".settings-help-text");
            const poster = document.querySelector('[data-focus="poster-size"]');
            const follows = (a: Element | null | undefined, b: Element | null | undefined): boolean => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
            return {
                headers,
                footerText: footer?.textContent,
                syncedBeforeCards: follows(syncSource, button) && follows(button, cards) && follows(cards, poster),
            };
        });
        assert.equal(layout.syncedBeforeCards, true, JSON.stringify(layout));
        assert.equal(layout.footerText, "This TV has older device-specific settings. Clear them to use the TV-family choices shared by this profile.");
        assert.equal(await tv.page.getByText("SERVER SUPPORT", { exact: true }).count(), 0);
        await tv.page.locator('[data-focus="use-synced-tv"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => !settings.device("p-owner", deviceId).has("ui.card_presentation"), "older device override cleared");
        await tv.page.locator('[data-focus="use-synced-tv"]').waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "poster-size");
        assert.equal(await tv.page.locator('[data-focus="poster-size"]').getAttribute("aria-disabled"), null);
        assert.equal(await tv.page.locator('[data-focus="poster-size"] [aria-current]').textContent(), "Large");
        assert.equal(settings.device("p-owner", "client:tv").has("ui.card_presentation"), true);
        assert.equal(await tv.page.locator('[data-focus="use-synced-tv"]').count(), 0);
        assert.equal(await tv.page.getByText("SYNC SOURCE", { exact: true }).count(), 0);
        assert.equal(await tv.page.getByRole("button", { name: "Use Profile Default", exact: true }).count(), 1);
        await tv.page.getByRole("button", { name: "Use Profile Default", exact: true }).click();
        await tv.eventually(async () => !settings.device("p-owner", "client:tv").has("ui.card_presentation"), "TV-family override cleared");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("a poster size overridden on this TV is disabled and drawn at full brightness, as on Apple TV", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    settings.device("p-owner", deviceId).set("ui.card_presentation", { poster_size: "compact", caption: "title_metadata" });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        await assertDisabledRowsFullBrightness(tv, ["poster-size"]);
    } finally { await tv.page.context().close(); }
});

test("rows disabled while a save is in flight are drawn at full brightness, as on Apple TV", async () => {
    const { tv } = await setup();
    const held = tv.fake.hold("/settings/values/ui.title_art", true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        await tv.page.getByRole("switch", { name: "Show Title Art", exact: true }).click();
        await tv.eventually(async () => tv.fake.requests.some(request => request.method === "PUT" && request.path.includes("ui.title_art")), "title art save waiting");
        await assertDisabledRowsFullBrightness(tv, ["title-art", "title-art-all"]);
    } finally { held.release(); await tv.page.context().close(); }
});

test("profile subtitle editors read and compare profile values while narrower overrides remain active", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    settings.profile().set(SUBTITLE_LANGUAGE_KEY, "en");
    settings.profile().set(SUBTITLE_MODE_KEY, "always");
    settings.profile().set(SHOW_FORCED_KEY, false);
    settings.overrides.set(SUBTITLE_LANGUAGE_KEY, "fr");
    settings.overrides.set(SUBTITLE_MODE_KEY, "off");
    settings.overrides.set(SHOW_FORCED_KEY, true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await tv.page.locator('[data-focus="subtitle-language"] .settings-row-value').textContent(), "en");
        assert.equal(await tv.page.locator('[data-focus="subtitle-mode"] [aria-current]').textContent(), "Always");
        assert.equal(await tv.page.locator('[data-focus="subtitle-forced"]').getAttribute("aria-checked"), "false");
        await tv.page.locator('[data-focus="subtitle-language"]').click();
        assert.equal(await tv.page.getByRole("radio", { name: "en", exact: true }).getAttribute("aria-checked"), "true");
        await tv.page.getByRole("radio", { name: "fr", exact: true }).click();
        await tv.page.locator('[data-focus="subtitle-language"]').waitFor();
        assert.equal(settings.profile().get(SUBTITLE_LANGUAGE_KEY), "fr", "a value equal to the override still updates the profile");
        await tv.page.locator('[data-focus="subtitle-mode"]').click();
        await tv.page.getByRole("radio", { name: "Off", exact: true }).click();
        await tv.page.locator('[data-focus="subtitle-mode"]:not([aria-disabled])').waitFor();
        assert.equal(settings.profile().get(SUBTITLE_MODE_KEY), "off");
        await tv.page.locator('[data-focus="subtitle-forced"]').click();
        await tv.eventually(async () => settings.profile().get(SHOW_FORCED_KEY) === true, "toggle the profile value");
        assert.equal(settings.overrides.get(SUBTITLE_LANGUAGE_KEY), "fr");
        assert.equal(settings.overrides.get(SUBTITLE_MODE_KEY), "off");
        assert.equal(settings.overrides.get(SHOW_FORCED_KEY), true);
        await tv.page.getByText(/Override active/).waitFor();
    } finally { await tv.page.context().close(); }
});

async function helpFor(tv: Tv, key: string): Promise<string | null> {
    await tv.page.locator(`[data-focus="${key}"]`).focus();
    return tv.page.locator(".settings-help-text").textContent();
}

test("Profile Selection caption follows the chosen launch behavior", async () => {
    const { tv } = await setup();
    const captions = {
        "Every Time": "Show Who's Watching whenever you return to Auger.",
        "After 1 Hour": "Show Who's Watching when you've been away from Auger for 1 hour.",
        "After 12 Hours": "Show Who's Watching when you've been away from Auger for 12 hours.",
        Automatic: "Use the profile selected for the current TV user. A protected profile can reopen without asking for its PIN.",
    } as const;
    try {
        await openSettings(tv);
        const caption = () => helpFor(tv, "remember-profile");
        assert.equal(await caption(), captions["Every Time"]);
        for (const [name, text] of Object.entries(captions)) {
            if (name === "Every Time") continue;
            await tv.page.locator('[data-focus="remember-profile"]').click();
            if (name === "Automatic") {
                assert.equal(await tv.page.getByRole("dialog").locator(".settings-option-detail").nth(0).textContent(), text);
            }
            await tv.page.getByRole("radio", { name, exact: true }).click();
            await tv.eventually(async () => await caption() === text, `${name} caption`);
        }
    } finally { await tv.page.context().close(); }
});

test("Settings pane spacing matches Apple's section gaps", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    try {
        await openSettings(tv);
        const general = await tv.page.evaluate(() => {
            const header = document.querySelector(".settings-pane-header")!.getBoundingClientRect();
            const section = document.querySelector(".settings-pane > .settings-section-header")!;
            const row = document.querySelector('[data-focus="remember-profile"]')!.getBoundingClientRect();
            const paired = document.querySelector('[data-focus="remember-profile"] + [data-focus="paired-profile"]')!;
            const nextSection = document.querySelector('[data-focus="paired-profile"] + .settings-section-header')!;
            const help = document.querySelector(".settings-help")!.getBoundingClientRect();
            return {
                headerToSection: section.getBoundingClientRect().top - header.bottom,
                padding: getComputedStyle(section).padding,
                gap: row.top - section.getBoundingClientRect().bottom,
                firstRow: [row.top, row.height],
                pairedGaps: [paired.getBoundingClientRect().top - row.bottom, nextSection.getBoundingClientRect().top - paired.getBoundingClientRect().bottom],
                help: [help.x, help.y, help.width, help.height],
            };
        });
        assert.deepEqual(general, { headerToSection: 18, padding: "22px 24px 4px", gap: 8, firstRow: [264, 62], pairedGaps: [8, 8], help: [706, 918, 1028, 68] });
        await tv.page.locator('[data-focus="appearance"]').focus();
        const rowPitch = await tv.page.evaluate(() => {
            const titleArt = document.querySelector('[data-focus="title-art"]')!;
            const titleArtAll = document.querySelector('[data-focus="title-art-all"]')!;
            return titleArtAll.getBoundingClientRect().top - titleArt.getBoundingClientRect().bottom;
        });
        assert.equal(rowPitch, 8);
        await tv.page.locator('[data-focus="playback"]').click();
        const playback = await tv.page.evaluate(() => {
            const header = document.querySelector(".settings-pane > .settings-section-header");
            const row = document.querySelector('[data-focus="quality"]');
            if (!header || !row) return null;
            return { gap: row.getBoundingClientRect().top - header.getBoundingClientRect().bottom, row: row.getBoundingClientRect().top };
        });
        assert.deepEqual(playback, { gap: 8, row: 264 });
        await tv.page.locator('[data-focus="subtitles"]').click();
        const subtitles = await tv.page.evaluate(() => document.querySelector('[data-focus="subtitle-language"]')?.getBoundingClientRect().top ?? null);
        assert.equal(subtitles, 260);
    } finally { await tv.page.context().close(); }
});

test("Settings scrolls early enough to show following controls and returns to the header on Up", async () => {
    const { tv, settings } = await setup(false, undefined, true, 33);
    settings.remainingRows = settings.subtitleBrightness = settings.profileSubtitles = settings.homeOptionRows = true;
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await settled();
        const requests = tv.fake.requests.length;
        const stops = new Map<string, number>();
        for (const category of ["general", "appearance", "subtitles"]) {
            await tv.page.locator(`[data-focus="${category}"]`).focus();
            const rows = await tv.page.locator('.settings-pane [data-focus]:not([aria-disabled="true"])').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")!));
            for (const [index, key] of rows.entries()) {
                await tv.remote(index === 0 ? 39 : 40);
                await tv.jump(350);
                assert.equal(await tv.focused(), key);
                const top = await tv.page.locator(":focus").evaluate(node => Math.round(node.getBoundingClientRect().top));
                stops.set(key, top);
            }
            await tv.remote(40);
            await tv.jump(350);
            assert.equal(await tv.page.locator(":focus").evaluate(node => Math.round(node.getBoundingClientRect().top)), stops.get(rows.at(-1)!), `Down on the last ${category} row stays put`);
            for (const key of rows.slice(0, -1).reverse()) {
                await tv.remote(38);
                await tv.jump(350);
                assert.equal(await tv.focused(), key);
            }
            assert.equal(await tv.page.locator(".settings-pane").evaluate(node => node.scrollTop), 0);
            await tv.remote(10009);
            assert.equal(await tv.focused(), category);
        }
        for (const [key, target] of Object.entries({
            "theme-music": 647, "spoiler-overviews": 788, "appearance-fontColor": 631, "appearance-textOutline": 627,
            "brightness-sdr": 631, "brightness-hdr": 657, "reset-appearance": 792,
        })) {
            assert.ok(Math.abs(stops.get(key)! - target) <= 1, `${key}: y${stops.get(key)}, expected ${target}`);
        }
        assert.deepEqual(tv.fake.paths().slice(requests), []);
    } finally { await tv.page.context().close(); }
});

test("Settings rows use Apple's medium label, inset border and switches", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        const row = await tv.page.locator('[data-focus="title-art"]').evaluate(node => {
            const style = getComputedStyle(node);
            const on = getComputedStyle(node.querySelector(".settings-switch")!);
            const off = getComputedStyle(document.querySelector('[data-focus="title-art-all"] .settings-switch')!);
            return { weight: style.fontWeight, radius: style.borderRadius, stroke: style.boxShadow,
                size: [on.width, on.height], on: on.backgroundColor, off: off.backgroundColor, fill: style.backgroundColor };
        });
        assert.deepEqual(row, { weight: "500", radius: "14px", stroke: "rgba(255, 255, 255, 0.067) 0px 0px 0px 1px inset",
            size: ["64px", "34px"], on: "rgb(48, 209, 88)", off: "rgba(255, 255, 255, 0.18)", fill: "rgba(255, 255, 255, 0.043)" });
    } finally { await tv.page.context().close(); }
});

test("Title Art and Apply to All Devices each describe their own switch at both scopes", async () => {
    const { tv } = await setup();
    const checkHelp = async () => {
        assert.equal(await helpFor(tv, "title-art"), "Show logo artwork instead of plain text.");
        assert.equal(await helpFor(tv, "title-art-all"), "Use this choice everywhere on this profile.");
    };
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="appearance"]').click();
        await checkHelp();
        const scope = tv.page.getByRole("switch", { name: "Apply to All Devices", exact: true });
        await scope.click();
        await tv.eventually(async () => await scope.getAttribute("aria-checked") === "true" && tv.pendingReplies === 0, "title art on all devices");
        await checkHelp();
        const title = tv.page.getByRole("switch", { name: "Show Title Art", exact: true });
        await title.click();
        await tv.eventually(async () => await title.getAttribute("aria-checked") === "false" && tv.pendingReplies === 0, "title art off");
        await checkHelp();
    } finally { await tv.page.context().close(); }
});

test("Paired Silo Profile shows the profile this TV reopens and opens the profile picker", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        assert.equal(await tv.page.locator('.settings-section-header:first-of-type ~ [data-focus="paired-profile"]').count(), 1, "it shares the first section with Profile Selection");
        assert.equal(await tv.page.locator('[data-focus="paired-profile"] .settings-row-value').textContent(), "Not paired");
        await tv.page.locator('[data-focus="paired-profile"]').focus();
        await tv.page.locator(".settings-help").getByText("This TV user context is not set to keep separate app preferences. Auger uses the profile pairing available to the current app context, and you can change it here at any time. Ask Every Time is on, so Auger will still show Who's Watching at launch.", { exact: true }).waitFor();
        await tv.page.locator('[data-focus="remember-profile"]').click();
        await tv.page.getByRole("radio", { name: "Automatic", exact: true }).click();
        await tv.eventually(async () => await tv.page.locator('[data-focus="paired-profile"] .settings-row-value').textContent() === "Laura", "remembered profile name");
        await tv.page.locator('[data-focus="paired-profile"]').focus();
        assert.equal(await tv.page.getByText(/Ask Every Time is on/).count(), 0);
        await tv.page.locator('[data-focus="paired-profile"]').click();
        assert.equal(await tv.page.evaluate(() => window.browseHarness.chooseProfileCalls.length), 1);
        assert.equal(await tv.page.locator(".settings").count(), 0);
    } finally { await tv.page.context().close(); }
});

test("Subtitles, the profile account line and sign-out confirmation follow Apple TV", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    try {
        await openSettings(tv);
        assert.deepEqual(await tv.page.locator(".settings-categories [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["settings-profile", "general", "appearance", "playback", "subtitles", "accountServer", "supportAbout", "settings-signout"]);
        const profile = tv.page.locator('[data-focus="settings-profile"]');
        assert.equal(await profile.locator(".settings-profile-name").textContent(), "Laura");
        assert.equal(await profile.locator(".settings-profile-account").textContent(), "laura");
        await tv.page.locator('[data-focus="supportAbout"]').click();
        assert.equal(await tv.page.locator(".settings-info-row", { hasText: "App Version" }).locator(".settings-row-value").textContent(), "0.0.1");
        assert.equal(await tv.page.getByRole("button", { name: /^Support & About,/ }).count(), 1);
        assert.equal(await tv.page.locator('[data-focus="subtitles"] .settings-category-detail').textContent(), "Tracks and caption style");
        assert.equal(await tv.page.locator('[data-focus="subtitles"] .settings-category-detail').evaluate(node => getComputedStyle(node).opacity), "0.62");
        await tv.page.locator('[data-focus="subtitles"]').click();
        assert.equal(await tv.page.locator(".settings-blurb").textContent(), "Tracks and caption style");
        assert.equal(await tv.page.locator('[data-focus="subtitle-language"] .settings-row-value').textContent(), "None");
        assert.equal(await tv.page.locator('[data-focus="subtitle-mode"] [aria-current]').textContent(), "Auto");
        assert.equal(await tv.page.locator('[data-focus="subtitle-forced"]').getAttribute("aria-checked"), "true");
        await tv.page.locator('[data-focus="subtitle-language"]').focus();
        await tv.page.getByText("Used to pick a matching track when one is available. Forced subtitles cover foreign-language dialogue even when subtitles are off or set to auto.", { exact: true }).waitFor();
        await tv.page.locator('[data-focus="subtitle-language"]').click();
        await tv.page.getByRole("radio", { name: "en", exact: true }).click();
        await tv.page.locator('[data-focus="subtitle-language"]').waitFor();
        assert.equal(settings.profile().get(SUBTITLE_LANGUAGE_KEY), "en");
        assert.equal(await tv.page.locator('[data-focus="subtitle-language"] .settings-row-value').textContent(), "en");
        assert.deepEqual(await tv.page.locator('[data-focus="subtitle-mode"] .settings-segments span').allTextContents(), ["Off", "Auto", "Always"]);
        await tv.page.locator('[data-focus="subtitle-mode"]').click();
        await tv.page.getByRole("radio", { name: "Always", exact: true }).click();
        await tv.page.locator('[data-focus="subtitle-mode"]:not([aria-disabled])').waitFor();
        assert.equal(settings.profile().get(SUBTITLE_MODE_KEY), "always");
        await tv.page.locator('[data-focus="subtitle-forced"]').click();
        await tv.eventually(async () => settings.profile().get(SHOW_FORCED_KEY) === false, "forced subtitles off");
        assert.equal(tv.fake.requests.filter(request => request.method === "PUT" && request.path.startsWith(`/settings/values/${SHOW_FORCED_KEY}?scope=profile`)).length, 1);
        await tv.page.locator('[data-focus="settings-signout"]').click();
        await tv.page.getByRole("heading", { name: "Sign out of laura on this server?" }).waitFor();
        await tv.page.getByText("This account's profiles and settings leave this TV, and this server will be removed from it.", { exact: true }).waitFor();
        assert.equal(await tv.focused(), "cancel-signout");
        await assertSignOutDialog(tv.page, "Sign out of laura on this server?");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "confirm-signout");
        await tv.page.keyboard.press("ArrowLeft");
        assert.equal(await tv.focused(), "cancel-signout", "focus stays inside the dialog");
        await tv.remote(10009);
        await tv.page.locator('[data-focus="settings-signout"]').waitFor();
        assert.equal(await tv.focused(), "settings-signout", "Back cancels and returns to Sign Out");
        assert.equal(await tv.page.getByRole("alertdialog").count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Apple Settings rail enters the first row, shows separate values and restores modal focus", async () => {
    const { tv } = await setup(true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').focus();
        await tv.remote(39);
        assert.equal(await tv.page.locator(":focus").getAttribute("data-focus"), "quality");
        assert.equal(await tv.page.locator('[data-focus="quality"] .settings-row-title').textContent(), "Resolution");
        assert.equal(await tv.page.locator('[data-focus="quality"] .settings-row-value').textContent(), "Auto");
        await tv.page.locator('[data-focus="bitrate"]').click();
        await tv.page.getByRole("radio", { name: "6 Mbps", exact: true }).click();
        await tv.page.locator('[data-focus="bitrate"]').waitFor();
        assert.equal(await tv.page.locator(":focus").getAttribute("data-focus"), "bitrate");
        assert.equal(await tv.page.locator('[data-focus="bitrate"] .settings-row-value').textContent(), "6 Mbps");
        await tv.remote(10009);
        await tv.remote(39);
        assert.equal(await tv.page.locator(":focus").getAttribute("data-focus"), "quality");
        await tv.page.locator('[data-focus="settings-signout"]').click();
        await tv.page.getByRole("button", { name: "Cancel", exact: true }).click();
        assert.equal(await tv.page.locator(":focus").getAttribute("data-focus"), "settings-signout");
        await tv.page.locator('[data-focus="supportAbout"]').focus();
        assert.equal(await tv.page.locator(".settings-info-row", { hasText: "Auger Version" }).locator(".settings-row-value").textContent(), "0.0.1");
        assert.equal(await tv.page.getByRole("button", { name: /nav.*menu|synced.*menu/i }).count(), 0);
    } finally { await tv.page.context().close(); }
});

test("Settings profile and confirmed sign out use the existing browse callbacks", async () => {
    const first = await setup();
    try {
        await openSettings(first.tv);
        await first.tv.page.locator('[data-focus="settings-profile"]').click();
        assert.equal(await first.tv.page.evaluate(() => window.browseHarness.chooseProfileCalls.length), 1);
        assert.equal(await first.tv.page.locator(".settings").count(), 0);
    } finally { await first.tv.page.context().close(); }
    const second = await setup();
    try {
        await openSettings(second.tv);
        await second.tv.page.locator('[data-focus="settings-signout"]').click();
        assert.equal(await second.tv.focused(), "cancel-signout");
        await second.tv.page.keyboard.press("ArrowUp");
        assert.equal(await second.tv.focused(), "cancel-signout");
        await second.tv.remote(39);
        assert.equal(await second.tv.focused(), "confirm-signout");
        await second.tv.remote(10009);
        assert.equal(await second.tv.focused(), "settings-signout");
        await second.tv.page.keyboard.press("Enter");
        assert.equal(await second.tv.focused(), "cancel-signout");
        await second.tv.page.locator('[data-focus="confirm-signout"]').click();
        assert.equal(await second.tv.page.evaluate(() => window.browseHarness.signOutCalls), 1);
        assert.equal(await second.tv.page.locator(".settings").count(), 0);
    } finally { await second.tv.page.context().close(); }
});

test("device pickers preserve profile, show inheritance, retain legacy audio null and survive Back/reentry", async () => {
    const { tv, settings } = await setup(true);
    try {
        const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        const device = settings.device("p-owner", deviceId);
        settings.profile().set(AUDIO_KEY, "fr");
        settings.profile().set(QUALITY_KEY, "1080p");
        settings.profile().set(BITRATE_KEY, 6000);
        device.set(AUDIO_KEY, "yue-Hant-HK");
        device.set(QUALITY_KEY, "480p");
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="audio"]').click();
        assert.equal(await tv.page.locator('[data-focus="audio:yue-Hant-HK"]').getAttribute("aria-checked"), "true");
        assert.equal(await tv.page.locator('[data-focus="audio:null"]').count(), 0);
        await tv.page.getByRole("radio", { name: "Use Profile Setting", exact: true }).click();
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(device.has(AUDIO_KEY), false);
        assert.equal(settings.profile().get(AUDIO_KEY), "fr");
        await tv.page.locator('[data-focus="quality"]').click();
        await tv.page.getByRole("radio", { name: "720p", exact: true }).click();
        await tv.page.locator('[data-focus="quality"]').waitFor();
        assert.equal(device.get(QUALITY_KEY), "720p");
        assert.equal(settings.profile().get(QUALITY_KEY), "1080p");
        await tv.page.locator('[data-focus="bitrate"]').click();
        await tv.page.getByRole("button", { name: "No limit", exact: true }).click();
        await tv.page.locator('[data-focus="bitrate"]').waitFor();
        assert.equal(device.has(BITRATE_KEY), true);
        assert.equal(device.get(BITRATE_KEY), null);
        await tv.page.locator('[data-focus="bitrate"]').click();
        await tv.page.getByRole("radio", { name: "Use Profile Setting", exact: true }).click();
        await tv.page.locator('[data-focus="bitrate"]').waitFor();
        assert.equal(device.has(BITRATE_KEY), false);
        assert.equal(settings.profile().get(BITRATE_KEY), 6000);
        await tv.remote(10009);
        await tv.remote(10009);
        device.set(AUDIO_KEY, null);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="audio"]').click();
        assert.equal(await tv.page.locator('[data-focus="audio:null"]').getAttribute("aria-checked"), "true");
        await tv.page.locator('[data-focus="audio:null"]').click();
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(device.has(AUDIO_KEY), true);
        assert.equal(device.get(AUDIO_KEY), null);
        await tv.page.locator('[data-focus="quality"]').click();
        assert.equal(await tv.page.locator('[data-focus="quality:720p"]').getAttribute("aria-checked"), "true");
        await tv.page.getByRole("radio", { name: "Use Profile Setting", exact: true }).click();
        await tv.page.locator('[data-focus="quality"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="quality"] .settings-row-value').textContent(), "1080p");
        assert.equal(device.has(QUALITY_KEY), false);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("quality footer and bitrate labels follow Apple TV", async () => {
    const { tv, settings } = await setup();
    settings.profile().set(QUALITY_KEY, "2160p");
    settings.profile().set(BITRATE_KEY, 999);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const footer = "Auto plays the original file when your connection allows.";
        assert.equal(await helpFor(tv, "quality"), footer);
        assert.equal(await helpFor(tv, "bitrate"), footer);
        assert.equal(await tv.page.locator('[data-focus="bitrate"] .settings-row-value').textContent(), "999 kbps");
        assert.equal(await tv.page.locator('[data-focus="quality"] .settings-row-value').textContent(), "4K");
        const order = await tv.page.evaluate(() => {
            const bitrate = document.querySelector('[data-focus="bitrate"]');
            const streaming = [...document.querySelectorAll(".settings-section-header")].find(node => node.textContent === "AUDIO & EPISODES");
            return bitrate?.nextElementSibling === streaming;
        });
        assert.equal(order, true);
        await tv.page.locator('[data-focus="bitrate"]').click();
        const dialog = tv.page.getByRole("dialog", { name: "Maximum Bitrate" });
        await dialog.waitFor();
        const choices = await dialog.locator('.settings-modal-options [data-focus^="bitrate:"], .settings-modal-options [data-focus="no-limit"]').allTextContents();
        assert.deepEqual(choices, ["No limit", "200 Mbps", "100 Mbps", "60 Mbps", "40 Mbps", "20 Mbps", "15 Mbps", "10 Mbps", "6 Mbps", "4 Mbps", "2 Mbps", "1.5 Mbps", "999 kbps"]);
        assert.equal(await dialog.locator('[data-focus="bitrate:999"]').getAttribute("aria-checked"), "true");
        assert.equal(await dialog.getByRole("textbox").count(), 0);
        assert.equal(await dialog.getByRole("button", { name: "Save", exact: true }).count(), 0);
    } finally { await tv.page.context().close(); }
});

test("Live TV buffer waits with the other Playback rows when Settings fails to load", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 39;
    settings.liveBufferDefault = 5;
    settings.bufferingRows = true;
    try {
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"], live_buffer_default_seconds: 5 } });
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.page.locator('[data-focus="live"]').waitFor();
        tv.fake.script("/user/libraries?include_hidden=true", problem(404, "not_found", "private"));
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('.settings-pane [data-focus="retry"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="live-buffer"]').count(), 0);
        await tv.page.locator('.settings-pane [data-focus="retry"]').click();
        await tv.page.locator('[data-focus="live-buffer"]').waitFor();
    } finally { await tv.page.context().close(); }
});

test("opening Settings reads the live buffer default again and keeps focus, the picker and the last known value", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 39;
    settings.liveBufferDefault = 5;
    settings.bufferingRows = true;
    const answer = (seconds: number) => ({ status: 200, body: { ...fixture("tv_capabilities_available"), supported_modes: ["live"], live_buffer_default_seconds: seconds } });
    try {
        tv.fake.script("/tv/capabilities", answer(5));
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.page.locator('[data-focus="live"]').waitFor();
        const playback = tv.page.locator('[data-focus="playback"]');
        const label = tv.page.locator('[data-focus="live-buffer"] .settings-row-value');
        const open = async (): Promise<void> => {
            await openSettings(tv);
            await playback.focus();
        };
        const reopen = async (): Promise<void> => {
            await tv.page.keyboard.press("Escape");
            await tv.page.locator('[data-focus="profiles"]').waitFor();
            await open();
        };
        tv.fake.script("/tv/capabilities", answer(10));
        await open();
        await tv.page.getByText("Server default (10 seconds extra)").waitFor();
        assert.equal(await tv.focused(), "playback");

        tv.fake.script("/tv/capabilities", problem(503, "dependency_unavailable", "private"));
        const failed = tv.page.waitForResponse(response => response.url().includes("/tv/capabilities"));
        await reopen();
        await failed;
        await label.waitFor();
        assert.equal(await label.innerText(), "Server default (10 seconds extra)");

        let release = (): void => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        const slow = answer(0);
        await tv.page.route("**/tv/capabilities", async route => { await held; await route.fulfill({ status: 200, json: slow.body }); });
        await reopen();
        await tv.page.locator('[data-focus="live-buffer"]').click();
        const dialog = tv.page.getByRole("dialog", { name: "Live TV buffer" });
        await dialog.waitFor();
        await dialog.locator('[data-focus="choice:5"]').focus();
        const late = tv.page.waitForResponse(response => response.url().includes("/tv/capabilities"));
        release();
        await (await late).finished();
        await tv.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
        assert.equal(await tv.focused(), "choice:5");
        await tv.page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await label.innerText(), "Server default (Automatic)");
        assert.equal(await tv.focused(), "live-buffer");
        assert.deepEqual(tv.console.filter(line => !line.includes("503")), []);
    } finally { await tv.page.context().close(); }
});

const BUFFERING_MODE_KEY = "playback.buffering_quality_mode";
const BUFFERING_SENTENCES = "Applies when quality is set to Auto.";

for (const scenario of ["default", "profile", "device", "zero", "missing", "undefined key", "old", "scheduled", "no device scope"] as const) test(`Live TV buffer in Playback: ${scenario}`, async () => {
    const { tv, settings } = await setup(true);
    const key = "tv.live_buffer_seconds";
    const seconds = scenario === "zero" ? 0 : 5;
    settings.revision = scenario === "old" ? 38 : 39;
    if (scenario !== "undefined key") settings.liveBufferDefault = seconds;
    if (scenario === "no device scope") settings.scopes = ["profile"];
    settings.bufferingRows = true;
    const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    const device = settings.device("p-owner", deviceId);
    const fromProfile = scenario === "profile" || scenario === "device";
    if (fromProfile) settings.profile().set(key, 6);
    if (scenario === "device") device.set(key, 7);
    try {
        tv.fake.script("/tv/capabilities", { status: 200, body: {
            ...fixture("tv_capabilities_available"), supported_modes: [scenario === "scheduled" ? "scheduled" : "live"],
            ...(scenario === "missing" ? {} : { live_buffer_default_seconds: seconds }),
        } });
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.page.locator('[data-focus="live"]').waitFor();
        const probes = () => tv.fake.requests.filter(r => r.path === "/tv/capabilities").length;
        const before = probes();
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(probes(), before + 1, "opening Settings asks once");
        const row = tv.page.locator('[data-focus="live-buffer"]');
        if (["missing", "undefined key", "old", "scheduled", "no device scope"].includes(scenario)) {
            assert.equal(await row.count(), 0);
            return;
        }
        await focusSettingsRow(tv.page.locator('[data-focus="buffering-mode"]'));
        await tv.remote(40);
        assert.equal(await tv.focused(), "live-buffer");
        assert.equal(await row.locator(".settings-row-title").textContent(), "Live TV buffer");
        assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Add extra buffer so playback stalls less on unstable channels. Channels take longer to open and play further behind live.");
        const inherited = fromProfile ? "Use Profile Setting" : seconds === 0 ? "Server default (Automatic)" : "Server default (5 seconds extra)";
        const label = row.locator(".settings-row-value");
        assert.equal(await label.innerText(), scenario === "profile" ? "6 seconds extra" : scenario === "device" ? "7 seconds extra" : inherited);
        assert.equal(await row.locator(".settings-custom").count(), scenario === "device" ? 1 : 0);
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Live TV buffer" });
        await dialog.waitFor();
        const options = [inherited, "Automatic", "5 seconds extra", ...(scenario === "device" ? ["7 seconds extra"] : []), "10 seconds extra"];
        assert.deepEqual(await dialog.locator(".settings-modal-options [data-focus]").allTextContents(), options);
        assert.equal(await dialog.locator('[aria-checked="true"]').getAttribute("data-focus"), scenario === "device" ? "choice:7" : "reset-row");
        assert.equal(await dialog.getByRole("radio").count(), options.length);
        assert.equal(await dialog.getByRole("radio", { checked: true }).count(), 1);
        assert.equal(device.get(key), scenario === "device" ? 7 : undefined);
        if (scenario === "device") {
            await dialog.locator('[data-focus="reset-row"]').click();
        } else {
            await dialog.locator('[data-focus="choice:10"]').click();
            await dialog.waitFor({ state: "detached" });
            assert.equal(await tv.focused(), "live-buffer");
            assert.equal(device.get(key), 10);
            assert.equal(await label.innerText(), "10 seconds extra");
            assert.equal(await row.locator(".settings-custom").innerText(), "Custom");
            await tv.page.locator('[data-focus="reset-playback"]').click();
            await tv.page.locator('[data-focus="confirm-playback-reset"]').click();
            await tv.page.getByRole("alertdialog").waitFor({ state: "detached" });
        }
        await row.waitFor();
        assert.equal(device.has(key), false);
        assert.equal(settings.profile().get(key), fromProfile ? 6 : undefined);
        assert.equal(await label.innerText(), fromProfile ? "6 seconds extra" : inherited);
        assert.equal(await row.locator(".settings-custom").count(), 0);
        assert.equal(probes(), before + 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Lower quality when buffering follows Apple's VIDEO QUALITY rows and saves for this TV only", async () => {
    const { tv, settings } = await setup(true);
    settings.bufferingRows = true;
    try {
        const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        const device = settings.device("p-owner", deviceId);
        settings.profile().set(BUFFERING_MODE_KEY, "ask");
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="buffering-mode"]');
        await row.waitFor();
        assert.equal(await row.locator(".settings-row-title").textContent(), "Lower quality when buffering");
        assert.equal(await row.locator("[aria-current]").textContent(), "Ask");
        const order = await tv.page.evaluate(() => {
            const keys = ["quality", "bitrate", "buffering-mode"].map(key => document.querySelector(`[data-focus="${key}"]`));
            const streaming = [...document.querySelectorAll(".settings-section-header")].find(node => node.textContent === "AUDIO & EPISODES");
            const nodes = [...keys, streaming];
            if (nodes.some(node => node === null || node === undefined)) return false;
            return nodes.every((node, index) => index === 0 || (((nodes[index - 1] as Node).compareDocumentPosition(node as Node)) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
        });
        assert.equal(order, true);
        assert.equal(await helpFor(tv, "quality"), "Auto plays the original file when your connection allows.");
        assert.equal(await helpFor(tv, "buffering-mode"), BUFFERING_SENTENCES);
        await row.click();
        const dialog = tv.page.getByRole("dialog", { name: "Lower quality when buffering" });
        await dialog.waitFor();
        assert.deepEqual(await dialog.locator(".settings-modal-options [data-focus]").allTextContents(), ["Use Profile Setting", "Never", "Ask first", "Automatically"]);
        // No device value yet: the profile's Ask first applies, so Use Profile Setting is the checked choice.
        assert.equal(await dialog.locator('[data-focus="reset-row"]').getAttribute("aria-checked"), "true");
        assert.equal(await dialog.locator('[data-focus="choice:ask"]').getAttribute("aria-checked"), "false");
        await dialog.locator('[data-focus="choice:never"]').click();
        await row.waitFor();
        assert.equal(await tv.focused(), "buffering-mode");
        assert.equal(device.get(BUFFERING_MODE_KEY), "never");
        assert.equal(settings.profile().get(BUFFERING_MODE_KEY), "ask");
        assert.equal(await row.locator("[aria-current]").textContent(), "Never");
        await row.click();
        await tv.page.locator('[data-focus="reset-row"]').click();
        await row.waitFor();
        assert.equal(device.has(BUFFERING_MODE_KEY), false);
        assert.equal(await row.locator("[aria-current]").textContent(), "Ask");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Lower quality when buffering defaults to Automatically and is hidden where the server lacks it", async () => {
    const shown = await setup(true);
    shown.settings.bufferingRows = true;
    try {
        await openSettings(shown.tv);
        await shown.tv.page.locator('[data-focus="playback"]').click();
        assert.equal(await shown.tv.page.locator('[data-focus="buffering-mode"] [aria-current]').textContent(), "Auto");
    } finally { await shown.tv.page.context().close(); }
    const hidden = await setup(true);
    try {
        await openSettings(hidden.tv);
        await hidden.tv.page.locator('[data-focus="playback"]').click();
        await hidden.tv.page.locator('[data-focus="quality"]').waitFor();
        assert.equal(await hidden.tv.page.locator('[data-focus="buffering-mode"]').count(), 0);
        assert.equal(await helpFor(hidden.tv, "quality"), "Auto plays the original file when your connection allows.");
    } finally { await hidden.tv.page.context().close(); }
});

test("Playback restores video skip intervals after episodes and focus moves do not write settings", async () => {
    const { tv } = await setup();
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        assert.equal(await tv.page.locator('[data-focus="seek-back"], [data-focus="seek-forward"]').count(), 2);
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["VIDEO QUALITY", "AUDIO & EPISODES", "VIDEO"]);
        await settled();
        const requests = tv.fake.requests.length;
        await tv.page.locator('[data-focus="quality"]').focus();
        await tv.remote(40); await tv.remote(40);
        assert.equal(tv.fake.requests.length, requests);
        assert.equal(tv.fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").length, 0);
    } finally { await tv.page.context().close(); }
});

test("Playback offers audiobook skip intervals in their own group, saved apart from video's", async () => {
    const { tv, settings } = await setup(false, undefined, true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="audiobook-seek-back"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="audiobook-seek-back"], [data-focus="audiobook-seek-forward"]').count(), 2);
        assert.deepEqual(await tv.page.locator('[data-focus="audiobook-seek-back"] .settings-row-value, [data-focus="audiobook-seek-forward"] .settings-row-value').allTextContents(), ["10 seconds", "30 seconds"]);
        assert.equal(await helpFor(tv, "audiobook-seek-back"), "Used by the audiobook player's skip buttons. Applies to every device signed in to this profile.");
        await tv.page.locator('[data-focus="audiobook-seek-back"]').click();
        await tv.page.getByRole("heading", { name: "Audiobook Skip Back", exact: true }).waitFor();
        await tv.page.getByRole("radio", { name: "45 seconds", exact: true }).click();
        await tv.eventually(async () => settings.profile().get(AUDIOBOOK_SEEK_BACK_KEY) === 45, "audiobook back interval saved");
        await tv.page.getByRole("dialog").waitFor({ state: "detached" });
        assert.equal(settings.profile().has(SEEK_BACK_KEY), false, "video's interval is not written");
        assert.equal(await tv.page.locator('[data-focus="audiobook-seek-back"] .settings-row-value').textContent(), "45 seconds");
        assert.equal(await tv.page.locator('[data-focus="seek-back"] .settings-row-value').textContent(), "10 seconds");
        assert.equal(await tv.focused(), "audiobook-seek-back", "Back from the picker returns to its row");
    } finally { await tv.page.context().close(); }
});

test("Settings uses the measured Apple pane margins and borderless sign out", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const geometry = await readLive(tv, () => {
            const rail = document.querySelector('[data-focus="general"]');
            const row = document.querySelector('[data-focus="remember-profile"]');
            const header = document.querySelector('.settings-pane-header');
            const signout = document.querySelector('[data-focus="settings-signout"]');
            if (!rail?.isConnected || !row?.isConnected || !header?.isConnected || !signout?.isConnected) return null;
            for (const animation of rail.getAnimations()) animation.finish();
            const signoutBox = signout.getBoundingClientRect();
            return { rail: Number(rail.getBoundingClientRect().x.toFixed(3)), row: row.getBoundingClientRect().x, width: row.getBoundingClientRect().width, header: header.getBoundingClientRect().y, signoutX: signoutBox.x, signoutWidth: signoutBox.width, signoutHeight: signoutBox.height, border: getComputedStyle(signout).borderWidth };
        }, null, () => true, "live Settings geometry");
        // Focus moves the rail's drawn left edge to 168 - 472 × (1.012 - 1) / 2.
        assert.deepEqual(geometry, { rail: 165.168, row: 712, width: 1016, header: 114, signoutX: 168, signoutWidth: 472, signoutHeight: 58, border: "0px" });
    } finally { await tv.page.context().close(); }
});

test("Settings rail rows are unframed at rest and on focus", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const focused = await readLive(tv, () => {
            const row = document.querySelector<HTMLElement>('[data-focus="general"]');
            if (row === null || document.activeElement !== row) return null;
            for (const animation of row.getAnimations()) animation.finish();
            const style = getComputedStyle(row);
            return { border: style.borderTopWidth, background: style.backgroundColor, color: style.color, width: Number(row.getBoundingClientRect().width.toFixed(3)), height: Number(row.getBoundingClientRect().height.toFixed(3)) };
        }, null, () => true, "focused rail row");
        assert.deepEqual(focused, { border: "0px", background: "rgb(244, 244, 247)", color: "rgb(6, 6, 8)", width: 477.664, height: 78.936 });
        const resting = await tv.page.locator('[data-focus="supportAbout"]').evaluate(node => {
            const style = getComputedStyle(node);
            return { border: style.borderTopWidth, background: style.backgroundColor };
        });
        assert.deepEqual(resting, { border: "0px", background: "rgba(0, 0, 0, 0)" });
        await tv.page.keyboard.press("ArrowRight");
        const selected = await tv.page.locator('[data-focus="general"]').evaluate(node => {
            const style = getComputedStyle(node);
            return { border: style.borderTopWidth, background: style.backgroundColor, current: node.getAttribute("aria-current") };
        });
        assert.deepEqual(selected, { border: "0px", background: "rgba(255, 255, 255, 0.094)", current: "page" });
    } finally { await tv.page.context().close(); }
});

test("Playback reset is red with an icon at rest and while focused", async () => {
    const { tv, settings } = await setup(true);
    const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
    assert.ok(deviceId);
    settings.device("p-owner", deviceId).set(QUALITY_KEY, "1080p");
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const reset = tv.page.locator('[data-focus="reset-playback"]');
        await reset.waitFor();
        const resting = await reset.evaluate(node => {
            const style = getComputedStyle(node);
            return { color: style.color, icon: node.querySelector("svg") !== null, name: node.textContent };
        });
        assert.deepEqual(resting, { color: "rgb(255, 69, 58)", icon: true, name: "Reset playback for this device" });
        await focusPaneRow(tv, "reset-playback");
        const focused = await readLive(tv, () => {
            const row = document.querySelector<HTMLElement>('[data-focus="reset-playback"]');
            if (row === null || document.activeElement !== row) return null;
            const style = getComputedStyle(row);
            return { color: style.color, background: style.backgroundColor };
        }, null, () => true, "focused playback reset");
        assert.deepEqual(focused, { color: "rgb(210, 47, 63)", background: "rgb(244, 244, 247)" });
    } finally { await tv.page.context().close(); }
});

test("Administrator is shown for an admin role and a missing role stays the account name", async () => {
    const admin = await setup(false, "admin");
    try {
        await openSettings(admin.tv);
        assert.equal(await admin.tv.page.locator(".settings-profile-name").textContent(), "Laura");
        assert.equal(await admin.tv.page.locator(".settings-profile-account").textContent(), "Administrator");
    } finally { await admin.tv.page.context().close(); }
    const missing = await setup(false, null);
    try {
        await openSettings(missing.tv);
        assert.equal(await missing.tv.page.locator(".settings-profile-name").textContent(), "Laura");
        assert.equal(await missing.tv.page.locator(".settings-profile-account").textContent(), "laura");
    } finally { await missing.tv.page.context().close(); }
});

async function focusPaneRow(tv: Tv, key: string): Promise<void> {
    await tv.page.keyboard.press("ArrowRight");
    for (let step = 0; step < 40 && await tv.focused() !== key; step += 1) await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), key);
    await tv.jump(400);
}

test("The help bar stays below focus through the final subtitle, playback and diagnostic controls", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        for (const category of ["subtitles", "playback", "supportAbout"]) {
            await tv.page.locator(`[data-focus="${category}"]`).click();
            await tv.remote(39);
            const enabled = await tv.page.locator('.settings-pane [data-focus]:not([aria-disabled="true"])').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
            for (const [i, key] of enabled.entries()) {
                if (i > 0) await tv.remote(40);
                await tv.jump(350);
                assert.equal(await tv.focused(), key);
                const bounds = await tv.page.evaluate(() => {
                    const pane = document.querySelector(".settings-pane")!;
                    const help = document.querySelector(".settings-help")!.getBoundingClientRect();
                    const row = document.activeElement!.getBoundingClientRect();
                    return { visible: row.top >= pane.getBoundingClientRect().top && row.bottom <= pane.getBoundingClientRect().bottom
                        && row.bottom < help.top && help.bottom <= innerHeight, remaining: pane.scrollHeight - pane.scrollTop - pane.clientHeight };
                });
                assert.ok(bounds.visible, `${category} ${key}`);
                if (i === enabled.length - 1) assert.ok(bounds.remaining < 96);
            }
            if (category === "subtitles") {
                assert.equal(await tv.focused(), "reset-appearance");
                assert.equal(await tv.page.locator('[data-focus="subtitle-device"]').getAttribute("aria-checked"), "false");
                assert.equal(await tv.page.locator('[data-focus="appearance-textOutline"][role="switch"]').count(), 1);
                assert.equal(await tv.page.locator(".settings-help-text").innerText(), "This restores this profile's subtitle appearance to the defaults on all devices.");
            }
        }
    } finally { await tv.page.context().close(); }
});

test("Settings uses category, row and picker Back focus with no requests on focus", async () => {
    const { tv } = await setup();
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        assert.equal(await tv.focused(), "general");
        await settled();
        const requests = tv.fake.requests.length;
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "appearance");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "playback");
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "quality");
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("heading", { name: "Resolution" }).waitFor();
        await tv.remote(10009);
        assert.equal(await tv.focused(), "quality");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
        assert.equal(tv.fake.requests.length, requests);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "home");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Account & Server pane omits Restore All Libraries even when hidden libraries exist (#773)", async () => {
    for (const hidden of [[15, 999], undefined] as const) {
        const { tv, settings } = await setup();
        if (hidden !== undefined) settings.profile().set(HIDDEN_KEY, [...hidden]);
        try {
            await openSettings(tv);
            await tv.page.locator('[data-focus="accountServer"]').click();
            await tv.page.locator('.settings-info-row').first().waitFor();
            assert.equal(await tv.page.locator('[data-focus="hidden"], [data-focus="restore-libraries"]').count(), 0);
            assert.equal(await tv.page.getByText("Restore All Libraries", { exact: true }).count(), 0);
            assert.equal(tv.fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").length, 0);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});

test("changing Metadata Language invalidates catalogs on Settings Back", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    tv.fake.extraRoutes.push((method, path) => method === "GET" && path.startsWith("/capabilities/metadata-ai")
        ? { status: 200, body: { revision: "test", allowed: true, state: "available", on_view: "button" } }
        : undefined);
    try {
        await openSettings(tv);
        await tv.page.getByRole("button", { name: /Metadata Language/ }).click();
        await tv.page.getByRole("radio", { name: "fr", exact: true }).click();
        await tv.eventually(async () => settings.profile().get("catalog.metadata_language") === "fr", "metadata write");
        await tv.page.locator('[data-focus="metadata-language"]').waitFor();
        await tv.page.getByText("Saving…", { exact: true }).waitFor({ state: "detached" });
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/user/libraries").length === 2, "catalog refreshed");
        assert.equal(await tv.focused(), "home", "catalog invalidation returns to the refreshed Home route");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const revision of [34, 35]) test(`Profile audio picker translates the unset row at revision ${revision}`, async () => {
    const { tv, settings } = await setup();
    try {
        settings.revision = revision;
        settings.audioSuggestions = ["original", "x-silo-original", "is"];
        settings.profile().set(AUDIO_KEY, null);
        await openSettings(tv);
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.locator('[data-focus="language:es"]').click();
        await tv.page.getByRole("heading", { name: "Configuración", exact: true }).waitFor();
        await tv.page.locator('[data-focus="playback"]').click();
        const audio = tv.page.locator('[data-focus="audio"]');
        const unset = revision === 34 ? "Sin preferencia" : "Idioma original";
        assert.equal(await audio.locator(".settings-row-value").textContent(), unset);
        await audio.click();
        const original = tv.page.getByRole("radio", { name: "Idioma original", exact: true });
        assert.equal(await original.count(), 1);
        assert.equal(await tv.page.getByRole("radio", { name: "Sin preferencia", exact: true }).count(), revision === 34 ? 1 : 0);
        assert.deepEqual(await tv.page.getByRole("radio", { checked: true }).allTextContents(), [unset]);
        await tv.page.getByRole("radio", { name: "is", exact: true }).click();
        await audio.waitFor();
        assert.equal(settings.profile().get(AUDIO_KEY), "is");
        await audio.click();
        await original.click();
        await audio.waitFor();
        assert.equal(settings.profile().get(AUDIO_KEY), revision === 34 ? "x-silo-original" : null);
        assert.equal(await audio.locator(".settings-row-value").textContent(), "Idioma original");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("this TV's audio picker distinguishes Original language from inheritance after reopening Settings", async () => {
    const { tv, settings } = await setup(true);
    try {
        settings.revision = 35;
        settings.audioSuggestions = ["original", "x-silo-original"];
        settings.profile().set(AUDIO_KEY, "fr");
        const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        const device = settings.device("p-owner", deviceId);
        const audio = tv.page.locator('[data-focus="audio"]');
        const summary = audio.locator(".settings-row-value");
        const original = tv.page.getByRole("radio", { name: "Original language", exact: true });
        const inherit = tv.page.getByRole("radio", { name: "Use Profile Setting", exact: true });
        const openAudio = async (expectedSummary: string, checked: string): Promise<void> => {
            await openSettings(tv);
            await tv.page.locator('[data-focus="playback"]').click();
            assert.equal(await summary.textContent(), expectedSummary);
            await audio.click();
            assert.equal(await original.count(), 1);
            assert.equal(await tv.page.getByRole("radio", { name: "No preference", exact: true }).count(), 0);
            assert.deepEqual(await tv.page.getByRole("radio", { checked: true }).allTextContents(), [checked]);
        };
        await openAudio("fr", "Use Profile Setting");
        await original.click();
        await audio.waitFor();
        assert.equal(device.get(AUDIO_KEY), "x-silo-original");
        await tv.remote(10009);
        await tv.remote(10009);
        await openAudio("Original language", "Original language");
        await inherit.click();
        assert.equal(await summary.textContent(), "fr");
        assert.equal(device.has(AUDIO_KEY), false);
        assert.equal(settings.profile().get(AUDIO_KEY), "fr");
        settings.profile().set(AUDIO_KEY, "x-silo-original");
        for (const value of [undefined, null, "original"]) {
            await tv.remote(10009);
            await tv.remote(10009);
            if (value !== undefined) device.set(AUDIO_KEY, value);
            await openAudio("Original language", value === undefined ? "Use Profile Setting" : "Original language");
            await tv.remote(10009);
            assert.equal(device.get(AUDIO_KEY), value);
        }
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("audio picker preserves unfamiliar explicit tags, null and inherited reset with narrower override", async () => {
    const { tv, settings } = await setup();
    try {
        settings.profile().set(AUDIO_KEY, "en-AU");
        settings.overrides.set(AUDIO_KEY, "fr");
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="audio"]').click();
        assert.equal(await tv.page.locator('[data-focus="audio:en-AU"][aria-checked="true"]').count(), 1);
        await tv.page.locator('[data-focus="audio:null"]').click();
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(settings.profile().get(AUDIO_KEY), null);
        assert.equal(await tv.page.locator('[data-focus="audio"] .settings-row-value').textContent(), "fr");
        await tv.page.locator('[data-focus="audio"]').click();
        await tv.page.locator('[data-focus="reset"]').click();
        await tv.page.locator('[data-focus="audio"]').waitFor();
        assert.equal(settings.profile().has(AUDIO_KEY), false);
        assert.equal(settings.overrides.get(AUDIO_KEY), "fr");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("settings refusal is retryable by reload, and a late answer cannot outlive profile authority", async () => {
    const { tv } = await setup();
    try {
        tv.fake.script("/settings/contract/capabilities", problem(403, "permission_denied", "Denied"));
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.page.getByRole("alert").waitFor();
        const hold = tv.fake.hold("/settings/contract/capabilities", true);
        await tv.page.getByRole("button", { name: "Reload settings" }).click();
        await tv.page.getByRole("status").waitFor();
        assert.ok(await tv.page.locator('[data-focus="general"]').isVisible());
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        hold.release();
        await tv.page.locator("#successor").waitFor();
        assert.equal(await tv.page.locator(".settings").count(), 0);
        assert.equal(tv.fake.requests.filter(request => request.method === "PUT" || request.method === "DELETE").length, 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("losing Profile authority during a picker save prevents the write and focus restoration", async () => {
    const { tv } = await setup();
    const read = tv.fake.hold(`/settings/values?scope=profile&keys=${QUALITY_KEY}`, true);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="quality"]').click();
        await tv.page.locator('[data-focus="quality:720p"]').click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "quality check before the write");
        await tv.page.getByRole("dialog").getByRole("status").waitFor();
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        await tv.page.locator("#successor").waitFor();
        read.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "late quality reply");
        assert.equal(await tv.page.locator(".settings").count(), 0);
        assert.equal(tv.fake.requests.filter(r => r.method === "PUT" || r.method === "DELETE").length, 0);
        assert.deepEqual(tv.console, []);
    } finally { read.release(); await tv.page.context().close(); }
});

test("quality picker uses server labels, keeps legacy current values honest and preserves overrides", async () => {
    const { tv, settings } = await setup();
    try {
        settings.profile().set(QUALITY_KEY, "original");
        settings.overrides.set(QUALITY_KEY, "480p");
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="quality"]').click();
        await tv.page.getByText("Current profile value: Original quality · Not offered", { exact: true }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="quality:original"]').count(), 0);
        assert.deepEqual(await tv.page.getByRole("radio").allTextContents(), ["Auto", "4K", "1080p", "720p", "480p"]);
        assert.equal(tv.fake.requests.filter(r => r.method === "PUT").length, 0);
        await tv.page.getByRole("radio", { name: "4K", exact: true }).click();
        await tv.page.locator('[data-focus="quality"]').waitFor();
        assert.equal(await tv.focused(), "quality");
        assert.equal(settings.profile().get(QUALITY_KEY), "2160p");
        assert.equal(settings.overrides.get(QUALITY_KEY), "480p");
        assert.equal(await tv.page.locator('[data-focus="quality"] .settings-row-value').textContent(), "480p");
        assert.equal(await tv.page.getByText("Saved", { exact: true }).count(), 0);
        await tv.page.locator('[data-focus="quality"]').click();
        await tv.page.locator('[data-focus="reset"]').click();
        await tv.page.locator('[data-focus="quality"]').waitFor();
        assert.equal(settings.profile().has(QUALITY_KEY), false);
        assert.equal(settings.overrides.get(QUALITY_KEY), "480p");
        settings.profile().set(QUALITY_KEY, "future-quality");
        await tv.remote(10009);
        await tv.remote(10009);
        await tv.remote(10009);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="quality"]').click();
        await tv.page.getByText("Current profile value: future-quality · Not offered", { exact: true }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="quality:future-quality"]').count(), 0);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("bitrate No limit stays distinct from inherited reset and the picker has no custom field", async () => {
    const { tv, settings } = await setup();
    try {
        settings.profile().set(BITRATE_KEY, 6000);
        settings.overrides.set(BITRATE_KEY, 1500);
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="bitrate"]').click();
        const dialog = tv.page.getByRole("dialog", { name: "Maximum Bitrate" });
        await dialog.waitFor();
        assert.equal(await dialog.getByRole("textbox").count(), 0);
        assert.equal(await dialog.getByRole("button", { name: "Save", exact: true }).count(), 0);
        const choices = await dialog.locator('.settings-modal-options [data-focus^="bitrate:"], .settings-modal-options [data-focus="no-limit"]').allTextContents();
        assert.deepEqual(choices, ["No limit", "200 Mbps", "100 Mbps", "60 Mbps", "40 Mbps", "20 Mbps", "15 Mbps", "10 Mbps", "6 Mbps", "4 Mbps", "2 Mbps", "1.5 Mbps"]);
        await tv.page.getByRole("button", { name: "No limit", exact: true }).click();
        await tv.page.locator('[data-focus="bitrate"]').waitFor();
        assert.equal(settings.profile().get(BITRATE_KEY), null);
        await tv.page.locator('[data-focus="bitrate"]').click();
        await tv.page.getByRole("button", { name: "Use inherited default", exact: true }).click();
        await tv.page.locator('[data-focus="bitrate"]').waitFor();
        assert.equal(settings.profile().has(BITRATE_KEY), false);
        assert.equal(settings.overrides.get(BITRATE_KEY), 1500);
        assert.equal(await tv.page.locator('[data-focus="bitrate"] .settings-row-value').textContent(), "1.5 Mbps");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("quality controls remain absent for unsupported manifests and empty Playback keeps Back reachable", async () => {
    const { tv } = await setup();
    try {
        const contract = fixture("settings_contract_ok");
        contract.definitions = [];
        // Home loads the spoiler and theme-music preferences once capabilities arrive, which can be after setup returns; count from after they landed.
        await tv.eventually(async () => ["keys=catalog.hide_unwatched_episode_images", "keys=ui.theme_music_enabled"].every(key => tv.fake.requests.some(request => request.path.startsWith("/settings/values/effective?") && request.path.includes(key))), "Home's preference reads");
        await tv.eventually(async () => tv.pendingReplies === 0, "the launch reads answered");
        const requests = tv.fake.requests.length;
        tv.fake.script("/settings/contract", { status: 200, body: contract });
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.page.locator('[data-focus="remember-profile"]').waitFor();
        await tv.page.locator('[data-focus="playback"]').click();
        // Still watching is local even when the Server offers no playback settings.
        await tv.page.locator('[data-focus="still-watching"]').waitFor();
        assert.equal(await tv.page.getByText("No supported settings in this category.", { exact: true }).count(), 0);
        assert.equal(await tv.page.locator('[data-focus="quality"], [data-focus="bitrate"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="settings-back"]').count(), 0);
        assert.equal(tv.fake.requests.slice(requests).filter(r => r.path.startsWith("/settings/values")).length, 0);
        await tv.page.locator('[data-focus="still-watching"]').focus();
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
    } finally { await tv.page.context().close(); }
});

test("Playback shows HDR under Advanced and never shows or writes Dolby Vision", async () => {
    const { tv, settings } = await setup();
    settings.hdrRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const order = await tv.page.locator(".settings-pane [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        const audio = order.indexOf("audio");
        const hdr = order.indexOf("hdr");
        assert.equal(order.includes("dolby-vision"), false, order.join(","));
        assert.equal(await tv.page.getByRole("switch", { name: "Dolby Vision", exact: true }).count(), 0);
        assert.ok(audio >= 0 && order[audio + 1] === "still-watching" && hdr === order.length - 1, order.join(","));
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["VIDEO QUALITY", "AUDIO & EPISODES", "VIDEO", "ADVANCED"]);
        assert.equal(await tv.page.locator('[data-focus="hdr"] .settings-switch').count(), 1);
        assert.equal(await tv.page.getByRole("switch", { name: "HDR", exact: true }).getAttribute("aria-checked"), "true");
        // HDR is the only Advanced control Auger supports.
        assert.equal(await helpFor(tv, "hdr"), "With HDR off, videos the server converts for this device are sent in SDR.");
        const place = await tv.page.evaluate(() => {
            const advanced = [...document.querySelectorAll(".settings-section-header")].find(node => node.textContent === "ADVANCED");
            const hdrRow = document.querySelector('[data-focus="hdr"]');
            return advanced?.nextElementSibling === hdrRow;
        });
        assert.equal(place, true);
        const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        const device = settings.device("p-owner", deviceId);
        await tv.page.getByRole("switch", { name: "HDR", exact: true }).click();
        await tv.eventually(async () => device.get(HDR_KEY) === false, "hdr write");
        assert.equal(device.has(HDR_KEY), true);
        assert.equal(settings.profile().has(HDR_KEY), false);
        assert.equal([...device.keys()].join(" ").includes(DOLBY_VISION_KEY), false);
        assert.equal(tv.fake.requests.some(request => request.method !== "GET" && request.path.includes(DOLBY_VISION_KEY)), false);
        assert.equal(tv.fake.requests.some(request => request.path.includes(DOLBY_VISION_KEY)), false);
        await tv.page.locator('[data-focus="hdr"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "hdr");
    } finally { await tv.page.context().close(); }
});

// Apple's STREAMING pane also lists these rows (TVPlaybackSettingsView.swift:206-248, silo-apple e958f584). AVPlay has no control for any of them,
// so Samsung hides them, as Apple hides TrueHD Atmos and DTS:X when its build cannot render them.
test("Playback offers no Streaming row AVPlay cannot honour, even when the server offers the key", async () => {
    const { tv, settings } = await setup();
    settings.hdrRows = true;
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const order = await tv.page.locator(".settings-pane [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        assert.deepEqual(order.slice(order.indexOf("audio"), order.indexOf("hdr") + 1), ["audio", "still-watching", "seek-back", "seek-forward", "hdr"]);
        const text = await tv.page.locator(".settings-pane").innerText();
        for (const name of ["Seek Cache", "Buffer Ahead", "Lossless", "TrueHD", "DTS:X", "Deinterlacing"]) assert.equal(text.includes(name), false, name);
        assert.equal(await tv.page.getByRole("switch", { name: /Seek Cache|Lossless|TrueHD/ }).count(), 0);
        assert.equal(await tv.page.getByRole("button", { name: /Buffer Ahead|Deinterlacing/ }).count(), 0);
        assert.equal(tv.fake.requests.some(request => request.path.includes(SEEK_CACHE_KEY)), false);
        const deviceId = tv.fake.requests.find(request => request.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        assert.equal([...settings.device("p-owner", deviceId).keys()].includes(SEEK_CACHE_KEY as never), false);
    } finally { await tv.page.context().close(); }
});

test("Support & About opens Acknowledgements with TMDB's logo and required notice, and Back returns to the row", async () => {
    const { tv } = await setup();
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="supportAbout"]').click();
        assert.deepEqual(await tv.page.locator(".settings-section-header").allTextContents(), ["DIAGNOSTICS", "DEVICE", "LAST PLAYBACK", "SESSION LOG", "ABOUT"]);
        await tv.page.getByRole("button", { name: "Acknowledgements", exact: true }).click();
        const credits = tv.page.locator(".acknowledgements-document");
        await credits.waitFor();
        await settled();
        const count = tv.fake.requests.length;
        assert.equal(await tv.focused(), "document", "the document is the first focus stop, as Apple's overlay");
        assert.equal(await tv.page.locator(".acknowledgements-eyebrow").innerText(), "CREDITS");
        const logo = credits.locator("img.acknowledgements-logo");
        assert.equal(await logo.getAttribute("alt"), "TMDB");
        await tv.eventually(async () => await logo.evaluate(image => (image as HTMLImageElement).naturalWidth > 0), "TMDB logo");
        await credits.getByText("This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.", { exact: true }).waitFor();
        await credits.getByText("Profile avatars", { exact: true }).waitFor();
        assert.match(await credits.textContent() ?? "", /Davis Uche.*creativecommons\.org\/licenses\/by\/4\.0/);
        await credits.getByText("These names and logos belong to their owners. Auger is not affiliated with or endorsed by them.", { exact: true }).waitFor();
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "done", "Up from the top of the document reaches Done");
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "document");
        await tv.remote(40);
        const offset = await credits.evaluate(node => node.scrollTop);
        assert.ok(offset > 0);
        await tv.page.evaluate(() => window.browseHarness.seedDiagnostics());
        assert.equal(await tv.focused(), "document");
        assert.equal(await credits.evaluate(node => node.scrollTop), offset, "a background update keeps the reading position");
        await tv.remote(38);
        assert.equal(await credits.evaluate(node => node.scrollTop), 0);
        await tv.remote(10009);
        await tv.page.getByRole("button", { name: "Acknowledgements", exact: true }).waitFor();
        assert.equal(await tv.focused(), "acknowledgements", "Back returns to the row that opened it");
        assert.equal(tv.fake.requests.length, count, "credits are local and read nothing");
    } finally { await tv.page.context().close(); }
});

// Apple's TVSettingsView makes each pane a `.focusSection()`: "vertical movement stays in-pane and Left/Right bridges panes natively"
// (silo-apple dce56e3c). Up from a pane's first row and Down from its last row do nothing; Left reaches the rail.
test("Up from a pane's first row and Down from its last row stay in the pane, and Left still reaches the rail", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    try {
        await openSettings(tv);
        for (const category of ["general", "appearance", "playback", "subtitles", "supportAbout"]) {
            await tv.page.locator(`[data-focus="${category}"]`).focus();
            await tv.page.keyboard.press("ArrowRight");
            const first = await tv.focused();
            assert.notEqual(first, category, `${category}: Right enters the pane`);
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), first, `${category}: Up at the first row stays put`);
            let last = first;
            for (let step = 0; step < 60; step += 1) {
                await tv.page.keyboard.press("ArrowDown");
                const now = await tv.focused();
                if (now === last) break;
                last = now;
            }
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), last, `${category}: Down at the last row stays put`);
            await tv.page.keyboard.press("ArrowUp");
            assert.notEqual(await tv.focused(), last, `${category}: Up still moves inside the pane`);
            if (category === "playback") {
                await tv.page.locator('[data-focus="skip-credits"]').focus();
            }
            await tv.page.keyboard.press("ArrowLeft");
            assert.equal(await tv.focused(), category, `${category}: Left from a non-adjustable row reaches the rail`);
        }
    } finally { await tv.page.context().close(); }
});

test("Up from Profile Selection, the first General row, stays on it", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="general"]').focus();
        await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "remember-profile");
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), "remember-profile");
    } finally { await tv.page.context().close(); }
});

test("the rail's own Up and Down are unchanged", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        const keys = await tv.page.locator(".settings-categories [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        await tv.page.locator(`[data-focus="${keys[0]}"]`).focus();
        for (const key of keys.slice(1)) {
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), key, "Down walks the rail in order");
        }
        for (const key of keys.slice(0, -1).reverse()) {
            await tv.page.keyboard.press("ArrowUp");
            assert.equal(await tv.focused(), key, "Up walks the rail back");
        }
        await tv.page.keyboard.press("ArrowUp");
        assert.equal(await tv.focused(), keys[0], "Up at the first rail item stays");
    } finally { await tv.page.context().close(); }
});

// The rail is a `.focusSection()` too (TVSettingsView.swift, silo-apple dce56e3c): Down from Sign Out, its last item, stays on it.
test("Down from Sign Out, the last rail item, stays on it in every pane", async () => {
    const { tv } = await setup();
    try {
        await openSettings(tv);
        for (const category of ["general", "appearance", "playback", "subtitles", "accountServer", "supportAbout"]) {
            await tv.page.locator(`[data-focus="${category}"]`).focus();
            await tv.page.locator('[data-focus="settings-signout"]').focus();
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), "settings-signout", `${category}: Down from Sign Out stays`);
            await tv.page.keyboard.press("ArrowUp");
            assert.notEqual(await tv.focused(), "settings-signout", `${category}: Up still leaves Sign Out`);
        }
    } finally { await tv.page.context().close(); }
});

test("Diagnostics sends a redacted report to the relay and offers the QR helper as backup (#847)", async () => {
    const { tv } = await setup();
    const helperHtml = readFileSync(new URL("../../pages/report/index.html", import.meta.url), "utf8");
    const sentPayloads: string[] = [];
    let releaseSend!: () => void;
    const sendReply = new Promise<void>(resolve => { releaseSend = resolve; });
    await tv.page.route(DIAGNOSTICS_RELAY_URL, async route => {
        sentPayloads.push(route.request().postData() ?? "");
        await sendReply;
        await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, status: "created", issueNumber: 901, reportId: "AUG-901" }) });
    });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="supportAbout"]').click();
        await tv.page.locator('[data-focus="send-diagnostics"]').waitFor();
        assert.equal(await tv.page.locator(".settings-blurb").textContent(), "Diagnostics, version, and legal");
        const iconStarts = await tv.page.locator('[data-focus="send-diagnostics"] svg:first-child, [data-focus="clear-diagnostics"] svg:first-child').evaluateAll(icons => icons.map(icon => icon.getBoundingClientRect().left));
        assert.equal(iconStarts.length, 2);
        assert.equal(iconStarts[1], iconStarts[0], "Clear Session Log keeps its leading icon aligned with Send");

        // A viewer can report a symptom even when the app has not detected an error.
        await tv.page.locator('[data-focus="send-diagnostics"]').click();
        await tv.page.locator('[data-focus="send-diagnostics-playback"]').waitFor();
        await tv.page.locator('[data-focus="cancel-send-diagnostics"]').click();
        assert.equal(await tv.focused(), "send-diagnostics");
        await tv.page.keyboard.press("Enter");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.equal(sentPayloads.length, 0);

        // Automatic Error Reports defaults to Off and toggles On/Off cleanly.
        const autoRow = tv.page.locator('[data-focus="auto-diagnostics"]');
        assert.equal(await autoRow.getAttribute("aria-checked"), "false");
        assert.match(await autoRow.ariaSnapshot(), /Automatic Error Reports/);
        await tv.page.getByText("Turning this on sends redacted error reports from all profiles on this TV to public GitHub issues.", { exact: true }).waitFor();
        await autoRow.click();
        assert.equal(await autoRow.getAttribute("aria-checked"), "true");
        await autoRow.click();
        assert.equal(await autoRow.getAttribute("aria-checked"), "false");

        await tv.page.evaluate(() => window.browseHarness.seedDiagnostics());
        await tv.page.getByText("Remuxed · MKV", { exact: true }).waitFor();
        await tv.page.getByText("Recorded events", { exact: true }).waitFor();

        // Primary action: Send Diagnostics Report opens the 4-button triage picker.
        await tv.page.locator('[data-focus="send-diagnostics"]').click();
        await tv.page.locator('[data-focus="send-diagnostics-playback"]').waitFor();
        await tv.page.locator('[data-focus="send-diagnostics-audio_subtitles"]').waitFor();
        await tv.page.locator('[data-focus="send-diagnostics-buffering"]').waitFor();
        await tv.page.locator('[data-focus="send-diagnostics-app_ui"]').waitFor();
        await tv.page.locator('[data-focus="send-diagnostics-playback"]').click();
        await tv.page.getByText("Sending diagnostics report…", { exact: true }).waitFor();
        assert.equal(await tv.down(10009), true, "Back is consumed during a Diagnostics send");
        await tv.up(10009);
        assert.equal(await tv.page.getByRole("dialog", { name: "Send Diagnostics Report" }).count(), 1);
        assert.equal(await tv.page.locator('[data-focus="cancel-send-diagnostics"]').getAttribute("aria-disabled"), "true");
        releaseSend();
        await tv.page.getByText("Report sent — GitHub issue #901 (AUG-901).", { exact: true }).waitFor();
        assert.equal(await tv.focused(), "send-diagnostics");
        assert.equal(sentPayloads.length, 1);
        assert.ok(!sentPayloads[0]!.includes("silo.example.test"), "server hostname must never be sent to relay");
        assert.equal(JSON.parse(sentPayloads[0]!).app, "0.0.1");
        assert.equal(JSON.parse(sentPayloads[0]!).cat, "playback");
        assert.equal(JSON.parse(sentPayloads[0]!).play.m, "Remuxed · MKV");

        // Re-sending the exact same category & state is blocked locally in 0ms without a second network request.
        await tv.page.locator('[data-focus="send-diagnostics"]').click();
        await tv.page.locator('[data-focus="send-diagnostics-playback"]').click();
        await tv.page.getByText("Already sent as AUG-901. Play or reproduce a new issue to send another.", { exact: true }).waitFor();
        assert.equal(sentPayloads.length, 1);

        // Backup action: Share via QR Code.
        await tv.page.locator('[data-focus="share-diagnostics"]').click();
        const card = tv.page.locator(".settings-privacy-card");
        await card.waitFor();
        assert.deepEqual(await tv.page.getByRole("dialog").evaluate(node => [node.clientWidth, node.clientHeight]), [1152, 508]);
        const reportUrl = await card.getAttribute("data-report-url") ?? "";
        assert.ok(reportUrl.startsWith(`${DIAGNOSTICS_REPORT_URL}#d=`));
        assert.ok(reportUrl.length <= 960);
        assert.ok(!reportUrl.includes("silo.example.test"), "server hostname must never be included in QR URL");
        const qrPath = await tv.page.locator(".settings-privacy-qr svg path").getAttribute("d") ?? "";
        assert.ok(qrPath.length > 50, "QR SVG path is drawn");
        const decoded = decodeDiagnosticsReportHash(reportUrl.slice(reportUrl.indexOf("#")));
        assert.equal(decoded?.app, "0.0.1");
        assert.equal(decoded?.tv, "Samsung TV");
        assert.equal(decoded?.play?.m, "Remuxed · MKV");

        // Close the QR modal and verify focus returns to Share via QR Code, then Clear Session Log actually clears seeded playback + events.
        await tv.remote(10009);
        assert.equal(await tv.focused(), "share-diagnostics");
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("button", { name: "Done", exact: true }).waitFor();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "share-diagnostics");
        await tv.page.locator('[data-focus="clear-diagnostics"]').click();
        await tv.page.getByText("Session log cleared.", { exact: true }).waitFor();
        await tv.page.getByText("No playback recorded yet in this session.", { exact: true }).waitFor();
        await tv.page.getByText("No events recorded yet.", { exact: true }).waitFor();
        assert.equal(await tv.page.getByText("Remuxed · MKV", { exact: true }).count(), 0);

        // Load the actual zero-backend pages/report/index.html with the emitted #d= hash in Playwright.
        const helperPage = await browser.newPage();
        try {
            await helperPage.route("https://threadalus.github.io/Auger-Tizen/report/**", route => route.fulfill({ status: 200, contentType: "text/html", body: helperHtml }));
            await helperPage.goto(reportUrl);
            await helperPage.locator("#content").waitFor({ state: "visible" });
            assert.equal(await helperPage.locator("#empty").isVisible(), false);
            const playbackRowsText = await helperPage.locator("#playback-rows").innerText();
            assert.ok(playbackRowsText.includes("HDR setting") && playbackRowsText.includes("On"), playbackRowsText);
            assert.ok(playbackRowsText.includes("Route fallbacks") && playbackRowsText.includes("2"), playbackRowsText);
            assert.ok(playbackRowsText.includes("AVPlay error") && playbackRowsText.includes("PLAYER_ERROR_NOT_SUPPORTED_FORMAT"), playbackRowsText);
            const rawText = await helperPage.locator("#raw-text").inputValue();
            assert.ok(rawText.includes("**Auger Bug Report**"));
            assert.ok(rawText.includes("Auger: 0.0.1"));
            assert.ok(rawText.includes("HDR setting: On"), rawText);
            assert.ok(rawText.includes("Route fallbacks: 2"), rawText);
            assert.ok(rawText.includes("AVPlay error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT"), rawText);
            const githubHref = await helperPage.locator("#open-github").getAttribute("href") ?? "";
            const githubUrl = new URL(githubHref);
            assert.equal(githubUrl.origin + githubUrl.pathname, "https://github.com/threadalus/Auger-Tizen/issues/new");
            assert.equal(githubUrl.searchParams.get("template"), "bug-report.yml");
            assert.equal(githubUrl.searchParams.get("app-version"), "0.0.1");
            assert.equal(githubUrl.searchParams.get("device-details"), "Samsung TV");
            assert.equal(githubUrl.searchParams.get("firmware-version"), null);
            assert.equal(githubUrl.searchParams.get("tizen-version"), null);
            const githubPlayback = githubUrl.searchParams.get("playback-details") ?? "";
            assert.ok(githubPlayback.includes("HDR setting: On"), githubPlayback);
            assert.ok(githubPlayback.includes("Route fallbacks: 2"), githubPlayback);
            assert.ok(githubPlayback.includes("AVPlay error: PLAYER_ERROR_NOT_SUPPORTED_FORMAT"), githubPlayback);

            const devicePayload = { ...decoded, tv: "UE50CU7095", fw: "1650", os: "Tizen 8.0", ua: "Chromium 108", scr: "1920x1080" };
            const deviceHash = Buffer.from(JSON.stringify(devicePayload)).toString("base64url");
            await helperPage.goto(`${DIAGNOSTICS_REPORT_URL}#d=${deviceHash}`);
            await helperPage.reload();
            const deviceUrl = new URL(await helperPage.locator("#open-github").getAttribute("href") ?? "");
            assert.equal(deviceUrl.searchParams.get("device-details"), "UE50CU7095");
            assert.equal(deviceUrl.searchParams.get("firmware-version"), "1650");
            assert.equal(deviceUrl.searchParams.get("tizen-version"), "Tizen 8.0");
            assert.match(deviceUrl.searchParams.get("technical-notes") ?? "", /Web engine: Chromium 108\nScreen: 1920x1080/);
        } finally { await helperPage.close(); }
        assert.deepEqual(tv.console, []);
    } finally { releaseSend(); await tv.page.context().close(); }
});

test("Settings Playback shows NOT SAVED with Try Again and Discard Held Change when Auto-play retries run out (#810)", async () => {
    const { tv, settings } = await setup(true);
    try {
        settings.remainingRows = true;
        settings.profile().set("playback.auto_play_next", true);
        // Script 6 transient 503 replies (initial debounced PUT + 5 automatic retries) so the write becomes held.
        tv.fake.script("/settings/values/playback.auto_play_next?scope=profile_device", ...Array.from({ length: 6 }, () => ({ status: 503, body: { error: "unavailable" } })));
        await tv.page.evaluate(() => window.browseHarness.enqueuePlayerSetting("playback.auto_play_next", false));
        const putCount = (): number => tv.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next")).length;
        for (const [index, delay] of [750, 1000, 2000, 4000, 8000, 16000].entries()) {
            const before = await tv.page.evaluate(() => window.browseHarness.playerSettingsNotificationCount());
            await tv.jump(delay);
            await tv.eventually(
                async () => putCount() >= index + 1 && (await tv.page.evaluate(() => window.browseHarness.playerSettingsNotificationCount())) > before,
                `auto_play_next attempt ${index + 1} settled`,
            );
        }
        await tv.eventually(async () => (await tv.page.evaluate(() => window.browseHarness.heldPlayerSettings())).includes("playback.auto_play_next"), "auto_play_next held");

        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="held-retry"]').waitFor();
        await tv.page.locator('[data-focus="held-discard"]').waitFor();
        await tv.page.getByText("NOT SAVED", { exact: true }).waitFor();
        await tv.page.getByText("A change couldn't be saved to the server. It stays on this device until you try again or discard it.", { exact: true }).waitFor();
        // The held Auto-play switch is off, so the prompt asks before playing.
        assert.equal(await tv.page.locator('[data-focus="next-episode"] [aria-current="true"]').textContent(), "Ask");

        // Discard while server cannot be reached keeps the held change and shows the offline discard message.
        tv.fake.script("/settings/values/effective?keys=playback.auto_play_next", { status: 503, body: { error: "unavailable" } });
        await tv.page.locator('[data-focus="held-discard"]').click();
        await tv.page.getByText("Couldn't reach the server to discard this change. It stays on this device until the server can be reached.", { exact: true }).waitFor();
        assert.equal(await tv.page.locator('[data-focus="held-discard"]').count(), 1);

        // Once the server answers again, Try Again commits the held value and removes the NOT SAVED section.
        await tv.page.locator('[data-focus="held-retry"]').click();
        await tv.eventually(async () => await tv.page.locator('[data-focus="held-retry"]').count() === 0, "NOT SAVED cleared after retry");
        const puts = tv.fake.requests.filter(request => request.method === "PUT" && request.path.includes("playback.auto_play_next"));
        assert.deepEqual(puts.at(-1)?.body, { value: false });
        assert.equal(await tv.page.locator('[data-focus="next-episode"] [aria-current="true"]').textContent(), "Ask");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Settings Playback shows Still watching prompt after Skip Credits, defaults to 3 episodes, and persists locally (#796)", async () => {
    const { tv, settings } = await setup(true);
    try {
        settings.remainingRows = true;
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="still-watching"]').waitFor();
        const episodeRows = await tv.page.locator(".settings-pane [data-focus]").evaluateAll(nodes =>
            nodes.map(node => node.getAttribute("data-focus")).filter(id => ["next-episode", "still-watching", "skip-intros", "skip-credits"].includes(id ?? "")));
        assert.deepEqual(episodeRows, ["next-episode", "skip-intros", "skip-credits", "still-watching"]);
        assert.equal(await tv.page.locator('[data-focus="still-watching"] .settings-row-title').textContent(), "Still watching prompt");
        assert.equal(await tv.page.locator('[data-focus="still-watching"] .settings-row-value').textContent(), "3 episodes");

        const writesBefore = tv.fake.requests.filter(request => request.method !== "GET").length;
        await tv.page.locator('[data-focus="still-watching"]').click();
        await tv.page.locator('[data-focus="still-watching:0"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus^="still-watching:"]').count(), 21);
        assert.equal(await tv.page.locator('[data-focus="still-watching:0"]').textContent(), "Off");
        assert.equal(await tv.page.locator('[data-focus="still-watching:1"]').textContent(), "1 episode");
        assert.equal(await tv.page.locator('[data-focus="still-watching:3"]').getAttribute("aria-checked"), "true");
        assert.equal(await tv.page.locator('[data-focus="still-watching:20"]').textContent(), "20 episodes");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "still-watching");
        assert.equal(await tv.page.locator('[data-focus="still-watching"] .settings-row-value').textContent(), "3 episodes");

        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="still-watching:0"]').click();
        await tv.page.locator('[data-focus="still-watching"]').waitFor();
        assert.equal(await tv.focused(), "still-watching");
        assert.equal(await tv.page.locator('[data-focus="still-watching"] .settings-row-value').textContent(), "Off");
        assert.equal(tv.fake.requests.filter(request => request.method !== "GET").length, writesBefore, "Still watching prompt is client-local and never writes to the server");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Settings sign-out confirmation fades scrim and card together over 0.2 s ease-out without clamping three-line titles", async () => {
    const { tv } = await setup();
    try {
        await tv.page.evaluate(() => window.browseHarness.seedServerName("Very Long Living Room Media Library Server Name Extended Across Multiple Wrapped Lines"));
        await openSettings(tv);
        await tv.page.locator('[data-focus="settings-signout"]').click();
        const dialog = tv.page.locator(".confirm-dialog");
        await dialog.waitFor();
        const layout = await dialog.evaluate(node => {
            const scrim = document.querySelector<HTMLElement>(".confirm-dialog-scrim");
            const title = node.querySelector<HTMLElement>(".skyline-confirm-title");
            const cardStyle = getComputedStyle(node);
            const scrimStyle = scrim === null ? null : getComputedStyle(scrim);
            const titleStyle = title === null ? null : getComputedStyle(title);
            return {
                cardAnimation: [cardStyle.animationName, cardStyle.animationDuration, cardStyle.animationTimingFunction],
                scrimAnimation: scrimStyle === null ? null : [scrimStyle.animationName, scrimStyle.animationDuration, scrimStyle.animationTimingFunction],
                webkitLineClamp: titleStyle?.webkitLineClamp ?? "",
                lineHeight: titleStyle === null ? 0 : parseFloat(titleStyle.lineHeight),
                titleHeight: title?.getBoundingClientRect().height ?? 0,
            };
        });
        assert.deepEqual(layout.cardAnimation, ["skyline-appear", "0.2s", "ease-out"]);
        assert.deepEqual(layout.scrimAnimation, ["skyline-appear", "0.2s", "ease-out"]);
        assert.equal(layout.webkitLineClamp, "none");
        assert.ok(layout.titleHeight >= layout.lineHeight * 2.9, `expected >=3 unclamped lines, got height=${layout.titleHeight} lineHeight=${layout.lineHeight}`);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        const reduced = await dialog.evaluate(node => {
            const scrim = document.querySelector<HTMLElement>(".confirm-dialog-scrim");
            return [getComputedStyle(node).animationName, scrim === null ? "" : getComputedStyle(scrim).animationName];
        });
        assert.deepEqual(reduced, ["none", "none"]);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("Subtitles keeps the preview and warning in sight, tracks brightness focus and preserves custom colors", async () => {
    const { tv, settings } = await setup(false, undefined, true, 33);
    settings.remainingRows = settings.subtitleBrightness = settings.profileSubtitles = true;
    settings.profile().set("playback.subtitle_brightness", { sdr: 15, hdr: 57 });
    settings.profile().set("playback.subtitle_appearance", { fontColor: "#AbCDEF", textOutline: false, textOutlineColor: "#1e3a5f" });
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').focus();
        const dock = tv.page.locator(".settings-dock");
        const warning = dock.locator(".settings-low-legibility");
        await warning.waitFor();
        const triangle = warning.locator('svg[aria-hidden="true"]');
        assert.equal(await triangle.count(), 1);
        assert.equal(await triangle.evaluate(node => getComputedStyle(node).color), "rgb(255, 69, 58)");
        const original = await dock.boundingBox();
        await settled();
        const requests = tv.fake.requests.length;
        await tv.remote(39);
        const keys = await tv.page.locator(".settings-pane [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        assert.equal(keys.includes("appearance-textOutlineColor"), false);
        for (const [index, key] of keys.entries()) {
            if (index > 0) await tv.remote(40);
            await tv.jump(350);
            assert.equal(await tv.focused(), key);
            assert.deepEqual(await dock.boundingBox(), original);
            assert.ok(await tv.page.evaluate(() => {
                const row = document.activeElement!.getBoundingClientRect();
                const pane = document.querySelector(".settings-pane")!.getBoundingClientRect();
                return row.top >= pane.top && row.bottom <= pane.bottom && pane.bottom < document.querySelector(".settings-help")!.getBoundingClientRect().top;
            }), key ?? "");
            if (key === "brightness-sdr" || key === "brightness-hdr") {
                const hdr = key === "brightness-hdr";
                assert.equal(await dock.locator('[aria-current="true"]').textContent(), hdr ? "HDR" : "SDR");
                assert.equal(await dock.locator(".settings-percent").textContent(), hdr ? "57%" : "15%");
                assert.equal(await tv.page.locator(":focus .settings-slider-track").count(), 1);
                assert.equal(await tv.page.locator(":focus").getAttribute("aria-valuenow"), hdr ? "57" : "15");
            }
            if (key === "reset-appearance") {
                assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Saved for this profile on all devices. Restores font, color, background, position, and brightness to defaults.");
            }
        }
        assert.equal(tv.fake.requests.length, requests);
        const color = tv.page.locator('[data-focus="appearance-fontColor"]');
        assert.equal(await color.locator(".settings-swatch").count(), 10);
        assert.equal(await color.locator('.settings-swatch[aria-current="true"]').evaluate(node => getComputedStyle(node).backgroundColor), "rgb(171, 205, 239)");
        await color.focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.equal(await tv.focused(), "appearance-fontColor");
        assert.equal(tv.fake.requests.length, requests);
        await tv.page.locator('[data-focus="appearance-textOutline"]').click();
        await tv.page.locator('[data-focus="appearance-textOutlineColor"]').waitFor();
        assert.equal(await tv.focused(), "appearance-textOutline");
        await tv.remote(40);
        assert.equal(await tv.focused(), "appearance-textOutlineColor");
        assert.equal(await tv.page.locator('[data-focus="appearance-textOutlineColor"] .settings-swatch[aria-current="true"]').evaluate(node => getComputedStyle(node).backgroundColor), "rgb(30, 58, 95)", "turning the outline on keeps the saved color");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.equal(await tv.focused(), "appearance-textOutlineColor");
    } finally { await tv.page.context().close(); }
});

const languageCheck = "/settings/values/effective?keys=playback.subtitle_language";
const profilePatch = "/profiles/p-owner";
const subtitleWrites = (tv: Tv) => tv.fake.requests.filter(r => ["PATCH", "PUT", "DELETE"].includes(r.method)).map(r => [r.method, r.path, r.body]);
const modeRow = '[data-focus="subtitle-mode"]';
const languageRow = '[data-focus="subtitle-language"]';
const languageNote = "Choose a preferred subtitle language. Without one, only forced subtitles can appear.";

async function openSubtitleMode(tv: Tv): Promise<void> {
    await openSettings(tv);
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator(modeRow).focus();
}

test("Always on waits once for the language, and Back leaves Auto unchanged with Off one press away", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    settings.overrides.set(SUBTITLE_LANGUAGE_KEY, "");
    const hold = tv.fake.hold(languageCheck);
    try {
        await openSubtitleMode(tv);
        const note = tv.page.getByText(languageNote, { exact: true });
        await note.waitFor();
        assert.equal(await note.getAttribute("aria-hidden"), "true");
        assert.equal(await tv.page.locator(languageRow).evaluate(node => node.nextElementSibling?.textContent), languageNote);
        assert.equal((await tv.page.locator(languageRow).ariaSnapshot()).split(languageNote).length, 2);
        await tv.remote(39);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "language check");
        await tv.remote(39);
        assert.equal(await note.count(), 0);
        assert.equal(await tv.focused(), "subtitle-mode");
        hold.release();
        await tv.page.getByRole("dialog", { name: "Choose a subtitle language" }).waitFor();
        assert.equal(tv.fake.requests.filter(r => r.path === languageCheck).length, 1);
        assert.deepEqual(await tv.page.getByRole("radio").allTextContents(), ["English", "French"]);
        assert.equal(await tv.focused(), "subtitle-language:en");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.deepEqual(subtitleWrites(tv), []);
        assert.equal(await tv.page.locator(modeRow + " [aria-current]").textContent(), "Auto");
        assert.equal(await tv.page.locator(languageRow + " .settings-row-value").textContent(), "None");
        await tv.remote(37);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.page.locator(modeRow + " [aria-current]").textContent(), "Off");
        assert.equal(await note.count(), 0);
        await tv.remote(39);
        await note.waitFor();
        assert.deepEqual(subtitleWrites(tv), ["off", "auto"].map(value => ["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value }]));
    } finally { hold.release(); await tv.page.context().close(); }
});

for (const reason of ["no options", "failed read"]) test(`Always on with ${reason} keeps the mode and lets the viewer reach Off`, async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    if (reason === "no options") settings.subtitleLanguages = [];
    try {
        await openSubtitleMode(tv);
        if (reason === "failed read") tv.fake.script(languageCheck, problem(422, "validation_failed", "Failed"));
        await tv.remote(39);
        await tv.page.getByRole("alert").waitFor();
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.deepEqual(subtitleWrites(tv), []);
        await tv.remote(37);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.deepEqual(subtitleWrites(tv), [["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }]]);
    } finally { await tv.page.context().close(); }
});

test("Always on uses an effective override and leaves the Profile language alone", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    settings.overrides.set(SUBTITLE_LANGUAGE_KEY, "fr");
    try {
        await openSubtitleMode(tv);
        assert.equal(await tv.page.getByText(languageNote).count(), 0);
        await tv.remote(39);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.page.locator(languageRow + " .settings-row-value").textContent(), "None");
        assert.deepEqual(subtitleWrites(tv), [["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "always" }]]);
    } finally { await tv.page.context().close(); }
});

test("an unsupported paired save leaves language-first setup available", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    try {
        await openSubtitleMode(tv);
        tv.fake.script(profilePatch, problem(404, "not_found", "Missing"));
        await tv.remote(39);
        await tv.page.locator('[data-focus="subtitle-language:fr"]').click();
        const picker = tv.page.getByRole("dialog");
        const alert = picker.getByRole("alert");
        await alert.waitFor();
        assert.equal(await alert.textContent(), "This server can't store that preference.");
        assert.equal(await picker.locator('[data-focus="retry"]').count(), 0);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.equal(await tv.page.locator(".settings-pane [aria-disabled=true]").count(), 0);
        assert.equal(settings.profile().has(SUBTITLE_LANGUAGE_KEY), false);
        assert.equal(settings.profile().has(SUBTITLE_MODE_KEY), false);
        await tv.page.locator(languageRow).click();
        await tv.page.locator('[data-focus="subtitle-language:fr"]').click();
        await tv.page.locator(modeRow).focus();
        await tv.remote(39);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.deepEqual(subtitleWrites(tv), [
            ["PATCH", profilePatch, { subtitle_language: "fr", subtitle_mode: "always" }],
            ["PUT", "/settings/values/playback.subtitle_language?scope=profile", { value: "fr" }],
            ["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "always" }],
        ]);
    } finally { await tv.page.context().close(); }
});

test("a late language read cannot open the list over another row", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    const hold = tv.fake.hold(languageCheck, true);
    try {
        await openSubtitleMode(tv);
        await tv.remote(39);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "language check");
        await tv.remote(40);
        hold.release();
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.focused(), "subtitle-forced");
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.deepEqual(subtitleWrites(tv), []);
    } finally { hold.release(); await tv.page.context().close(); }
});

test("an existing Always without a language shows the note, and a late save cannot follow a Profile change", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    settings.profile().set(SUBTITLE_MODE_KEY, "always");
    const hold = tv.fake.hold(profilePatch, true);
    try {
        await openSubtitleMode(tv);
        await tv.page.getByText(languageNote, { exact: true }).waitFor();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("radio", { name: "Off", exact: true }).click();
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.page.locator(modeRow + " [aria-current]").textContent(), "Off");
        await tv.remote(39);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.page.locator(modeRow + " [aria-current]").textContent(), "Auto");
        await tv.remote(39);
        await tv.page.locator('[data-focus="subtitle-language:fr"]').click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "paired save");
        assert.equal(await tv.focused(), "subtitle-language:fr");
        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        await tv.page.locator("#successor").waitFor();
        hold.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "late Profile reply");
        assert.equal(await tv.page.locator(".settings").count(), 0);
        assert.deepEqual(subtitleWrites(tv), [
            ["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }],
            ["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "auto" }],
            ["PATCH", profilePatch, { subtitle_language: "fr", subtitle_mode: "always" }],
        ]);
        assert.deepEqual(tv.console, []);
    } finally { hold.release(); await tv.page.context().close(); }
});

test("Back after a refused pair leaves Behavior usable for Off", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    try {
        await openSubtitleMode(tv);
        tv.fake.script(profilePatch, problem(422, "validation_failed", "Refused"));
        await tv.remote(39);
        await tv.page.locator('[data-focus="subtitle-language:en"]').click();
        await tv.page.getByRole("alert").waitFor();
        await tv.remote(10009);
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.equal(await tv.page.locator(modeRow).getAttribute("aria-disabled"), null);
        await tv.remote(37);
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.deepEqual(subtitleWrites(tv), [
            ["PATCH", profilePatch, { subtitle_language: "en", subtitle_mode: "always" }],
            ["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }],
        ]);
    } finally { await tv.page.context().close(); }
});

const fallbackRow = '[data-focus="subtitle-fallback-language"]';
const fallbackKey = "playback.subtitle_fallback_language";

async function fallbackSettings() {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    settings.revision = 40;
    settings.profile().set(SUBTITLE_LANGUAGE_KEY, "en");
    return { tv, settings };
}

test("fallback subtitles follow Behavior, and Select opens the Behavior picker without an accidental write", async () => {
    const { tv, settings } = await fallbackSettings();
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').focus();
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.deepEqual(await tv.page.locator(".settings-pane [data-focus]").evaluateAll(rows => rows.slice(0, 4).map(row => row.getAttribute("data-focus"))),
            ["subtitle-mode", "subtitle-language", "subtitle-fallback-language", "subtitle-forced"]);
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Behavior" });
        assert.deepEqual(await dialog.getByRole("radio").allTextContents(), ["Off", "Auto", "Always"]);
        assert.deepEqual(subtitleWrites(tv), []);
        await dialog.getByRole("radio", { name: "Always", exact: true }).click();
        await tv.eventually(async () => settings.profile().get(SUBTITLE_MODE_KEY) === "always", "Behavior saves Always from picker");
        assert.deepEqual(subtitleWrites(tv), [["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "always" }]]);
    } finally { await tv.page.context().close(); }
});

test("fallback subtitles offer None and the Server languages, save for the Profile and reopen under a TV override", async () => {
    const { tv, settings } = await fallbackSettings();
    settings.subtitleLanguages = ["en", "fr", "ja"];
    settings.overrides.set(fallbackKey, "ja");
    try {
        await openSubtitleMode(tv);
        assert.equal(await tv.page.locator(fallbackRow + " .settings-row-value").textContent(), "None");
        assert.equal(await helpFor(tv, "subtitle-fallback-language"), "Used when a title has no subtitles in your preferred language.");
        await tv.page.getByText(/Override active/).waitFor();
        await tv.page.keyboard.press("Enter");
        const dialog = tv.page.getByRole("dialog", { name: "Fallback subtitle language" });
        assert.deepEqual(await dialog.getByRole("radio").allTextContents(), ["None", "English", "French", "Japanese"]);
        await dialog.getByRole("radio", { name: "French" }).click();
        await dialog.waitFor({ state: "hidden" });
        assert.equal(await tv.focused(), "subtitle-fallback-language");
        await tv.remote(10009);
        await tv.remote(10009);
        await openSubtitleMode(tv);
        assert.equal(await tv.page.locator(fallbackRow + " .settings-row-value").textContent(), "French");
        await tv.page.locator(fallbackRow).click();
        assert.equal(await dialog.getByRole("radio", { name: "French" }).getAttribute("aria-checked"), "true");
        await dialog.getByRole("radio", { name: "None" }).click();
        await dialog.waitFor({ state: "hidden" });
        assert.equal(settings.profile().get(fallbackKey), null);
        assert.equal(settings.overrides.get(fallbackKey), "ja");
        assert.deepEqual(subtitleWrites(tv), ["fr", null].map(value => ["PUT", "/settings/values/playback.subtitle_fallback_language?scope=profile", { value }]));
    } finally { await tv.page.context().close(); }
});

for (const off of [true, false]) test(`fallback subtitles stay stored and out of focus with ${off ? "Behavior Off" : "no preferred language"}`, async () => {
    const { tv, settings } = await fallbackSettings();
    settings.profile().set(fallbackKey, "fr").set(SUBTITLE_MODE_KEY, off ? "off" : "auto").set(SUBTITLE_LANGUAGE_KEY, off ? "en" : null);
    try {
        await openSubtitleMode(tv);
        const row = tv.page.locator(fallbackRow);
        assert.equal(await row.getAttribute("aria-disabled"), "true");
        assert.equal(await row.locator(".settings-row-value").textContent(), "French");
        assert.equal(await tv.page.locator(languageRow).getAttribute("aria-disabled"), off ? "true" : null);
        await tv.remote(40);
        if (!off) {
            assert.equal(await tv.focused(), "subtitle-language");
            await tv.remote(40);
        }
        assert.equal(await tv.focused(), "subtitle-forced");
        await row.evaluate(node => (node as HTMLElement).click());
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.deepEqual(subtitleWrites(tv), []);
        assert.equal(settings.profile().get(fallbackKey), "fr");
    } finally { await tv.page.context().close(); }
});

test("a failed fallback reload shows the last confirmed language, blocks edits and offers Retry", async () => {
    const { tv, settings } = await fallbackSettings();
    settings.profile().set(fallbackKey, "fr");
    settings.supportsBatchedEffective = false;
    try {
        await openSubtitleMode(tv);
        const row = tv.page.locator(fallbackRow);
        const failure = problem(422, "validation_failed", "Unavailable");
        tv.fake.script("/settings/values/effective?keys=playback.show_forced_subtitles", failure);
        await tv.page.locator('[data-focus="subtitle-forced"]').click();
        const reload = tv.page.getByRole("button", { name: "Reload settings" });
        await reload.waitFor();
        tv.fake.script("/settings/values/effective?keys=playback.subtitle_fallback_language", failure);
        settings.profile().set(fallbackKey, "en");
        await reload.click();
        await reload.waitFor();
        assert.equal(await row.getAttribute("aria-disabled"), "true");
        assert.equal(await row.locator(".settings-row-value").textContent(), "French");
        await row.evaluate(node => (node as HTMLElement).click());
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        await reload.click();
        await tv.page.locator(fallbackRow + ":not([aria-disabled])").waitFor();
        assert.equal(await row.locator(".settings-row-value").textContent(), "English");
        assert.deepEqual(subtitleWrites(tv), []);
    } finally { await tv.page.context().close(); }
});

test("turning Behavior Off moves focus out of the fallback row when its save finishes", async () => {
    const { tv, settings } = await fallbackSettings();
    settings.profile().set(SUBTITLE_MODE_KEY, "auto").set(fallbackKey, "fr");
    const hold = tv.fake.hold("/settings/values/playback.subtitle_mode?scope=profile", true);
    try {
        await openSubtitleMode(tv);
        await tv.remote(37);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "mode save held");
        await tv.remote(40);
        await tv.remote(40);
        assert.equal(await tv.focused(), "subtitle-fallback-language");
        hold.release();
        await tv.page.locator(modeRow + ":not([aria-disabled])").waitFor();
        assert.equal(await tv.focused(), "subtitle-mode");
        assert.equal(await tv.page.locator(fallbackRow).getAttribute("aria-disabled"), "true");
        assert.equal(settings.profile().get(fallbackKey), "fr");
        assert.deepEqual(subtitleWrites(tv), [["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }]]);
    } finally { hold.release(); await tv.page.context().close(); }
});

test("Settings arrows start at inherited resolution, keep focus at both ends and leave inheritance in the picker", async () => {
    const { tv, settings } = await setup(true);
    settings.profile().set(QUALITY_KEY, "1080p");
    try {
        const settled = await trackSettingsReads(tv);
        await openSettings(tv);
        await settled();
        await tv.page.locator('[data-focus="playback"]').focus();
        await tv.down(39);
        await tv.down(39, true);
        await tv.down(39);
        await tv.up(39);
        assert.equal(await tv.focused(), "quality");
        assert.deepEqual(subtitleWrites(tv), []);
        const row = tv.page.locator('[data-focus="quality"]');
        for (const [key, value] of [[39, "720p"], [39, "480p"], [39, "480p"], [37, "720p"], [37, "1080p"], [37, "4K"], [37, "Auto"], [37, "Auto"]] as const) {
            await tv.remote(key);
            assert.equal(await tv.focused(), "quality");
            await row.locator(".settings-row-value").filter({ hasText: value }).waitFor({ timeout: 2000 });
            await tv.page.locator('[data-focus="quality"]:not([aria-disabled])').waitFor();
        }
        assert.deepEqual(subtitleWrites(tv).map(write => write[2]), ["720p", "480p", "720p", "1080p", "2160p", "auto"].map(value => ({ value })));
        assert.equal(settings.profile().get(QUALITY_KEY), "1080p");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "quality:auto");
        assert.equal(await tv.page.getByRole("radio", { name: "Use Profile Setting" }).count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "quality");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "playback");
    } finally { await tv.page.context().close(); }
});

test("Settings arrows serialize rapid bitrate changes and stop at the last choice on failure", async () => {
    const { tv, settings } = await setup(true);
    settings.profile().set(BITRATE_KEY, 99000);
    const path = "/settings/values/" + BITRATE_KEY + "?scope=profile_device";
    const writes = () => tv.fake.requests.filter(r => r.method === "PUT" && r.path === path).map(r => r.body);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="playback"]').click();
        const row = tv.page.locator('[data-focus="bitrate"]');
        await row.focus();
        const held = tv.fake.hold(path, true);
        try {
            await tv.remote(39);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "60 Mbps write held");
            await tv.remote(39);
            await tv.remote(39);
            assert.equal(await tv.focused(), "bitrate");
            assert.deepEqual(writes(), [{ value: 60000 }]);
        } finally { held.release(); }
        await tv.eventually(async () => writes().length === 2, "20 Mbps is the last choice");
        await tv.page.locator('[data-focus="bitrate"]:not([aria-disabled])').waitFor();
        assert.deepEqual(writes(), [{ value: 60000 }, { value: 20000 }]);
        assert.equal(await row.locator(".settings-row-value").textContent(), "20 Mbps");
        tv.fake.script(path, problem(503, "unavailable", "Try again"));
        await tv.remote(39);
        await tv.page.getByRole("alert").waitFor();
        assert.equal(await row.locator(".settings-row-value").textContent(), "20 Mbps");
        assert.equal(await tv.page.getByRole("button", { name: "Check and retry" }).count(), 1);
        assert.equal(writes().length, 3);
    } finally { await tv.page.context().close(); }
});

test("Settings arrows cancel the Always prompt even when focus comes straight back", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    const held = tv.fake.hold(languageCheck);
    try {
        await openSubtitleMode(tv);
        const read = await trackReplyBodies(tv, "/settings/values/effective", 200);
        await tv.remote(39);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "language check");
        await tv.remote(40);
        assert.equal(await tv.focused(), "subtitle-forced");
        await tv.remote(38);
        assert.equal(await tv.focused(), "subtitle-mode");
        held.release();
        await tv.eventually(async () => await read() === 1, "language check delivered");
        await afterPaint(tv);
        assert.equal(await tv.page.getByRole("dialog").count(), 0);
        assert.deepEqual(subtitleWrites(tv), []);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Settings hold-to-repeat previews subtitle choices with zero writes and saves once on release", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const writes = () => tv.fake.requests.filter(r => r.method === "PUT" && r.path.includes("subtitle_appearance"));
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        await pauseTvClock(tv);

        // Hold Right on Font Size (Large -> X-Large -> XX-Large): previews in docked sample with 0 writes, saves once on release.
        await tv.page.locator('[data-focus="appearance-fontSize"]').focus();
        await tv.down(39);
        await tv.jump(299);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontSize"] .settings-row-value').textContent(), "Large");
        assert.equal(writes().length, 0);
        await tv.jump(1);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontSize"] .settings-row-value').textContent(), "X-Large");
        // Flagged and unflagged repeat keydowns during hold do not double-step or write.
        await tv.down(39, true);
        await tv.down(39, false);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontSize"] .settings-row-value').textContent(), "X-Large");
        await tv.jump(120);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontSize"] .settings-row-value').textContent(), "XX-Large");
        assert.equal(await tv.page.locator(".settings-dock .settings-subtitle-preview span").evaluate(node => (node as HTMLElement).style.fontSize), "calc(44px * var(--silo-sf-cap-scale))");
        assert.equal(writes().length, 0, "hold preview issues zero writes before release");
        await tv.up(39);
        await tv.eventually(async () => writes().length === 1 && tv.pendingReplies === 0, "single write on release");
        assert.equal((settings.profile().get("playback.subtitle_appearance") as { fontSize?: string }).fontSize, "xxlarge");

        // Cancelling a hold preview by leaving the row, hiding the app, or blurring the window sends zero writes.
        await tv.page.locator('[data-focus="appearance-fontFamily"]').focus();
        await tv.down(39);
        await tv.jump(300);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontFamily"] .settings-row-value').textContent(), "Serif");
        assert.equal(await tv.page.locator(".settings-dock .settings-subtitle-preview span").evaluate(node => (node as HTMLElement).style.fontFamily), "serif, sans-serif");
        await tv.remote(40);
        assert.equal(await tv.focused(), "appearance-fontColor");
        await tv.up(39);
        assert.equal(await tv.page.locator('[data-focus="appearance-fontFamily"] .settings-row-value').textContent(), "Sans-serif");
        assert.equal(writes().length, 1, "leaving the row cancels preview with zero writes");

        await tv.page.locator('[data-focus="appearance-position"]').focus();
        await tv.down(39);
        await tv.jump(300);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Lower Third");
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
        });
        await tv.up(39);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Bottom");
        assert.equal(writes().length, 1, "hiding the app cancels preview with zero writes");

        await tv.down(39);
        await tv.jump(300);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Lower Third");
        await tv.page.evaluate(() => { window.dispatchEvent(new Event("blur")); });
        await tv.up(39);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Bottom");
        assert.equal(writes().length, 1, "window blur cancels preview with zero writes");

        // Missed release expires after KEY_REPEAT_GAP_MS without saving or sticking.
        await tv.down(39);
        await tv.jump(300);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Lower Third");
        await tv.jump(120);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Top");
        await tv.jump(1200);
        assert.equal(await tv.page.locator('[data-focus="appearance-position"] [aria-current]').textContent(), "Bottom");
        assert.equal(writes().length, 1, "missed release cancels preview without writing");
    } finally { await tv.page.context().close(); }
});

test("Settings swatches keep a custom color while focused, off-step sliders skip cleanly and background edits restore box style", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    settings.profile().set("playback.subtitle_appearance", {
        fontColor: "#AbCDEF", textOpacity: 42, backgroundStyle: "none", backgroundOpacity: 75, backgroundColor: "#000000",
    });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();

        // Custom color stays reachable while focus stays on the swatch row, then clears after leaving if replaced.
        const fontColor = tv.page.locator('[data-focus="appearance-fontColor"]');
        await fontColor.focus();
        assert.equal(await fontColor.locator(".settings-swatch").count(), 10);
        await tv.remote(39);
        await tv.eventually(async () => (settings.profile().get("playback.subtitle_appearance") as { fontColor?: string }).fontColor === "#ffffff", "stepped to White");
        await tv.page.locator('[data-focus="appearance-fontColor"]:not([aria-disabled])').waitFor();
        assert.equal(await fontColor.locator(".settings-swatch").count(), 10, "custom color remains reachable while focused");
        await tv.remote(37);
        await tv.eventually(async () => (settings.profile().get("playback.subtitle_appearance") as { fontColor?: string }).fontColor?.toLowerCase() === "#abcdef", "returned to custom color");
        await tv.page.locator('[data-focus="appearance-fontColor"]:not([aria-disabled])').waitFor();
        await tv.remote(39);
        await tv.eventually(async () => (settings.profile().get("playback.subtitle_appearance") as { fontColor?: string }).fontColor === "#ffffff", "stepped to White again");
        await tv.page.locator('[data-focus="appearance-fontColor"]:not([aria-disabled])').waitFor();
        await tv.remote(40);
        assert.equal(await tv.focused(), "appearance-textOpacity");
        assert.equal(await fontColor.locator(".settings-swatch").count(), 9, "custom color clears after leaving row on a preset");

        // Off-step 42% moves to 45% then 40% without keeping 42% as a stop.
        const opacity = tv.page.locator('[data-focus="appearance-textOpacity"]');
        assert.equal(await opacity.locator(".settings-row-value").textContent(), "42%");
        await tv.remote(39);
        await opacity.locator(".settings-row-value").filter({ hasText: "45%" }).waitFor();
        await tv.page.locator('[data-focus="appearance-textOpacity"]:not([aria-disabled])').waitFor();
        await tv.remote(37);
        await opacity.locator(".settings-row-value").filter({ hasText: "40%" }).waitFor();
        await tv.page.locator('[data-focus="appearance-textOpacity"]:not([aria-disabled])').waitFor();

        // Background Color and Opacity show "—" when Background Style is None and restore Box on first arrow edit.
        const bgOpacity = tv.page.locator('[data-focus="appearance-backgroundOpacity"]');
        const bgColor = tv.page.locator('[data-focus="appearance-backgroundColor"]');
        assert.equal(await bgOpacity.locator(".settings-row-value").textContent(), "—");
        assert.equal(await bgColor.locator(".settings-row-value").textContent(), "—");
        await bgColor.focus();
        await tv.remote(39);
        await tv.eventually(async () => {
            const saved = settings.profile().get("playback.subtitle_appearance") as { backgroundStyle?: string; backgroundColor?: string };
            return saved.backgroundStyle === "box" && saved.backgroundColor === "#374151";
        }, "background color restores box style");
        await tv.page.locator('[data-focus="appearance-backgroundColor"]:not([aria-disabled])').waitFor();
        assert.equal(await bgColor.locator(".settings-swatch").count(), 5);
        assert.equal(await bgOpacity.locator(".settings-row-value").textContent(), "75%");
    } finally { await tv.page.context().close(); }
});

test("Settings arrows step General, Appearance, Playback and RTL rows while non-adjustable rows return to the rail", async () => {
    const { tv, settings } = await setup(true);
    settings.revision = 39;
    settings.remainingRows = settings.bufferingRows = true;
    settings.liveBufferDefault = 5;
    settings.profile().set(LIVE_BUFFER_KEY, 7);
    try {
        tv.fake.script("/tv/capabilities", { status: 200, body: { ...fixture("tv_capabilities_available"), allowed: true, supported_modes: ["live"], live_buffer_default_seconds: 5 } });
        await tv.page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
        await tv.page.locator('[data-focus="live"]').waitFor();
        await openSettings(tv);
        // General: Profile Selection steps; App Language (Select-only) and Performance Mode (toggle) return to rail on Left with 0 writes.
        await tv.page.locator('[data-focus="remember-profile"]').focus();
        await tv.remote(39);
        await tv.page.locator('[data-focus="remember-profile"] .settings-row-value').filter({ hasText: "After 1 Hour" }).waitFor();
        await tv.page.locator('[data-focus="app-language"]').focus();
        assert.equal(await tv.page.locator('[data-focus="app-language"] .settings-chevron').count(), 1);
        const beforeAppLang = tv.fake.requests.length;
        await tv.remote(37);
        assert.equal(await tv.focused(), "general");
        assert.equal(tv.fake.requests.length, beforeAppLang);
        await tv.page.locator('[data-focus="performance-mode"]').focus();
        await tv.remote(37);
        assert.equal(await tv.focused(), "general");

        // Playback: Live TV buffer steps from an unlisted profile-inherited value (7s -> 10s -> 5s -> Automatic).
        await tv.page.locator('[data-focus="playback"]').click();
        const liveBuf = tv.page.locator('[data-focus="live-buffer"]');
        await liveBuf.waitFor();
        await liveBuf.focus();
        await tv.remote(39);
        await liveBuf.locator(".settings-row-value").filter({ hasText: "10 seconds extra" }).waitFor();
        await tv.page.locator('[data-focus="live-buffer"]:not([aria-disabled])').waitFor();
        await tv.remote(37);
        await liveBuf.locator(".settings-row-value").filter({ hasText: "5 seconds extra" }).waitFor();
        await tv.page.locator('[data-focus="live-buffer"]:not([aria-disabled])').waitFor();
        await tv.remote(37);
        await liveBuf.locator(".settings-row-value").filter({ hasText: "Automatic" }).waitFor();

        // Audio Language steps from Original language (revision 39) to the next choice and back.
        const audioRow = tv.page.locator('[data-focus="audio"]');
        await audioRow.focus();
        assert.equal(await audioRow.locator(".settings-row-value").textContent(), "Original language");
        await tv.remote(39);
        await tv.page.locator('[data-focus="audio"]:not([aria-disabled])').waitFor();
        const steppedAudio = await audioRow.locator(".settings-row-value").textContent();
        assert.notEqual(steppedAudio, "Original language");
        const deviceId = tv.fake.requests.find(r => r.headers["x-silo-device-id"])?.headers["x-silo-device-id"];
        assert.ok(deviceId);
        assert.equal(settings.device("p-owner", deviceId).get(AUDIO_KEY), steppedAudio);
        await tv.remote(37);
        await audioRow.locator(".settings-row-value").filter({ hasText: "Original language" }).waitFor();
        await tv.page.locator('[data-focus="audio"]:not([aria-disabled])').waitFor();
        assert.equal(settings.device("p-owner", deviceId).get(AUDIO_KEY), "x-silo-original");

        // Still watching steps in place and opens full list on Select.
        await tv.page.locator('[data-focus="still-watching"]').focus();
        await tv.remote(39);
        assert.equal(await tv.page.locator('[data-focus="still-watching"] .settings-row-value').textContent(), "4 episodes");
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.page.getByRole("dialog", { name: "Still watching prompt" }).count(), 1);
        await tv.remote(10009);
        assert.equal(await tv.focused(), "still-watching");
    } finally { await tv.page.context().close(); }

    // Arabic RTL mirrors Left/Right stepping and returns to the rail on physical Right from a non-adjustable toggle.
    const rtl = await setup(true);
    rtl.settings.revision = 33;
    rtl.settings.profile().set(APP_LANGUAGE_KEY, "ar");
    try {
        await openSettings(rtl.tv);
        await rtl.tv.page.locator('html[dir="rtl"]').waitFor();
        await rtl.tv.page.locator('[data-focus="playback"]').click();
        const quality = rtl.tv.page.locator('[data-focus="quality"]');
        await quality.focus();
        await rtl.tv.remote(37);
        await quality.locator(".settings-row-value").filter({ hasText: "4K" }).waitFor();
        await rtl.tv.page.locator('[data-focus="quality"]:not([aria-disabled])').waitFor();
        await rtl.tv.remote(39);
        await quality.locator(".settings-row-value").filter({ hasText: "Auto" }).waitFor();
        await rtl.tv.page.locator('[data-focus="quality"]:not([aria-disabled])').waitFor();
        await rtl.tv.remote(39);
        assert.equal(await rtl.tv.focused(), "quality", "at start edge in RTL, physical Right stays on the row");
        await rtl.tv.remote(10009);
        assert.equal(await rtl.tv.focused(), "playback");
        await rtl.tv.page.locator('[data-focus="general"]').click();
        await rtl.tv.page.locator('[data-focus="performance-mode"]').focus();
        await rtl.tv.remote(39);
        assert.equal(await rtl.tv.focused(), "general", "non-adjustable toggle returns to rail on physical Right in RTL");
    } finally { await rtl.tv.page.context().close(); }
});

test("Settings serializes rapid cross-row edits single-flight without overlapping writes", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const path = "/settings/values/playback.subtitle_appearance?scope=profile";
    const writes = () => tv.fake.requests.filter(r => r.method === "PUT" && r.path === path).map(r => r.body as { value?: Record<string, unknown> });
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const held = tv.fake.hold(path, true);
        try {
            await tv.page.locator('[data-focus="appearance-fontSize"]').focus();
            await tv.remote(39);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "first write held");
            await tv.remote(40);
            assert.equal(await tv.focused(), "appearance-fontFamily");
            await tv.remote(39);
            assert.equal(writes().length, 1, "second row write queues behind first write");
        } finally { held.release(); }
        await tv.eventually(async () => writes().length === 2 && tv.pendingReplies === 0, "both serialized writes finished");
        const saved = settings.profile().get("playback.subtitle_appearance") as { fontSize?: string; fontFamily?: string };
        assert.equal(saved.fontSize, "xlarge");
        assert.equal(saved.fontFamily, "serif");
    } finally { await tv.page.context().close(); }
});

test("Settings arrows cancel a pending Always check when Off is queued before it returns", async () => {
    const { tv, settings } = await setup();
    settings.profileSubtitles = true;
    const held = tv.fake.hold(languageCheck);
    try {
        await openSubtitleMode(tv);
        const read = await trackReplyBodies(tv, "/settings/values/effective", 200);
        await tv.remote(39);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "language check held");
        await tv.remote(37);
        held.release();
        await tv.eventually(async () => await read() >= 1 && settings.profile().get(SUBTITLE_MODE_KEY) === "off" && tv.pendingReplies === 0, "Off saved after cancelled Always check");
        await afterPaint(tv);
        assert.equal(tv.fake.requests.filter(r => r.path === languageCheck).length, 1);
        assert.equal(await tv.page.getByRole("dialog").count(), 0, "obsolete Always language dialog never opens");
        assert.equal(await tv.page.locator(modeRow + " [aria-current]").textContent(), "Off");
        assert.deepEqual(subtitleWrites(tv), [["PUT", "/settings/values/playback.subtitle_mode?scope=profile", { value: "off" }]]);
    } finally { held.release(); await tv.page.context().close(); }
});

test("Settings arrows preserve edit order when a queued background color edit follows a background style edit", async () => {
    const { tv, settings } = await setup();
    settings.remainingRows = true;
    const path = "/settings/values/playback.subtitle_appearance?scope=profile";
    const writes = () => tv.fake.requests.filter(r => r.method === "PUT" && r.path === path);
    try {
        await openSettings(tv);
        await tv.page.locator('[data-focus="subtitles"]').click();
        const held = tv.fake.hold(path, true);
        try {
            await tv.page.locator('[data-focus="appearance-fontSize"]').focus();
            await tv.remote(39);
            await tv.eventually(async () => tv.fake.heldReplies === 1, "fontSize write held");
            await tv.page.locator('[data-focus="appearance-backgroundColor"]').focus();
            await tv.remote(39);
            await tv.page.locator('[data-focus="appearance-backgroundStyle"]').focus();
            await tv.remote(39);
            await tv.remote(39);
            await tv.remote(39);
            assert.equal(await tv.page.locator('[data-focus="appearance-backgroundColor"] .settings-row-value').textContent(), "—", "queued style none turns background color off while held");
            assert.equal(await tv.page.locator('[data-focus="appearance-backgroundOpacity"] .settings-row-value').textContent(), "—", "queued style none turns background opacity off while held");
            await tv.page.locator('[data-focus="appearance-backgroundColor"]').focus();
            await tv.remote(39);
            assert.equal(await tv.page.locator('[data-focus="appearance-backgroundColor"] .settings-swatch').count(), 5, "re-queued background color restores swatches while held");
            assert.equal(writes().length, 1, "queued edits wait behind held write");
        } finally { held.release(); }
        await tv.eventually(async () => writes().length === 3 && tv.pendingReplies === 0, "all ordered edits saved");
        const saved = settings.profile().get("playback.subtitle_appearance") as { fontSize?: string; backgroundStyle?: string; backgroundColor?: string };
        assert.equal(saved.fontSize, "xlarge");
        assert.equal(saved.backgroundStyle, "box");
        assert.equal(saved.backgroundColor, "#1e3a5f");
    } finally { await tv.page.context().close(); }
});
