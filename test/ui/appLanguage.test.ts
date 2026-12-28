// Apple TV's App language row on the Tizen client: Settings > General, its picker and the storage it writes
// (silo-apple tvOS/Screens/Settings/TVGeneralSettingsView.swift).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { APP_LANGUAGE_KEY } from "../../src/contracts/v2/settings.ts";
import { translate } from "../../src/i18n/translate.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { problem } from "../native/support/fakeSilo.ts";
import { suiteBrowser, openTv, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
registerSourceCatalogs();
after(async () => { await browser.close(); });

const PROFILE_WRITE = `PUT /settings/values/${APP_LANGUAGE_KEY}?scope=profile`;
const BACK = 10009;

async function withTv(revision: number, body: (tv: Tv, settings: FakeSettings) => Promise<void>, prepare?: (settings: FakeSettings) => void, locale = "en-US"): Promise<void> {
    const tv = await openTv(browser, { app: "browse", locale });
    tv.fake.catalog = new FakeDetails();
    const settings = new FakeSettings(tv.fake);
    settings.revision = revision;
    prepare?.(settings);
    try {
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
        await tv.page.evaluate(() => window.browseHarness.mount(true));
        await tv.page.locator('[data-view="home"]').waitFor();
        await body(tv, settings);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
}

/** `settings` is the profile menu's name for Settings in the shown language. */
async function openGeneral(tv: Tv, anchor = '[data-focus="app-language"]', settings = "Settings"): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.getByRole("menuitem", { name: settings, exact: true }).click();
    await tv.page.locator(anchor).waitFor();
}

test("Settings > General lists App language after the startup settings, set to Match Device", async () => {
    await withTv(28, async tv => {
        await openGeneral(tv);
        await tv.page.locator('[data-focus="performance-mode"]:not([aria-disabled])').waitFor();
        const row = tv.page.locator('[data-focus="app-language"]');
        assert.match(await row.innerText(), /^App language\s*Match Device$/);
        await row.focus();
        await tv.page.getByText("Menus and buttons for this profile.", { exact: true }).waitFor();
        const order = await tv.page.locator('.settings-section-header, [data-focus="app-language"], [data-focus="remember-profile"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus") ?? node.textContent ?? ""));
        assert.deepEqual(order.slice(order.indexOf("STARTUP"), order.indexOf("app-language") + 1), ["STARTUP", "remember-profile", "LANGUAGES", "app-language"]);
    });
});

test("a server older than revision 28 does not offer the row", async () => {
    await withTv(27, async tv => {
        await openGeneral(tv, '[data-focus="performance-mode"]:not([aria-disabled])');
        assert.equal(await tv.page.locator('[data-focus="app-language"]').count(), 0);
        assert.equal(await tv.page.locator(".settings-section-header", { hasText: "LANGUAGES" }).count(), 0);
    });
});

/** silo-apple `AppLanguagePreferences.options`: each shipped language by its own name, sorted by name. */
const APPLE_LANGUAGE_NAMES = ["Čeština", "Dansk", "Deutsch", "English", "Español", "Français", "Hrvatski", "Italiano", "Nederlands", "Norsk bokmål", "Polski", "Português (Brasil)", "Suomi", "Svenska", "Türkçe", "Русский", "Українська", "العربية", "한국어", "日本語", "简体中文", "繁體中文"];

test("the picker lists Match Device and Apple's languages sorted by name, marks the stored one, and Back closes it without a write", async () => {
    await withTv(28, async tv => {
        await openGeneral(tv);
        await tv.page.locator('[data-focus="app-language"]').click();
        const dialog = tv.page.getByRole("dialog", { name: "App language" });
        await dialog.waitFor();
        const radios = dialog.getByRole("radio");
        assert.deepEqual(await radios.allInnerTexts(), ["Match Device", ...APPLE_LANGUAGE_NAMES]);
        assert.deepEqual(await radios.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-checked"))), ["true", ...APPLE_LANGUAGE_NAMES.map(() => "false")]);
        await tv.remote(BACK);
        await dialog.waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "app-language", "Back returns to the row");
        assert.equal(tv.fake.paths().some(path => path.startsWith("PUT ")), false);
    });
});

test("picking English closes the picker at once, keeps focus on the row and stores the profile's language", async () => {
    await withTv(28, async (tv, settings) => {
        await openGeneral(tv);
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.getByRole("radio", { name: "English", exact: true }).click();
        await tv.page.getByRole("dialog", { name: "App language" }).waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "app-language");
        await tv.eventually(async () => /English$/.test(await tv.page.locator('[data-focus="app-language"]').innerText()), "the row shows English");
        assert.equal(tv.fake.paths().includes(PROFILE_WRITE), true);
        assert.equal(settings.profile().get(APP_LANGUAGE_KEY), "en");
    });
});

test("a language another client stored that this build lacks shows as itself, with the unavailable footer", async () => {
    await withTv(28, async tv => {
        await openGeneral(tv);
        // A language outside Apple's list is named by the browser's own data, which the TV decides.
        const name = await tv.page.evaluate(() => { const own = new Intl.DisplayNames(["is"], { type: "language" }).of("is") ?? "is"; return own.charAt(0).toLocaleUpperCase("is") + own.slice(1); });
        assert.equal(await tv.page.locator('[data-focus="app-language"]').innerText(), `App language\n${name}`);
        await tv.page.locator('[data-focus="app-language"]').focus();
        await tv.page.getByText(`Auger isn’t available in ${name} yet, so it uses the device language.`, { exact: true }).waitFor();
    }, settings => settings.profile().set(APP_LANGUAGE_KEY, "is"));
});

test("a failed save keeps the stored language and shows the reason under the row", async () => {
    await withTv(28, async tv => {
        await openGeneral(tv);
        tv.fake.script(`/settings/values/${APP_LANGUAGE_KEY}?scope=profile`, problem(500, "internal", "Unavailable"));
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.getByRole("radio", { name: "English", exact: true }).click();
        await tv.page.getByText("The server didn't save the app language. Try again.", { exact: true }).waitFor();
        assert.match(await tv.page.locator('[data-focus="app-language"]').innerText(), /^App language\s*Match Device$/);
    });
});

test("reopening the picker while a save runs shows the saving note and takes no choice", async () => {
    await withTv(28, async tv => {
        await openGeneral(tv);
        const hold = tv.fake.hold(`/settings/values/${APP_LANGUAGE_KEY}?scope=profile`);
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.getByRole("radio", { name: "English", exact: true }).click();
        await tv.eventually(async () => tv.fake.paths().includes(PROFILE_WRITE), "the save started");
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.getByText("Saving the app language…", { exact: true }).waitFor();
        const radios = tv.page.getByRole("dialog", { name: "App language" }).getByRole("radio");
        assert.deepEqual(await radios.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-disabled"))), ["true", ...APPLE_LANGUAGE_NAMES.map(() => "true")]);
        await radios.first().click({ force: true });
        assert.deepEqual(tv.fake.paths().filter(path => path.startsWith("PUT ")), [PROFILE_WRITE]);
        hold.release();
        await tv.eventually(async () => await tv.page.getByText("Saving the app language…").count() === 0, "the note clears when the save lands");
    });
});

test("the remote opens the picker on the stored option, moves to English and picks it", async () => {
    await withTv(28, async (tv, settings) => {
        await openGeneral(tv);
        await tv.page.locator('[data-focus="app-language"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("dialog", { name: "App language" }).waitFor();
        assert.equal(await tv.focused(), "language:device");
        // Name order: Čeština, Dansk, Deutsch, then English.
        for (const next of ["language:cs", "language:da", "language:de", "language:en"]) {
            await tv.page.keyboard.press("ArrowDown");
            assert.equal(await tv.focused(), next);
        }
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("dialog", { name: "App language" }).waitFor({ state: "detached" });
        assert.equal(await tv.focused(), "app-language");
        await tv.eventually(async () => settings.profile().get(APP_LANGUAGE_KEY) === "en", "English stored");
    });
});

test("opening Settings reads again, so a launch read that missed does not hide the row", async () => {
    await withTv(28, async (tv, settings) => {
        settings.allowed = true;
        await openGeneral(tv);
        assert.match(await tv.page.locator('[data-focus="app-language"]').innerText(), /^App language\s*Match Device$/);
    }, settings => { settings.allowed = false; });
});

// Apple's General pane refreshes the language in its own task (TVGeneralSettingsView.swift:136-142), whatever else loads.
test("opening Settings reads the language again even when another settings read fails", async () => {
    await withTv(28, async (tv, settings) => {
        settings.allowed = true;
        tv.fake.script("/user/libraries?include_hidden=true", problem(403, "forbidden", "Forbidden"));
        await tv.page.locator('[data-focus="profiles"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("menuitem", { name: "Settings", exact: true }).click();
        await tv.eventually(async () => tv.fake.requests.some(request => request.path === "/user/libraries?include_hidden=true"), "Settings reads the libraries");
        await tv.page.locator('[data-focus="app-language"]').waitFor();
        assert.match(await tv.page.locator('[data-focus="app-language"]').innerText(), /^App language\s*Match Device$/);
    }, settings => { settings.allowed = false; });
});

test("picking German shows Settings in German, and Match Device reads back in English", async () => {
    const de = (key: Parameters<typeof translate>[0]): string => translate(key, undefined, "de");
    await withTv(28, async (tv, settings) => {
        await openGeneral(tv);
        await tv.page.locator('[data-focus="app-language"]').click();
        await tv.page.getByRole("radio", { name: "Deutsch", exact: true }).click();
        const panes = tv.page.locator(".settings-panes");
        await tv.eventually(async () => await panes.locator("h1.browse-title").innerText() === de("settings.title"), "the rail title is German");
        assert.equal(settings.profile().get(APP_LANGUAGE_KEY), "de");
        assert.equal(await panes.locator("h1.browse-title").innerText(), "Einstellungen");
        assert.deepEqual(await panes.locator(".settings-category-title").allInnerTexts(), ["settings.category.general", "settings.category.appearance", "settings.category.playback", "settings.category.subtitles", "settings.category.accountServer", "settings.category.supportAbout"].map(key => de(key as Parameters<typeof de>[0])));
        assert.equal(await panes.locator("h2.browse-section-title").innerText(), "Allgemein");
        assert.equal(await panes.locator(".settings-blurb").innerText(), de("settings.category.generalSubtitle"));
        // The language section is drawn once its settings answer lands, so wait for each header instead of reading the list once.
        for (const header of [de("settings.section.startup"), de("settings.section.languages"), de("settings.section.features")].map(text => text.toLocaleUpperCase("de"))) await tv.eventually(async () => (await panes.locator(".settings-section-header").allInnerTexts()).includes(header), `the ${header} header`);
        assert.match(await tv.page.locator('[data-focus="app-language"]').innerText(), /^App-Sprache\s*Deutsch$/);
        await tv.page.getByText(de("settings.general.appLanguageFooter"), { exact: true }).waitFor();
        assert.doesNotMatch(await panes.innerText(), /apple tv/i, "Apple's device name is not shown on this TV");

        await tv.page.locator('[data-focus="app-language"]').click();
        const dialog = tv.page.getByRole("dialog", { name: de("settings.control.appLanguage") });
        await dialog.waitFor();
        await dialog.getByText(de("settings.picker.backToClose"), { exact: true }).waitFor();
        await dialog.getByText(de("settings.picker.chooseOption"), { exact: true }).waitFor();
        assert.equal((await dialog.getByRole("radio").allInnerTexts())[0], de("settings.appLanguage.option.matchDevice"));
        await dialog.getByRole("radio", { name: de("settings.appLanguage.option.matchDevice"), exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        await tv.eventually(async () => await panes.locator("h1.browse-title").innerText() === "Settings", "Settings reads English again");
        await tv.eventually(async () => /^App language\s*Match Device$/.test(await tv.page.locator('[data-focus="app-language"]').innerText()), "the row reads back Match Device");
        assert.equal(settings.profile().get(APP_LANGUAGE_KEY), null, "Match Device is stored as null");
        await tv.page.getByText(translate("settings.general.appLanguageFooter"), { exact: true }).waitFor();
    });
});

// A catalog key shown as text means a screen passed a key where it meant the message.
test("a picker title that wraps in German leaves its options in view", async () => {
    await withTv(28, async tv => {
        await tv.eventually(async () => (await tv.page.locator(".skyline-roots [data-focus]").allInnerTexts()).includes(translate("topBar.forYou", undefined, "de")), "German top bar");
        await openGeneral(tv, undefined, translate("menu.settings", undefined, "de"));
        await tv.page.locator('[data-focus="playback"]').click();
        await tv.page.locator('[data-focus="buffering-mode"]').click();
        const dialog = tv.page.getByRole("dialog");
        const lines = await dialog.locator(".settings-picker-title").evaluate(node => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight));
        assert.equal(Math.round(lines), 2, "the title wraps");
        // 72 per option less 19, as under a one-line title. Apple's height formula shows the last row in part.
        assert.equal(await dialog.locator(".settings-modal-options button").count(), 4);
        assert.equal(Math.round((await dialog.locator(".settings-modal-options").boundingBox())!.height), 269);
    }, settings => { settings.bufferingRows = true; settings.profile().set(APP_LANGUAGE_KEY, "de"); });
});

test("a rejected Theme Music change stays visible above the German help bar without another keypress", async () => {
    await withTv(28, async tv => {
        await tv.eventually(async () => (await tv.page.locator(".skyline-roots [data-focus]").allInnerTexts()).includes(translate("topBar.forYou", undefined, "de")), "German top bar");
        await openGeneral(tv, undefined, translate("menu.settings", undefined, "de"));
        await tv.page.locator('[data-focus="appearance"]').click();
        const pane = tv.page.locator(".settings-pane");
        const path = "/settings/values/ui.theme_music_enabled?scope=profile_device";
        tv.fake.script(path, problem(503, "internal", "Private server reason"));
        await pane.locator('[data-focus="title-art-all"]').focus();
        await tv.remote(40);
        assert.equal(await tv.focused(), "theme-music");
        await tv.page.keyboard.press("Enter");
        const alert = pane.getByRole("alert");
        await alert.waitFor();
        assert.equal(await alert.textContent(), translate("settings.themeMusic.saveRejected", undefined, "de"));
        await tv.eventually(async () => await alert.evaluate(node => {
            const pane = node.closest(".settings-pane")!.getBoundingClientRect();
            const row = document.activeElement!.getBoundingClientRect();
            return row.top >= pane.top && node.getBoundingClientRect().bottom <= pane.bottom;
        }), "the selected row and its entire warning fit in the pane");
        assert.equal(await tv.focused(), "theme-music");
        assert.equal(tv.fake.paths().filter(entry => entry === `PUT ${path}`).length, 1);
        await tv.remote(40);
        assert.equal(await tv.focused(), "theme-music-retry");
    }, settings => { settings.remainingRows = true; settings.profile().set(APP_LANGUAGE_KEY, "de"); });
});

test("a failed German Title Art read labels reload instead of retry", async () => {
    await withTv(28, async tv => {
        await tv.eventually(async () => (await tv.page.locator(".skyline-roots [data-focus]").allInnerTexts()).includes(translate("topBar.forYou", undefined, "de")), "German top bar");
        tv.fake.script("/settings/values/effective?keys=ui.title_art", problem(403, "forbidden", "Private server reason"));
        await openGeneral(tv, '[data-focus="performance-mode"]:not([aria-disabled])', translate("menu.settings", undefined, "de"));
        await tv.page.locator('[data-focus="appearance"]').click();
        const pane = tv.page.locator(".settings-pane");
        const alert = pane.getByRole("alert");
        await alert.waitFor();
        const label = translate("settings.control.titleArt", undefined, "de");
        assert.equal(await alert.innerText(), label + " · " + translate("shell.error.generic", undefined, "de"));
        const titleArt = pane.locator('[data-focus="title-art"]');
        await titleArt.waitFor();
        assert.equal(await titleArt.innerText(), label);
        const reload = tv.page.locator('[data-focus="retry"]');
        await reload.waitFor();
        assert.equal(await reload.innerText(), "Reload settings");
    }, settings => {
        settings.remainingRows = true;
        // Without batch reads, App Language follows the TV and Title Art is read separately.
        settings.supportsBatchedEffective = false;
    }, "de-DE");
});

test("Arabic Appearance warnings keep the failed control and retry together in remote order", async () => {
    await withTv(28, async tv => {
        await tv.eventually(async () => (await tv.page.locator(".skyline-roots [data-focus]").allInnerTexts()).includes(translate("topBar.forYou", undefined, "ar")), "Arabic top bar");
        await openGeneral(tv, undefined, translate("menu.settings", undefined, "ar"));
        await tv.page.locator('[data-focus="appearance"]').click();
        const pane = tv.page.locator(".settings-pane");
        const alert = pane.getByRole("alert");
        for (const [row, setting, message] of [
            ["title-art", "ui.title_art?scope=profile_device", "لم يحفظ الخادم إعداد صورة العنوان. حاول مرة أخرى."],
            ["theme-music", "ui.theme_music_enabled?scope=profile_device", "لم يحفظ الخادم إعداد موسيقى الشارة. حاول مرة أخرى."],
            ["advisory-age", "catalog.show_advisory_age?scope=profile", "لم يحفظ الخادم «عرض العمر الموصى به». حاول مرة أخرى."],
        ] as const) {
            const path = `/settings/values/${setting}`;
            tv.fake.script(path, problem(503, "internal", "Private server reason"));
            const enabled = pane.locator(`[data-focus="${row}"]:not([aria-disabled="true"])`);
            await enabled.focus();
            await tv.page.keyboard.press("Enter");
            await alert.waitFor();
            assert.equal(await alert.textContent(), message);
            assert.equal(await tv.focused(), row);
            await tv.remote(40);
            const retry = pane.getByRole("button", { name: "إعادة المحاولة", exact: true });
            assert.equal(await retry.evaluate(button => button === document.activeElement), true);
            assert.equal(await alert.evaluate(node => getComputedStyle(node).direction === "rtl" && node.scrollWidth <= node.clientWidth
                && node.getBoundingClientRect().bottom <= node.nextElementSibling!.getBoundingClientRect().top), true);
            await tv.remote(38);
            assert.equal(await tv.focused(), row);
            assert.equal(tv.fake.paths().filter(entry => entry === `PUT ${path}`).length, 1);
            await tv.remote(40);
            const saved = await trackReplyBodies(tv, path.split("?")[0]!, 200);
            await tv.page.keyboard.press("Enter");
            await tv.eventually(async () => tv.fake.paths().filter(entry => entry === `PUT ${path}`).length === 2
                && await saved() === 1 && tv.pendingReplies === 0 && await alert.count() === 0 && await enabled.isVisible(), `retried ${row}`);
        }
    }, settings => { settings.remainingRows = true; settings.profile().set(APP_LANGUAGE_KEY, "ar"); });
});

test("no Settings pane or picker shows a catalog key as text in German", async () => {
    const keyShaped = /\b(?:settings|settingsManifest|player|common|accounts|servers|detail|shell)\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*/;
    await withTv(28, async tv => {
        // A language that lands while the profile menu is open only relabels it when it closes, so open it once the bar is German.
        await tv.eventually(async () => (await tv.page.locator(".skyline-roots [data-focus]").allInnerTexts()).includes(translate("topBar.forYou", undefined, "de")), "German top bar");
        await openGeneral(tv, undefined, translate("menu.settings", undefined, "de"));
        const panes = tv.page.locator(".settings-panes");
        await tv.eventually(async () => await panes.locator("h1.browse-title").innerText() === "Einstellungen", "German is shown");
        const seen: string[] = [];
        for (const category of ["general", "appearance", "playback", "subtitles", "accountServer", "supportAbout"]) {
            await tv.page.locator(`[data-focus="${category}"]`).click();
            await tv.eventually(async () => await panes.locator("h2.browse-section-title").innerText() === translate(`settings.category.${category}` as Parameters<typeof translate>[0], undefined, "de"), `${category} pane`);
            const text = await panes.locator(".settings-pane").innerText();
            assert.doesNotMatch(text, keyShaped, `${category} pane`);
            assert.doesNotMatch(text, /apple tv/i, `${category} pane`);
            seen.push(text);
        }
        assert.ok(seen.every(text => text.length > 40), "every pane drew its rows");
        await tv.page.locator('[data-focus="playback"]').click();
        const next = tv.page.locator('[data-focus="next-episode"]');
        await next.waitFor();
        assert.equal(await next.locator(".settings-row-title").textContent(), translate("settings.playback.nextEpisode", undefined, "de"));
        assert.deepEqual(await next.locator(".settings-segments span").allTextContents(), [
            translate("settings.playback.nextEpisodeAutoPlay", undefined, "de"), translate("settings.playback.nextEpisodeAsk", undefined, "de"),
        ]);
        const rows = ["quality", "bitrate", "audio", "buffering-mode", "skip-intros"];
        // The rows draw as their settings answers land; the loop below skips a row that is not there yet.
        await tv.eventually(async () => await tv.page.locator(rows.map(row => `[data-focus="${row}"]`).join(", ")).count() >= 3, "Playback rows drawn");
        let opened = 0;
        for (const row of rows) {
            if (await tv.page.locator(`[data-focus="${row}"]`).count() === 0) continue;
            await tv.page.locator(`[data-focus="${row}"]`).click();
            const dialog = tv.page.getByRole("dialog");
            await dialog.waitFor();
            assert.doesNotMatch(await dialog.innerText(), keyShaped, `${row} picker`);
            opened += 1;
            await tv.remote(BACK);
            await dialog.waitFor({ state: "detached" });
        }
        assert.ok(opened >= 3, `${opened} Playback pickers opened`);
    }, settings => { settings.remainingRows = true; settings.profile().set(APP_LANGUAGE_KEY, "de"); });
});
