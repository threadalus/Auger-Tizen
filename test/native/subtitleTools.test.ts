import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_APPEARANCE } from "../../src/contracts/v2/subtitles.ts";
import { AUDIO_KEY, decodeSettingsContract } from "../../src/contracts/v2/settings.ts";
import { allowedScopes, appearanceSummary, appearanceValue, delayLabel, delayOptions, editAppearance, languageChoices, resultDetail, scoreTier, subtitleControlSupport, syncWriteScope } from "../../src/player/subtitleAppearance.ts";
import { SubtitleDisplay, subtitleSettingsScope } from "../../src/player/subtitleDisplay.ts";
import { SubtitleSearch } from "../../src/player/subtitleSearch.ts";
import { decodeProviderStatus, decodeSearchResponse } from "../../src/contracts/v2/subtitleSearch.ts";
import { connected, signIn } from "./support/harness.ts";
import { SHIPPED_LANGUAGES, setAppLanguage } from "../../src/i18n/language.ts";
import { FakeSettings } from "./support/fakeSettings.ts";
import { fixture, problem } from "./support/fakeSilo.ts";
import { registerSourceCatalogs } from "./support/catalogs.ts";

registerSourceCatalogs();

const FILE = "42";
const PROVIDERS = "/subtitles/providers/status";
const SEARCH = "/subtitles/search";
const DOWNLOAD = "/subtitles/download";
const APPEARANCE = "playback.subtitle_appearance";
const SYNC = "player.subtitle_sync_ms";

const available = { schema_version: 1, enabled: true, providers: ["opensubtitles"], revision: "r", state: "available", allowed: true };
const hit = { id: "opaque-result", provider: "opensubtitles", language: "en", release_name: "Example.Release", format: "srt", score: 82, downloads: 12, hearing_impaired: true };

function contract(revision: number, definitions: readonly Record<string, unknown>[]) {
    return { api_version: 1, revision, definitions };
}
function capability(revision: number, allowed = true) {
    return { api_version: 1, revision: "opaque", manifest_revision: revision, state: "available", allowed, scopes: ["profile", "profile_device"], supports_batched_effective: true, supports_atomic_shortcuts: true, client_families: ["tv"] };
}
const appearanceDef = { key: APPEARANCE, introduced_in: 1, allowed_scopes: ["profile", "profile_device"] };
const syncDef = { key: SYNC, introduced_in: 1, allowed_scopes: ["profile", "profile_device"] };

test("provider status is search only when allowed, available and enabled", () => {
    assert.equal(decodeProviderStatus(available).available, true);
    assert.equal(decodeProviderStatus({ ...available, allowed: false }).available, false);
    assert.equal(decodeProviderStatus({ ...available, enabled: false, state: "not_configured", providers: [] }).available, false);
    assert.equal(decodeProviderStatus({ ...available, state: "disabled" }).available, false);
    assert.equal(decodeProviderStatus({ ...available, state: "future_state" }).available, false);
    assert.throws(() => decodeProviderStatus({ schema_version: 1, enabled: true, providers: [] }));
});

test("search results keep provider identity, warnings and score tiers", () => {
    const decoded = decodeSearchResponse({ results: [hit, { id: "bare" }], warnings: ["One or more subtitle providers could not complete the search."] });
    assert.equal(decoded.results[0]?.key, "opensubtitles:opaque-result");
    assert.equal(decoded.results[1]?.key, ":bare");
    assert.deepEqual(decoded.warnings, ["One or more subtitle providers could not complete the search."]);
    assert.equal(scoreTier(70), "good");
    assert.equal(scoreTier(69.9), "fair");
    assert.equal(scoreTier(40), "fair");
    assert.equal(scoreTier(39.9), "poor");
    assert.throws(() => decodeSearchResponse({ results: [{}], warnings: [] }));
});

test("delay, size, position and appearance use Apple's picker values and write scope", () => {
    assert.equal(delayLabel(0), "0 ms");
    assert.equal(delayLabel(100), "+100 ms");
    assert.equal(delayLabel(-200), "-200 ms");
    // TVPlayerInfoHUD.swift:979-982 (silo-apple main 9dabb62): LocaleFormat.integer, in the shown language's digits, never grouped (#695).
    setAppLanguage("ar", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(delayLabel(0), "٠ ms");
        assert.equal(delayLabel(2500), "+٢٥٠٠ ms");
        assert.equal(delayLabel(-200), "\u061C-٢٠٠ ms", "the Arabic letter mark keeps the minus on the number");
    } finally { setAppLanguage(null); }
    assert.equal(delayLabel(2500), "+2500 ms");
    assert.equal(delayLabel(-0), "0 ms", "a negative zero (a delay stepped back to zero) shows no minus");
    const options = delayOptions(2500);
    assert.equal(options[0]?.id, "-2000");
    assert.equal(options.at(-2)?.id, "2000");
    assert.equal(options.at(-1)?.id, "2500");
    assert.equal(appearanceSummary(DEFAULT_APPEARANCE), "Large · Box · Bottom");
    assert.equal(editAppearance(DEFAULT_APPEARANCE, "textOutlineColor", "#374151").textOutline, true);
    const outlined = editAppearance(DEFAULT_APPEARANCE, "backgroundStyle", "outline");
    assert.deepEqual(outlined, { ...DEFAULT_APPEARANCE, backgroundStyle: "outline" });
    assert.equal(appearanceSummary(outlined), "Large · Outline · Bottom");
    assert.deepEqual(editAppearance(outlined, "textOutline", false), { ...DEFAULT_APPEARANCE, backgroundStyle: "none" });
    const colored = editAppearance(DEFAULT_APPEARANCE, "backgroundColor", "#1e3a5f");
    assert.equal(colored.backgroundStyle, "box");
    assert.equal(colored.backgroundColor, "#1e3a5f");
    const restored = editAppearance({ ...DEFAULT_APPEARANCE, backgroundOpacity: 0 }, "backgroundStyle", "box");
    assert.equal(restored.backgroundOpacity, 75);
    assert.equal(editAppearance({ ...DEFAULT_APPEARANCE, backgroundStyle: "none" }, "backgroundOpacity", 50).backgroundStyle, "box");
    assert.equal(syncWriteScope(false, ["profile", "profile_device"], 19), "profile");
    assert.equal(syncWriteScope(true, ["profile", "profile_device"], 24), "profile_device");
    assert.equal(syncWriteScope(false, ["profile", "profile_device"], 18), "profile_device");
    assert.deepEqual(subtitleControlSupport(contract(24, [appearanceDef, syncDef]), capability(24)), { delay: true, styling: true, deviceScope: true, syncDevice: true, syncAtProfile: true, textOpacity: true });
    assert.equal(subtitleControlSupport(contract(13, [appearanceDef, syncDef]), capability(13)).textOpacity, false);
    assert.equal(subtitleControlSupport(contract(24, [syncDef]), capability(24)).styling, false);
    assert.equal(appearanceValue(DEFAULT_APPEARANCE, false).textOpacity, undefined);
});

test("language rows float the preferred language and sort the rest by name", () => {
    const choices = languageChoices([{ code: "fr", label: "French" }, { code: "en", label: "English" }, { code: "ja" }], "en");
    assert.deepEqual(choices.suggested.map(choice => choice.code), ["en"]);
    assert.equal(choices.suggested[0]?.hint, "subtitleSearch.preferred");
    assert.deepEqual(choices.other.map(choice => choice.code), ["fr", "ja"]);
    assert.equal(choices.other.find(choice => choice.code === "ja")?.label, "Japanese");
});

async function signed() {
    const h = await connected();
    await signIn(h);
    const profile = (await h.core.profiles.list())[0];
    assert.ok(profile);
    h.core.profiles.select(profile);
    return h;
}

test("search is offered until the server says providers are unavailable, then cancels and retries", async () => {
    const h = await signed();
    const search = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    assert.equal(search.view.offered, true);
    h.fake.script(PROVIDERS, { status: 200, body: { ...available, enabled: false, state: "not_configured", providers: [] } });
    await search.refresh();
    assert.equal(search.view.offered, false);
    assert.equal(search.view.unavailableReason, "Not set up on this server");
    search.open();
    await search.pick("en");
    assert.equal(search.view.phase, "failed");
    assert.equal(h.fake.requests.some(request => request.path === SEARCH), false);
    h.fake.script(PROVIDERS, { status: 503, body: problem(503, "unavailable", "Down").body });
    await search.refresh();
    assert.equal(search.view.offered, false, "a failed probe is not an answer");
    search.destroy();
});

test("a failed language catalog is an error with a retry, not an empty list", async () => {
    const h = await signed();
    const search = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script("/settings/contract", problem(500, "internal_error", "Unavailable"));
    await search.refresh();
    search.open();
    await h.clock.advance(0);
    assert.equal(search.view.phase, "failed");
    assert.equal(search.view.canRetry, true);
    assert.equal(search.view.suggested.length + search.view.other.length, 0);
    setAppLanguage("en", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(search.view.message, "Subtitle search could not finish");
        assert.doesNotMatch(search.view.message, /Couldn't load subtitle languages/i);
    } finally { setAppLanguage(null); }
    setAppLanguage("de", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.notEqual(search.view.message, "Subtitle search could not finish");
    } finally { setAppLanguage(null); }
    h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }, { value: "fr", label: "French" }] } } } });
    await search.retry();
    assert.equal(search.view.phase, "languages");
    assert.deepEqual(search.view.other.map(choice => choice.code), ["en", "fr"]);
    search.destroy();
});

test("Try Again after a catalog failure reloads languages instead of repeating the previous search", async () => {
    const h = await signed();
    const languages = { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }, { value: "fr", label: "French" }] } } } };
    const search = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script("/settings/contract", languages);
    h.fake.script(SEARCH, { status: 200, body: { results: [], warnings: [] } });
    await search.refresh();
    search.open();
    await h.clock.advance(0);
    await search.pick("en");
    assert.equal(search.view.language, "en");
    search.close();
    h.fake.script("/settings/contract", problem(500, "internal_error", "Unavailable"));
    search.open();
    await h.clock.advance(0);
    assert.equal(search.view.phase, "failed");
    assert.equal(search.view.canRetry, true);
    assert.equal(search.view.suggested.length + search.view.other.length, 0);
    const searches = (): number => h.fake.requests.filter(request => request.path === SEARCH).length;
    const before = searches();
    h.fake.script("/settings/contract", languages);
    await search.retry();
    assert.equal(searches(), before, "a catalog failure must not search the previously chosen language");
    assert.equal(search.view.phase, "languages");
    assert.deepEqual([...search.view.suggested, ...search.view.other].map(choice => choice.code).sort(), ["en", "fr"]);
    h.fake.script("/settings/contract", problem(500, "internal_error", "Unavailable"));
    search.close();
    search.open();
    await h.clock.advance(0);
    assert.equal(search.view.phase, "failed");
    h.fake.script("/settings/contract", languages);
    search.back();
    await h.clock.advance(0);
    assert.equal(search.view.phase, "languages");
    assert.deepEqual([...search.view.suggested, ...search.view.other].map(choice => choice.code).sort(), ["en", "fr"]);
    assert.equal(searches(), before);
    search.destroy();
});

test("a language search can be cancelled and a failure can be retried without a second download", async () => {
    const h = await signed();
    const search = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }, { value: "fr", label: "French" }] } } } });
    await search.refresh();
    search.open();
    await h.clock.advance(0);
    assert.equal(search.view.suggested[0]?.code ?? search.view.other[0]?.code, "en");
    const held = h.fake.hold(SEARCH);
    const pending = search.pick("fr");
    assert.equal(search.view.phase, "searching");
    assert.match(search.view.status, /half a minute/);
    search.back();
    held.release();
    await pending;
    assert.equal(search.view.phase, "languages");
    h.fake.script(SEARCH, { status: 200, body: { results: [], warnings: ["One provider failed."] } });
    await search.pick("fr");
    assert.equal(search.view.phase, "results");
    assert.match(search.view.message, /No subtitles found for French/);
    assert.deepEqual(search.view.warnings, ["One provider failed."]);
    h.fake.script(SEARCH, problem(503, "unavailable", "Providers unavailable"));
    await search.pick("fr");
    assert.equal(search.view.phase, "failed");
    assert.equal(search.view.message, "Subtitle search could not finish");
    assert.equal(search.view.canRetry, true);
    search.destroy();
});

test("download is sent once and a stored row is handed to track selection", async () => {
    const h = await signed();
    const added: string[] = [];
    const search = new SubtitleSearch(h.core.session, FILE, id => { added.push(id); return true; }, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script(SEARCH, { status: 200, body: { results: [hit], warnings: [] } });
    await search.refresh();
    search.open();
    await search.pick("en");
    h.fake.script(DOWNLOAD, { status: 200, body: { subtitle: { id: "7", media_file_id: FILE, provider: "opensubtitles", language: "en", format: "srt", release_name: hit.release_name, score: 82, hearing_impaired: true, created_at: "2026-01-02T03:04:05.678Z" } } });
    await search.download("opensubtitles:opaque-result");
    await search.download("opensubtitles:opaque-result");
    assert.deepEqual(added, ["7"]);
    const downloads = h.fake.requests.filter(request => request.path === DOWNLOAD);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0]?.method, "POST");
    assert.deepEqual(downloads[0]?.body, { media_file_id: FILE, provider: "opensubtitles", subtitle_id: "opaque-result", language: "en", release_name: "Example.Release", score: 82, hearing_impaired: true });
    assert.equal(search.view.phase, "closed");
    search.destroy();
});

test("an uncertain download is not sent again and a refusal can be retried", async () => {
    const h = await signed();
    const search = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script(SEARCH, { status: 200, body: { results: [hit], warnings: [] } });
    await search.refresh();
    await search.pick("en");
    h.fake.dropNextAnswer(DOWNLOAD);
    await search.download(hit.provider + ":" + hit.id);
    setAppLanguage("en", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(search.view.message, "Silo couldn't confirm the download. If it was saved, it will be available the next time you play this video.");
        assert.doesNotMatch(search.view.message, /Auger couldn't confirm/i);
    } finally { setAppLanguage(null); }
    await search.download(hit.provider + ":" + hit.id);
    assert.equal(h.fake.requests.filter(request => request.path === DOWNLOAD).length, 1);
    h.fake.script(DOWNLOAD, problem(422, "validation_failed", "That subtitle is no longer offered."));
    const refused = new SubtitleSearch(h.core.session, FILE, () => false, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: available });
    h.fake.script(SEARCH, { status: 200, body: { results: [hit], warnings: [] } });
    await refused.refresh();
    await refused.pick("en");
    await refused.download(hit.provider + ":" + hit.id);
    setAppLanguage("en", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(refused.view.message, "Subtitle search could not finish");
    } finally { setAppLanguage(null); }
    assert.equal(refused.view.canRetry, true);
    search.destroy();
    refused.destroy();
});

function stored(key: string, scope: string, value: unknown, isSet = true) {
    return { status: 200, body: { key, scope, profile_id: "p-owner", ...(scope === "profile_device" ? { device_id: "device" } : {}), value, revision: 8, is_set: isSet } };
}

for (const missing of ["capability", "preferences"] as const) {
    test(`missing subtitle display ${missing} keeps unsupported edits disabled`, async () => {
        const h = await signed();
        if (missing === "preferences") {
            h.fake.script("/settings/contract/capabilities", { status: 200, body: capability(24) });
            h.fake.script("/settings/contract", { status: 200, body: contract(24, [appearanceDef]) });
            h.fake.script(`/settings/values?scope=profile_device&keys=${APPEARANCE}`, { status: 200, body: { revision: 24, items: [{ key: APPEARANCE, scope: "profile_device", profile_id: "p-owner", device_id: h.core.session.http.deviceId, is_set: false }] } });
        }
        const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined);
        await display.load();
        assert.equal(display.view?.styling, false);
        if (missing === "capability") assert.equal(display.view?.message, "");
        else assert.match(display.view?.message ?? "", /Could not load subtitle preferences/);
        display.destroy();
    });
}

for (const inherited of [false, true]) for (const supportedSync of [false, true]) {
    test(`appearance edits load effective values with inherited reset ${inherited} and sync ${supportedSync}`, async () => {
        const h = await signed();
        h.fake.script("/settings/contract/capabilities", { status: 200, body: capability(24) });
        h.fake.script("/settings/contract", { status: 200, body: contract(24, [appearanceDef, ...(supportedSync ? [syncDef] : [])]) });
        h.fake.script(`/settings/values?scope=profile_device&keys=${APPEARANCE}`, { status: 200, body: { revision: 24, items: [{ key: APPEARANCE, scope: "profile_device", profile_id: "p-owner", device_id: h.core.session.http.deviceId, is_set: inherited }] } });
        const effective = (color: string, sync: number): void => {
            h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify({ ...DEFAULT_APPEARANCE, fontColor: color }) } });
            if (supportedSync) h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: sync }] } });
        };
        effective("#00ff00", 400);
        const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined);
        await display.load();
        if (inherited) {
            effective("#ff0000", 100);
            for (const key of supportedSync ? [APPEARANCE, SYNC] : [APPEARANCE]) {
                h.fake.script(`/settings/values?scope=profile_device&keys=${key}`, { status: 200, body: { revision: 24, items: [{ key, scope: "profile_device", profile_id: "p-owner", device_id: h.core.session.http.deviceId, is_set: false }] } });
            }
            h.fake.script(`/settings/values/${APPEARANCE}?scope=profile_device`, { status: 204 });
            h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
            await display.setDeviceOverride(false);
        }
        h.fake.script(`/settings/values/${APPEARANCE}?scope=profile`, stored(APPEARANCE, "profile", DEFAULT_APPEARANCE));
        await display.setSize("small");
        const write = h.fake.requests.filter(request => request.method === "PUT").at(-1);
        assert.equal((write?.body?.value as { fontColor?: string }).fontColor, inherited ? "#ff0000" : "#00ff00");
        assert.equal(display.view?.delayMs, supportedSync ? inherited ? 100 : 400 : 0);
        if (!supportedSync) assert.equal(h.fake.requests.some(request => request.path === `/settings/values/effective?keys=${SYNC}`), false);
        display.destroy();
    });
}

test("delay and appearance write the advertised scope and a failed write is recoverable", async () => {
    const h = await signed();
    let applied: { appearance: typeof DEFAULT_APPEARANCE; sync: number } | undefined;
    h.fake.script("/settings/contract/capabilities", { status: 200, body: capability(24) });
    h.fake.script("/settings/contract", { status: 200, body: contract(24, [appearanceDef, syncDef]) });
    h.fake.script(`/settings/values?scope=profile_device&keys=${APPEARANCE}`, { status: 200, body: { revision: 24, items: [{ key: APPEARANCE, scope: "profile_device", profile_id: "p-owner", device_id: h.core.session.http.deviceId, is_set: false }] } });
    const display = new SubtitleDisplay(h.core.session, "p-owner", (appearance, sync) => { applied = { appearance, sync }; }, () => undefined);
    h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify(DEFAULT_APPEARANCE) } });
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: 0 }] } });
    await display.load();
    display.adopt(DEFAULT_APPEARANCE, 0);
    assert.equal(display.view?.delay, true);
    h.fake.script(`/settings/values/${SYNC}?scope=profile`, stored(SYNC, "profile", 100));
    await display.setDelay(100);
    assert.equal(applied?.sync, 100);
    assert.equal(h.fake.requests.filter(request => request.path === `/settings/values/${SYNC}?scope=profile`).at(-1)?.body?.value, 100);
    h.fake.script(`/settings/values/${SYNC}?scope=profile`, problem(503, "unavailable", "Unavailable"));
    await display.setDelay(200);
    assert.equal(display.view?.delayMs, 100);
    assert.match(display.view?.message ?? "", /Try again/);
    h.fake.script(`/settings/values/${APPEARANCE}?scope=profile`, stored(APPEARANCE, "profile", { ...DEFAULT_APPEARANCE, fontSize: "small" }));
    await display.setSize("small");
    assert.equal(applied?.appearance.fontSize, "small");
    h.fake.script(`/settings/values/${APPEARANCE}?scope=profile_device`, stored(APPEARANCE, "profile_device", DEFAULT_APPEARANCE));
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, stored(SYNC, "profile_device", 100));
    await display.setDeviceOverride(true);
    h.fake.script(`/settings/values/${APPEARANCE}?scope=profile_device`, stored(APPEARANCE, "profile_device", { ...DEFAULT_APPEARANCE, position: "top" }));
    await display.setPosition("top");
    const deviceWrite = h.fake.requests.filter(request => request.method === "PUT" && request.path === `/settings/values/${APPEARANCE}?scope=profile_device`).at(-1);
    assert.equal((deviceWrite?.body?.value as { position?: string }).position, "top");
    display.destroy();
});

function delayDeletes(h: { fake: { requests: readonly { method: string; path: string }[] } }): number {
    return h.fake.requests.filter(request => request.method === "DELETE" && request.path === `/settings/values/${SYNC}?scope=profile_device`).length;
}

/** One subtitle-display open. A later open that wrongly decides again can still see the device row and delete it. */
function primeDisplay(h: Awaited<ReturnType<typeof signed>>, revision: number, syncSet: boolean, syncValue: number, scopes: readonly string[] = ["profile", "profile_device"]): void {
    const deviceId = h.core.session.http.deviceId;
    const row = (key: string, isSet: boolean) => ({ status: 200, body: { revision, items: [{ key, scope: "profile_device", profile_id: "p-owner", device_id: deviceId, is_set: isSet }] } });
    h.fake.script("/settings/contract/capabilities", { status: 200, body: capability(revision) });
    h.fake.script("/settings/contract", { status: 200, body: contract(revision, [appearanceDef, { ...syncDef, allowed_scopes: scopes }]) });
    h.fake.script(`/settings/values?scope=profile_device&keys=${APPEARANCE}`, row(APPEARANCE, false));
    h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify(DEFAULT_APPEARANCE) } });
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: syncValue }] } });
    h.fake.script(`/settings/values?scope=profile_device&keys=${SYNC}`, row(SYNC, syncSet));
}

test("a partially saved player switch retries in the same direction without rewriting confirmed rows", async () => {
    const h = await signed();
    const settings = new FakeSettings(h.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    const brightness = "playback.subtitle_brightness";
    const device = settings.device("p-owner", h.core.session.http.deviceId);
    settings.profile().set(APPEARANCE, { fontSize: "small" });
    settings.profile().set(SYNC, 450);
    settings.profile().set(brightness, { sdr: 63, hdr: 50, dolbyVision: 20 });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(display.view?.deviceOverride, false);
    const failTiming = () => h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, problem(503, "unavailable", "Unavailable"));
    failTiming();
    await display.setDeviceOverride(true);
    assert.match(display.view?.message ?? "", /Try again/);
    assert.equal(display.view?.deviceOverride, true);
    assert.equal(device.has(APPEARANCE), true);
    assert.equal(device.has(SYNC), false);
    await display.setDeviceOverride(true);
    assert.equal(display.view?.message, "");
    assert.equal(h.fake.requests.filter(r => r.method === "PUT" && r.path.includes(APPEARANCE)).length, 1);
    assert.equal(device.get(SYNC), 450);
    assert.deepEqual(device.get(brightness), { sdr: 63, hdr: 50, dolbyVision: 20 });
    settings.profile().set(APPEARANCE, { fontSize: "large" });
    settings.profile().set(SYNC, -200);
    settings.profile().set(brightness, { sdr: 35, hdr: 40, dolbyVision: 45 });
    failTiming();
    await display.setDeviceOverride(false);
    assert.match(display.view?.message ?? "", /Try again/);
    assert.equal(display.view?.deviceOverride, true);
    assert.equal(device.has(APPEARANCE), false);
    await display.setDeviceOverride(false);
    assert.equal(display.view?.message, "");
    assert.equal(display.view?.deviceOverride, false);
    assert.equal(display.view?.delayMs, -200);
    assert.equal(display.view?.appearance.fontSize, "large");
    assert.equal(display.brightnessPreference?.levels.sdr, 35);
    assert.equal(device.size, 0);
    assert.equal(h.fake.requests.filter(r => r.method === "DELETE" && r.path.includes(APPEARANCE)).length, 1);
    display.destroy();
});

test("a failed read after turning the player switch off cannot send this TV's style to the Profile", async () => {
    const h = await signed();
    const settings = new FakeSettings(h.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    const device = settings.device("p-owner", h.core.session.http.deviceId);
    settings.profile().set(APPEARANCE, { fontSize: "small" });
    device.set(APPEARANCE, { fontSize: "large", position: "top" });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    h.fake.script("/settings/values/effective?keys=playback.subtitle_brightness", problem(422, "validation_failed", "injected"));
    await display.setDeviceOverride(false);
    assert.equal(device.has(APPEARANCE), false);
    assert.match(display.view?.message ?? "", /Try again/);
    assert.equal(display.view?.deviceOverride, true);
    await display.setSize("medium");
    assert.deepEqual(settings.profile().get(APPEARANCE), { fontSize: "small" });
    assert.equal((device.get(APPEARANCE) as { fontSize: string }).fontSize, "medium");
    await display.setDeviceOverride(false);
    assert.equal(display.view?.message, "");
    assert.equal(display.view?.deviceOverride, false);
    assert.equal(display.view?.appearance.fontSize, "small");
    assert.equal(device.size, 0);
    display.destroy();
});

test("an edit after a failed read of the Profile saves every deleted TV setting again", async () => {
    for (const edit of ["brightness", "size", "delay"] as const) {
        const h = await signed();
        const settings = new FakeSettings(h.fake);
        settings.revision = 32;
        settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
        const device = settings.device("p-owner", h.core.session.http.deviceId);
        settings.profile().set(APPEARANCE, { fontSize: "small" });
        device.set(APPEARANCE, { ...DEFAULT_APPEARANCE, fontSize: "large" });
        device.set(SYNC, 250);
        device.set("playback.subtitle_brightness", { sdr: 55, hdr: 60, dolbyVision: 100 });
        const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
        await display.load();
        h.fake.script("/settings/values/effective?keys=playback.subtitle_brightness", problem(422, "validation_failed", "injected"));
        await display.setDeviceOverride(false);
        assert.equal(device.size, 0, edit);
        if (edit === "brightness") await display.setBrightness("sdr", 40);
        else if (edit === "size") await display.setSize("medium");
        else await display.setDelay(400);
        assert.equal(display.view?.message, "", edit);
        assert.deepEqual(device.get(APPEARANCE), { ...DEFAULT_APPEARANCE, fontSize: edit === "size" ? "medium" : "large" }, edit);
        assert.equal(device.get(SYNC), edit === "delay" ? 400 : 250, edit);
        assert.deepEqual(device.get("playback.subtitle_brightness"), { sdr: edit === "brightness" ? 40 : 55, hdr: 60, dolbyVision: 100 }, edit);
        assert.deepEqual([...settings.profile().keys()], [APPEARANCE], edit);
        display.destroy();
    }
});

test("brightness alone turns the player switch on, and a delay edit completes the TV settings", async () => {
    const h = await signed();
    const settings = new FakeSettings(h.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    const device = settings.device("p-owner", h.core.session.http.deviceId);
    settings.profile().set(APPEARANCE, { fontSize: "small" });
    settings.profile().set(SYNC, 180);
    settings.profile().set("playback.subtitle_brightness", { hdr: 61 });
    device.set("playback.subtitle_brightness", { sdr: 55, dolbyVision: 78 });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(display.view?.deviceOverride, true);
    assert.equal(device.size, 1);
    await display.setDelay(300);
    assert.equal(display.view?.message, "");
    assert.equal(device.get(SYNC), 300);
    assert.equal(settings.profile().get(SYNC), 180);
    assert.deepEqual(device.get(APPEARANCE), { ...DEFAULT_APPEARANCE, fontSize: "small" });
    assert.deepEqual(device.get("playback.subtitle_brightness"), { sdr: 55, dolbyVision: 78 });
    await display.setDeviceOverride(false);
    await display.setDeviceOverride(true);
    assert.deepEqual(device.get("playback.subtitle_brightness"), { sdr: 100, hdr: 61, dolbyVision: 100 });
    display.destroy();
});

test("the player switch leaves revision 18 timing and Profile-only brightness at their own scopes", async () => {
    for (const revision of [18, 32]) {
        const h = await signed();
        const settings = new FakeSettings(h.fake);
        settings.revision = revision;
        settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
        settings.brightnessScopes = ["profile"];
        const device = settings.device("p-owner", h.core.session.http.deviceId);
        if (revision === 18) device.set(SYNC, 680);
        const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
        await display.load();
        await display.setDeviceOverride(true);
        assert.equal(display.view?.deviceOverride, true);
        assert.equal(device.get(SYNC), revision === 18 ? 680 : 0);
        if (revision === 32) {
            await display.setBrightness("sdr", 45);
            assert.deepEqual(settings.profile().get("playback.subtitle_brightness"), { sdr: 45, hdr: 100, dolbyVision: 100 });
            assert.equal(device.has("playback.subtitle_brightness"), false);
        }
        await display.setDeviceOverride(false);
        assert.equal(display.view?.message, "");
        assert.equal(device.get(SYNC), revision === 18 ? 680 : undefined);
        if (revision === 18) assert.equal(h.fake.requests.some(r => r.path.includes(SYNC) && r.path.includes("profile_device")), false);
        display.destroy();
    }
});

test("a player edit reads an unknown brightness override again before it picks the Profile or this TV", async () => {
    const h = await signed();
    const settings = new FakeSettings(h.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = settings.remainingRows = true;
    const device = settings.device("p-owner", h.core.session.http.deviceId);
    settings.profile().set(APPEARANCE, { fontSize: "small" });
    settings.profile().set(SYNC, 180);
    device.set("playback.subtitle_brightness", { sdr: 55, hdr: 40, dolbyVision: 100 });
    const failRead = () => h.fake.script("/settings/values/effective?keys=playback.subtitle_brightness", problem(422, "validation_failed", "injected"));
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    failRead();
    await display.load();
    const puts = () => h.fake.requests.filter(r => r.method === "PUT").length;
    for (const edit of [() => display.setSize("large"), () => display.setDelay(300)]) {
        failRead();
        await edit();
        assert.match(display.view?.message ?? "", /Try again/);
        assert.equal(puts(), 0, "nothing is saved while the scope is unknown");
    }
    await display.setSize("large");
    assert.equal(display.view?.message, "");
    assert.equal(display.view?.deviceOverride, true);
    assert.equal(display.brightnessPreference?.levels.sdr, 55);
    assert.deepEqual(settings.profile().get(APPEARANCE), { fontSize: "small" });
    assert.equal((device.get(APPEARANCE) as { fontSize: string }).fontSize, "large");
    assert.equal(device.get(SYNC), 180);
    display.destroy();
});

test("an unreadable brightness override cannot trigger the one-time timing clear", async () => {
    const h = await signed();
    const settings = new FakeSettings(h.fake);
    settings.revision = 32;
    settings.subtitleBrightness = settings.subtitleSync = true;
    const device = settings.device("p-owner", h.core.session.http.deviceId);
    device.set(SYNC, 450);
    device.set("playback.subtitle_brightness", { sdr: 55 });
    h.fake.script("/settings/values/effective?keys=playback.subtitle_brightness", problem(422, "validation_failed", "injected"));
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.match(display.view?.message ?? "", /Reopen/);
    assert.equal(delayDeletes(h), 0);
    assert.equal(device.get(SYNC), 450);
    display.destroy();
});

test("a leftover device delay is removed once when this TV does not keep its own appearance", async () => {
    const h = await signed();
    primeDisplay(h, 24, true, 800);
    primeDisplay(h, 24, true, 250);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: 250 }] } });
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(delayDeletes(h), 1);
    assert.equal(display.view?.delayMs, 250);
    assert.equal(display.view?.message, "");
    display.destroy();
    const again = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await again.load();
    assert.equal(delayDeletes(h), 1, "a second open does not send the clear again");
    assert.equal(again.view?.delayMs, 250);
    again.destroy();
});

test("a leftover device delay waits until a pending delay write settles", async () => {
    const h = await signed();
    const timing = `/settings/values?scope=profile_device&keys=${SYNC}`;
    primeDisplay(h, 24, true, 800);
    primeDisplay(h, 24, true, 250);
    h.fake.script(`/settings/values/${SYNC}?scope=profile`, stored(SYNC, "profile", 400));
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: 250 }] } });
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const heldTiming = h.fake.hold(timing);
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    const loading = display.load();
    for (let step = 0; step < 8; step++) await h.clock.advance(0);
    const heldWrite = h.fake.hold(`/settings/values/${SYNC}?scope=profile`);
    const writing = display.setDelay(400);
    for (let step = 0; step < 4; step++) await h.clock.advance(0);
    heldTiming.release();
    for (let step = 0; step < 4; step++) await h.clock.advance(0);
    assert.equal(delayDeletes(h), 0, "the clear waits while the delay write is still owed");
    heldWrite.release();
    await writing;
    await loading;
    assert.equal(delayDeletes(h), 1);
    assert.equal(display.view?.delayMs, 250);
    display.destroy();
    const again = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await again.load();
    assert.equal(delayDeletes(h), 1);
    again.destroy();
});

test("a leftover device delay waits while the one-time settings migration is unfinished", async () => {
    const h = await signed();
    const scope = subtitleSettingsScope(h.core.session, "p-owner");
    assert.ok(scope !== undefined);
    h.storage.setItem(`silo.native.player.serverDeviceSettingsMigration.${scope}`, "false");
    primeDisplay(h, 24, true, 800);
    primeDisplay(h, 24, true, 250);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: 250 }] } });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(delayDeletes(h), 0);
    assert.equal(display.view?.delayMs, 800);
    h.storage.setItem(`silo.native.player.serverDeviceSettingsMigration.${scope}`, "true");
    await display.load();
    assert.equal(delayDeletes(h), 1);
    assert.equal(display.view?.delayMs, 250);
    display.destroy();
});

test("a failed leftover delay clear is retried once and then left alone", async () => {
    const h = await signed();
    primeDisplay(h, 24, true, 800);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, problem(503, "unavailable", "Unavailable"));
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(delayDeletes(h), 1);
    assert.equal(display.view?.delayMs, 800);
    assert.equal(display.view?.message, "");
    display.destroy();

    primeDisplay(h, 24, true, 250);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const retried = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await retried.load();
    assert.equal(delayDeletes(h), 2, "the journal retries the failed clear");
    assert.equal(retried.view?.delayMs, 250);
    retried.destroy();

    primeDisplay(h, 24, true, 300);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const later = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await later.load();
    assert.equal(delayDeletes(h), 2, "an offset saved after the one decision is left alone");
    assert.equal(later.view?.delayMs, 300);
    later.destroy();
});

test("a failed leftover delay clear is dropped when the server no longer stores it per profile", async () => {
    const h = await signed();
    primeDisplay(h, 24, true, 800);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, problem(503, "unavailable", "Unavailable"));
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await display.load();
    assert.equal(delayDeletes(h), 1);
    display.destroy();

    primeDisplay(h, 18, true, 400, ["profile_device"]);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const older = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await older.load();
    assert.equal(delayDeletes(h), 1, "revision 18 keeps the only offset it can store");
    assert.equal(older.view?.delayMs, 400);
    older.destroy();

    primeDisplay(h, 24, true, 400);
    h.fake.script(`/settings/values/${SYNC}?scope=profile_device`, { status: 204 });
    const returned = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined, h.storage);
    await returned.load();
    assert.equal(delayDeletes(h), 1, "the owed clear was dropped with the older server and is not decided again");
    returned.destroy();
});

/** Live `player.subtitle_sync_ms`: profile scope arrives as `{scope, introduced_in}` from revision 19. Earlier revisions have device timing only. */
const taggedSync = { key: SYNC, introduced_in: 1, persistence: "remote", allowed_scopes: [{ scope: "profile", introduced_in: 19 }, "profile_device"], resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "integer", minimum: -10000, maximum: 10000 }, default_value: 0, unit: "milliseconds", recommended_control: "slider" };
const liveAppearance = { key: APPEARANCE, introduced_in: 1, persistence: "remote", allowed_scopes: ["profile", "profile_device"], resolution_order: ["profile_device", "profile", "default"], value_schema: { type: "object", schema_ref: "subtitle-appearance.json" }, default_value: DEFAULT_APPEARANCE, recommended_control: "panel" };

function liveContract(revision = 27) {
    const base = fixture("settings_contract_ok");
    const definitions = Array.isArray(base.definitions) ? [...base.definitions, liveAppearance, taggedSync] : [liveAppearance, taggedSync];
    return { ...base, revision, definitions };
}

test("a revision-tagged delay scope is a profile scope from the revision that added it", () => {
    const support = subtitleControlSupport(liveContract(27), capability(27));
    assert.equal(support.delay, true);
    assert.equal(support.styling, true);
    assert.equal(support.syncAtProfile, true);
    assert.deepEqual(allowedScopes(liveContract(27), SYNC), ["profile", "profile_device"]);
    const older = subtitleControlSupport(liveContract(18), capability(18));
    assert.equal(older.delay, true);
    assert.equal(older.syncAtProfile, false);
    assert.deepEqual(allowedScopes(liveContract(18), SYNC), ["profile_device"]);
});

test("the settings contract the Settings screen accepts still loads subtitle preferences", async () => {
    const body = liveContract();
    const decoded = decodeSettingsContract(body);
    assert.ok(decoded.definitions.some(def => def.key === AUDIO_KEY));
    assert.ok(decoded.definitions.some(def => def.key === APPEARANCE));
    const h = await signed();
    const deviceId = h.core.session.http.deviceId;
    const deviceRow = (key: string) => ({ status: 200, body: { revision: 27, items: [{ key, scope: "profile_device", profile_id: "p-owner", device_id: deviceId, is_set: false }] } });
    h.fake.script("/settings/contract/capabilities", { status: 200, body: capability(27) });
    h.fake.script("/settings/contract", { status: 200, body });
    h.fake.script(`/settings/values?scope=profile_device&keys=${APPEARANCE}`, deviceRow(APPEARANCE));
    h.fake.script(`/settings/values?scope=profile_device&keys=${SYNC}`, deviceRow(SYNC));
    h.fake.script("/settings/subtitle-appearance/effective", { status: 200, body: { profile_id: "p-owner", effective_value: JSON.stringify(DEFAULT_APPEARANCE) } });
    h.fake.script(`/settings/values/effective?keys=${SYNC}`, { status: 200, body: { items: [{ key: SYNC, value: 400 }] } });
    const display = new SubtitleDisplay(h.core.session, "p-owner", () => undefined, () => undefined);
    await display.load();
    const paths = h.fake.requests.map(request => request.path);
    assert.equal(display.view?.message, "");
    assert.equal(display.view?.delay, true);
    assert.equal(display.view?.styling, true);
    assert.equal(display.view?.delayMs, 400);
    assert.ok(paths.includes("/settings/subtitle-appearance/effective"));
    assert.ok(paths.includes(`/settings/values/effective?keys=${SYNC}`));
    display.destroy();
});

// SubtitleSearchMenu.swift:320 and PlayerViewModel.swift:9095 (silo-apple main 71a3beb9): the adding line and the not-set-up
// reason read subtitleSearch.adding and subtitleSearch.notSetUpShort. They are worded when the view is read, so a language
// file that lands later redraws them.
test("the not-set-up reason and the adding line read in the shown language, and follow a language change", async () => {
    const h = await signed();
    const search = new SubtitleSearch(h.core.session, FILE, () => true, () => undefined);
    h.fake.script(PROVIDERS, { status: 200, body: { ...available, enabled: false, state: "not_configured", providers: [] } });
    await search.refresh();
    assert.equal(search.view.unavailableReason, "Not set up on this server", "English is unchanged");
    setAppLanguage("de", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(search.view.unavailableReason, "Auf diesem Server nicht eingerichtet");
        await search.pick("en");
        assert.equal(search.view.message, "Auf diesem Server nicht eingerichtet");
        const adding = new SubtitleSearch(h.core.session, FILE, () => true, () => undefined);
        h.fake.script(PROVIDERS, { status: 200, body: available });
        h.fake.script(SEARCH, { status: 200, body: { results: [hit], warnings: [] } });
        await adding.refresh();
        await adding.pick("en");
        const held = h.fake.hold(DOWNLOAD);
        const pending = adding.download(hit.provider + ":" + hit.id);
        assert.equal(adding.view.status, "Untertitel wird hinzugefügt …");
        setAppLanguage("ar", SHIPPED_LANGUAGES, ["en-AU"]);
        assert.equal(adding.view.status, "جارٍ إضافة الترجمة…", "a later language rewords the line already shown");
        held.release();
        await pending;
        adding.destroy();
    } finally { setAppLanguage(null); }
    search.destroy();
});

test("resultDetail and search empty/searching copy use Apple catalog keys and locale digits (#780)", async () => {
    assert.equal(resultDetail({ language: "en", downloads: 1200, hearingImpaired: true }), "English • 1200 downloads • HI");
    assert.equal(resultDetail({ language: "fr", downloads: 0, hearingImpaired: false }), "French");
    setAppLanguage("de", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.equal(resultDetail({ language: "en", downloads: 1200, hearingImpaired: true }), "English • 1200 Downloads • HI");
    } finally { setAppLanguage(null); }
    setAppLanguage("ar", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        const arabicDetail = resultDetail({ language: "en", downloads: 42, hearingImpaired: true });
        assert.ok(arabicDetail.includes("٤٢"), `expected Arabic-Indic digits in ${arabicDetail}`);
        const h = await signed();
        const search = new SubtitleSearch(h.core.session, FILE, () => true, () => undefined);
        h.fake.script(PROVIDERS, { status: 200, body: available });
        h.fake.script(SEARCH, { status: 200, body: { results: [], warnings: [] } });
        await search.refresh();
        const held = h.fake.hold(SEARCH);
        const pending = search.pick("en");
        assert.notEqual(search.view.status, "Searching providers… This can take up to half a minute.");
        held.release();
        await pending;
        assert.notEqual(search.view.message, "No subtitles found for English.");
        search.destroy();
    } finally { setAppLanguage(null); }
});
