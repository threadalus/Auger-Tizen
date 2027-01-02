// The player in German and Arabic (silo-apple tvOS Screens/Player: TVPlayerInfoHUD.swift, TVPlayerTransportCluster.swift,
// TVIntroSkipPill.swift, upNext.* keys): the transport, the Info, Stats, Video, Audio and Subtitles panes, Up Next, the skip
// pill and the error wall read from the catalog under Apple's keys. Text Apple has no key for stays English, and the server's
// titles and track names are never translated. In Arabic the panel, Up Next, the buffering card and the error page mirror, as in
// Apple's player; only the transport, the scrubber and its time row stay left to right (`.mediaLayoutDirection()`,
// TVPlayerControls.swift lines 325, 555, 557 and 575), with the remote's physical keys.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { DEFAULT_APPEARANCE } from "../../src/contracts/v2/subtitles.ts";
import type { PlaybackView, TrackView } from "../../src/player/controller.ts";
import { UP_NEXT_PREVIEW, upNextPreviewLeft } from "../../src/player/upNextPreview.ts";
import { percentText } from "../../src/i18n/format.ts";
import { formattingLocale, SHIPPED_LANGUAGES } from "../../src/i18n/language.ts";
import { integerText } from "../../src/i18n/numbers.ts";
import { type MessageKey, translate, translateTv } from "../../src/i18n/translate.ts";
import { registerSourceCatalogs } from "../native/support/catalogs.ts";
import { suiteBrowser } from "./support/tv.ts";

registerSourceCatalogs();

const ORIGIN = "https://tv.example.test";
const CSS = ["theme.css", "app.css", "ui/browse.css", "player/player.css"].map(name => readFileSync(new URL(`../../src/${name}`, import.meta.url), "utf8")).join("\n");
const HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Silo</title>
<link rel="stylesheet" href="player.css">
<style>#sibling { position: absolute; inset: 0; background: #000; }</style></head>
<body><main id="root"></main><script src="harness.js"></script></body></html>`;
const BACK = 10009;
const ENTER = 13;
const LEFT = 37;
const RIGHT = 39;
const UP = 38;
const DOWN = 40;

const catalog = (tag: string): Record<string, string> => JSON.parse(readFileSync(new URL(`../../src/i18n/catalog/${tag}.json`, import.meta.url), "utf8")) as Record<string, string>;
const text = (key: Parameters<typeof translate>[0], language: string, args?: Parameters<typeof translate>[1]): string => translate(key, args, language);
const upper = (value: string, language: string): string => value.toLocaleUpperCase(language);

const TRACKS: TrackView = {
    audio: { state: "ready", choices: [{ id: "a0", label: "English · 5.1 · EAC3" }, { id: "a1", label: "Japanese" }] },
    selectedAudioId: "a0",
    subtitles: [{ id: "s0", label: "English" }],
    selectedSubtitleId: undefined,
    subtitleMode: "off",
    change: { state: "idle" },
    notices: [],
    subtitleTools: {
        overlay: true,
        search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
        display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
    },
};
const rows = (pairs: readonly (readonly [string, string])[]): { label: string; value: string }[] => pairs.map(([label, value]) => ({ label, value }));
const STATS = {
    nowPlaying: rows([["Video", "1080p"], ["Audio", "English · EAC3 5.1"], ["Subtitles", "Off"], ["Playback", "Direct play"]]),
    playback: rows([["Playback", "Direct play · MKV"], ["Dynamic range", "SDR"]]),
    stream: rows([["Playback status", "Playing"]]),
    engine: rows([["Delivery", "Original HTTP"], ["Source", "media.example"]]),
};
const HUD = { chapters: [{ title: "Opening", seconds: 0 }], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false, metadata: { genres: [], seriesTitle: "Die Serie", year: 1999 } as never };
const playing = (extra: Partial<Extract<PlaybackView, { phase: "playing" | "paused" }>> = {}): Extract<PlaybackView, { phase: "playing" | "paused" }> => ({
    phase: "playing", title: "The Movie", positionSeconds: 754, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: TRACKS, hud: HUD, ...extra,
});

const browser = suiteBrowser(() => chromium.launch());
let script: string;
before(async () => {
    const result = await build({ entryPoints: [new URL("./playerHarness.ts", import.meta.url).pathname], bundle: true, format: "iife", target: "chrome108", write: false, logLevel: "silent" });
    script = result.outputFiles[0]?.text ?? "";
});
after(async () => { await browser.close(); });

const shown = new WeakMap<Page, string | undefined>();
/** The key that moves toward the end of a mirrored row: Left in Arabic, Right otherwise. */
const toEnd = (page: Page): number => shown.get(page) === "ar" ? LEFT : RIGHT;
/** The key that moves back toward the start of a mirrored row. */
const toStart = (page: Page): number => shown.get(page) === "ar" ? RIGHT : LEFT;

async function open(language: string | undefined): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    shown.set(page, language);
    await page.route("**/*", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/fonts/InterVariable.woff2") { await route.fulfill({ status: 200, contentType: "font/woff2", body: readFileSync(new URL("../../app/fonts/InterVariable.woff2", import.meta.url)) }); return; }
        if (path.startsWith("/img/")) { await route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(new URL(`../../app/img/${path.slice(5)}`, import.meta.url)) }); return; }
        const body = path === "/index.html" ? HTML : path === "/harness.js" ? script : path === "/player.css" ? CSS : undefined;
        if (body === undefined) { await route.abort("internetdisconnected"); return; }
        await route.fulfill({ status: 200, contentType: path.endsWith(".js") ? "application/javascript" : path.endsWith(".css") ? "text/css" : "text/html", body });
    });
    await page.clock.install({ time: new Date("2026-11-05T00:00:00Z") });
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.goto(`${ORIGIN}/index.html`);
    if (language !== undefined) await page.evaluate(([tag, strings]) => window.player.setLanguage(tag as string, strings as Record<string, string>), [language, catalog(language)] as const);
    return page;
}
const remote = (page: Page, keyCode: number): Promise<void> => page.evaluate(code => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true }));
}, keyCode);
const show = (page: Page, view: PlaybackView): Promise<void> => page.evaluate(next => window.player.show(next), view);
/** Transport is physical left to right. */
async function openPanel(page: Page, target: "audio" | "subtitles" | "playback" | "stats" | "info"): Promise<void> {
    if (await focusedId(page) !== "pause") {
        // From another button, Down enters the rows. Reset through the timeline.
        if (await page.locator(".player-transport :focus").count()) await remote(page, UP);
        await remote(page, DOWN);
        assert.equal(await focusedId(page), "pause");
    }
    for (const id of ["subtitles", "audio", "playback"]) {
        await remote(page, RIGHT);
        assert.equal(await focusedId(page), id);
        if (target === id) break;
    }
    await remote(page, ENTER);
    if (target === "info" || target === "stats") {
        for (let step = 0; step < 10 && await focusedId(page) !== `playback-${target}`; step += 1) await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await focusedId(page), target);
    }
}
const texts = (page: Page, selector: string): Promise<string[]> => page.locator(selector).allTextContents();
const label = (page: Page, key: string): Promise<string | null> => page.locator(`[data-focus="${key}"]`).first().getAttribute("aria-label");

for (const language of ["de", "ar"]) {
    // PlayerView (silo-apple main 9dabb621): loadingContent shows upNextFinding (upNextPicking in a Shuffle) with no message, and
    // finishedContent shows upNextEndOfPlayback over finishedMessage (upNextNoNext, upNextShuffleDone, a lookup failure).
    test(`the end-of-playback card reads Apple's words in ${language} in every state`, async () => {
        const page = await open(language);
        const card = async (): Promise<[string | null, string | null]> => [await page.locator(".player-next-up .player-title").textContent(), await page.locator(".player-next-up .player-error-text").textContent()];
        const completion = (state: "finalizing" | "resolving" | "ready" | "failed", status: MessageKey, extra: { shuffle?: true; failure?: "session"; episode?: true; finishedTitle?: string; deck?: readonly { contentId: string; fileId: string; title: string; startSeconds: number }[] } = {}): Extract<PlaybackView, { phase: "completion" }> => ({ phase: "completion", status, state, next: undefined, retryable: state === "failed", ...extra });
        try {
            for (const state of ["finalizing", "resolving"] as const) {
                await show(page, completion(state, "upNext.headingEnded"));
                assert.deepEqual(await card(), [text("upNext.finding", language), ""], `${state}: Apple's loading card, no separate ending stage`);
            }
            await show(page, completion("resolving", "upNext.headingShuffle", { shuffle: true }));
            assert.deepEqual(await card(), [text("upNext.picking", language), ""]);
            await show(page, completion("failed", "upNext.headingFinished"));
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("upNext.lookupFailedAlone", language)]);
            await show(page, completion("failed", "upNext.headingFinished", { failure: "session" }));
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("errors.apple.playback.invalidSample", language)], "a failed STOP says the progress was not recorded, not that a lookup failed");
            await show(page, completion("ready", "upNext.headingFinished", { episode: true }));
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("upNext.noNext", language)]);
            // silo-apple 199deab1 finishedMessage: a finished movie with no On Deck gets no message, and the headline names what finished.
            await show(page, completion("ready", "upNext.headingFinished", { finishedTitle: "Andor" }));
            assert.deepEqual(await card(), [text("upNext.finishedTitle", language, { title: "Andor" }), ""]);
            const deck = [{ contentId: "movie:1", fileId: "9", title: "Bright", startSeconds: 0 }];
            await show(page, { ...completion("ready", "upNext.headingFinished", { finishedTitle: "Andor" }), deck });
            assert.deepEqual(await card(), [text("upNext.finishedTitle", language, { title: "Andor" }), text("upNext.pickFromOnDeck", language)]);
            await show(page, { ...completion("ready", "upNext.headingFinished", { episode: true }), deck });
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("upNext.noNextOnDeck", language)]);
            await show(page, { ...completion("failed", "upNext.headingFinished"), deck });
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("upNext.lookupFailed", language)]);
            await show(page, completion("ready", "upNext.headingFinished", { shuffle: true }));
            assert.deepEqual(await card(), [text("upNext.endOfPlayback", language), text("upNext.shuffleDone", language)]);
            for (const key of ["upNext.finding", "upNext.picking", "upNext.endOfPlayback", "upNext.lookupFailed", "upNext.lookupFailedAlone", "upNext.noNext", "upNext.noNextOnDeck", "upNext.pickFromOnDeck", "upNext.shuffleDone", "upNext.finishedTitle", "errors.apple.playback.invalidSample"] as const) {
                assert.notEqual(catalog(language)[key], undefined, `${key} ships in ${language}`);
            }
        } finally { await page.close(); }
    });

    test(`the transport and its labels read in ${language}`, async () => {
        const page = await open(language);
        try {
            await show(page, playing({ nextButton: "episode" }));
            assert.equal(await label(page, "pause"), text("player.audio.pause", language));
            assert.equal(await page.locator('[data-focus="backward"], [data-focus="forward"], [data-focus="close"]').count(), 0);
            for (const [key, name] of [["up-next", "settings.playback.nextEpisode"], ["audio", "options.tabAudio"], ["subtitles", "options.tabSubtitles"], ["playback", "player.hud.playback"]] as const) {
                assert.equal(await page.locator(`[data-focus="${key}"]`).innerText(), text(name, language));
                assert.equal(await page.getByRole("button", { name: text(name, language), exact: true }).count(), 1);
            }
            const row = await page.locator(".player-transport .player-button:not([hidden])").evaluateAll(nodes => nodes.map(node => ({ left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, clipped: node.scrollWidth > node.clientWidth })));
            assert.deepEqual(row.filter(button => button.clipped), [], "no name is cut off");
            assert.ok(row.every((button, index) => index === 0 || (row[index - 1]?.right ?? 0) <= button.left), "left to right, with no button over another");
            assert.equal(await page.getByRole("slider").getAttribute("aria-label"), text("player.controls.scrubber", language));
            await show(page, { phase: "loading", title: "The Movie" });
            assert.equal(await page.locator(".player-spinner").getAttribute("aria-label"), text("common.loading", language));
            await show(page, { phase: "loading", title: "The Movie", detail: "reconnecting" });
            assert.equal(await page.locator(".player-status").isVisible(), false);
            assert.equal(await page.locator(".player-alert-notice .player-alert-title").textContent(), text("player.notice.reconnectingTitle", language));
            assert.equal(await page.locator(".player-alert-notice .player-alert-detail").textContent(), text("player.notice.reconnectingBody", language));
            await show(page, { phase: "loading", title: "The Movie", detail: "restoring" });
            assert.equal(await page.locator(".player-status").isVisible(), false);
            assert.equal(await page.locator(".player-alert-notice .player-alert-title").textContent(), text("player.notice.reconnectingTitle", language));
            assert.equal(await page.locator(".player-alert-notice .player-alert-detail").textContent(), text("player.notice.reconnectingBody", language));
        } finally { await page.close(); }
    });

    test(`the Playback rows and Info pane read in ${language}, the server's title and an unkeyed note stay as sent`, async () => {
        const page = await open(language);
        try {
            await show(page, playing({ hud: { ...HUD, chapterState: "failed" } }));
            await openPanel(page, "playback");
            assert.deepEqual(await texts(page, ".player-menu-playback-details .player-setting-label"), (["options.tabChapters", "options.tabInfo"] as const).map(key => text(key, language)));
            await remote(page, DOWN);
            await remote(page, ENTER);
            assert.deepEqual(await texts(page, ".player-menu-info .player-menu-heading"), [upper(text("player.hud.title", language), language), upper(text("player.hud.nowPlayingHeading", language), language)]);
            const labels = await texts(page, ".player-menu-info .player-info-label");
            assert.deepEqual(labels.slice(0, 4), (["player.hud.video", "player.hud.audio", "player.hud.subtitles", "player.hud.playback"] as const).map(key => text(key, language)));
            assert.equal(await page.locator(".player-menu-info .player-info-title").textContent(), "The Movie");
            assert.ok((await texts(page, ".player-menu-info .player-menu-note")).includes("Couldn't load chapters."));
            assert.equal(await page.locator('.player-menu-info [data-focus="chapters-retry"]').first().textContent(), "Retry chapters");
        } finally { await page.close(); }
    });

    test(`the Stats, Video and Audio panes read in ${language}`, async () => {
        const page = await open(language);
        try {
            await show(page, playing({
                hud: {
                    ...HUD,
                    stats: {
                        ...STATS,
                        stream: [
                            { label: "Playback status", value: text("player.stats.phaseStalled", language) },
                            { label: "Network throughput", value: "17.7 Mbps" },
                        ],
                    },
                },
            }));
            await openPanel(page, "stats");
            assert.deepEqual(await texts(page, ".player-stats-heading"), (["player.hud.playback", "player.hud.stream", "player.stats.sectionEngine"] as const).map(key => text(key, language)));
            assert.deepEqual(await texts(page, ".player-stats-label"), (["player.hud.playback", "player.stats.dynamicRange", "player.stats.playbackStatus", "player.stats.networkThroughput", "player.stats.delivery", "player.stats.source"] as const).map(key => text(key, language)));
            assert.equal((await texts(page, ".player-stats-value"))[2], text("player.stats.phaseStalled", language));
            await remote(page, BACK);
            assert.deepEqual(await texts(page, ".player-menu-quality .player-menu-column > .player-menu-heading"), [upper(text("player.hud.picture", language), language), upper(text("player.hud.playback", language), language)]);
            const names = await texts(page, ".player-menu-quality .player-setting-label");
            assert.ok(names.includes(text("player.hud.aspect", language)) && names.includes(text("player.settings.speed", language)) && names.includes(text("options.autoplayNext", language)), names.join(" | "));
            assert.ok((await texts(page, ".player-menu-quality .player-setting-value")).includes(text("options.on", language)));
            const speeds = language === "ar" ? ["١×", "٢×"] : ["1×", "2×"];
            assert.equal(await page.locator('[data-focus="video-speed"] .player-setting-value').textContent(), speeds[0]);
            await page.locator('[data-focus="video-speed"]').click();
            assert.deepEqual(await texts(page, ".player-menu-picker .player-choice-label"), speeds);
            await remote(page, BACK);
            await remote(page, BACK);
            await openPanel(page, "audio");
            assert.deepEqual(await texts(page, ".player-menu-audio .player-menu-heading"), [upper(text("options.tabAudio", language), language)]);
        } finally { await page.close(); }
    });

    test(`the Subtitles pane reads in ${language}`, async () => {
        const page = await open(language);
        try {
            await show(page, playing());
            await openPanel(page, "subtitles");
            assert.deepEqual(await texts(page, ".player-menu-subtitles .player-menu-heading"), (["player.hud.tracks", "player.hud.options", "player.tracks.timing", "player.hud.style"] as const).map(key => upper(text(key, language), language)));
            assert.equal(await page.locator('[data-focus="subtitle-primary"] .player-setting-label').textContent(), text("options.tabSubtitles", language));
            assert.equal(await page.locator('[data-focus="subtitle-primary"] .player-setting-value').textContent(), text("player.tracks.subtitlesOff", language));
            await remote(page, ENTER);
            assert.deepEqual(await texts(page, ".player-menu-subtitles .player-menu-heading"), [upper(text("options.tabSubtitles", language), language)]);
            assert.equal(await page.locator('[data-focus="subtitles-off"]').textContent(), text("player.tracks.subtitlesOff", language));
            await remote(page, BACK);
            const subtitles = [{ id: "s0", label: "Original English subtitle track ".repeat(10) }];
            await show(page, playing({ tracks: { ...TRACKS, subtitles, selectedSubtitleId: "s0" } }));
            const labelFits = await page.locator('[data-focus="subtitle-primary"] .player-setting-label').evaluate(node => node.clientWidth >= node.scrollWidth);
            assert.ok(labelFits, "a long track name keeps the localized label whole");
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-search"] .player-setting-label').textContent(), text("options.searchSubtitles", language));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-delay"] .player-setting-label').textContent(), text("player.hud.delay", language));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-appearance"] .player-setting-label').textContent(), text("player.hud.subtitleAppearance", language));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-device"] .player-setting-label').textContent(), translateTv("player.hud.onlyOnThisAppleTv", undefined, language));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-appearance"] .player-choice-detail').textContent(), [text("player.subtitles.size.large", language), text("player.subtitles.background.box", language), text("player.subtitles.position.bottom", language)].join(" · "));
            await page.locator('[data-focus="subtitle-appearance"]').focus();
            await remote(page, ENTER);
            const appearance = await page.locator(".player-appearance-dialog").evaluate(node => node.getBoundingClientRect());
            assert.deepEqual([appearance.left, appearance.bottom, appearance.width], [language === "ar" ? 80 : 1120, 754, 720]);
            assert.equal(await page.locator(".player-appearance-eyebrow").textContent(), text("player.hud.appearanceEyebrow", language));
            assert.equal(await page.locator(".player-appearance-title").textContent(), text("player.hud.styleAndColors", language));
            assert.equal(await label(page, "subtitle-appearance-close"), text("player.hud.closeAppearance", language));
            assert.deepEqual(await texts(page, ".player-appearance-dialog .player-setting-label"), (["player.subtitles.style.backgroundStyle", "player.subtitles.style.font", "player.subtitles.style.size", "player.hud.appearanceText", "player.subtitles.style.textOpacityLabel", "player.subtitles.style.textOutline", "player.hud.subtitleOutline", "player.subtitles.style.background", "player.subtitles.style.opacity", "player.subtitles.style.position"] as const).map(key => text(key, language)));
            const locale = formattingLocale(language, undefined);
            const expected100 = percentText(100, locale);
            const expected75 = percentText(75, locale);
            assert.notEqual(expected100, "100%");
            assert.equal(await page.locator('[data-focus="subtitle-appearance:textOpacity"] .player-setting-value').textContent(), expected100);
            assert.equal(await page.locator('[data-focus="subtitle-appearance:backgroundOpacity"] .player-setting-value').textContent(), expected75);
            await page.locator('[data-focus="subtitle-appearance:textOpacity"]').focus();
            await remote(page, ENTER);
            const dialog = await page.locator(".player-menu-picker").evaluate(node => node.getBoundingClientRect());
            assert.deepEqual([dialog.left, dialog.bottom, dialog.width], [language === "ar" ? 80 : 1220, 754, 620]);
            const pickerOptions = await texts(page, ".player-menu-picker .player-choice-label");
            assert.ok(pickerOptions.includes(expected100) && pickerOptions.includes(expected75), `expected localized percents in ${JSON.stringify(pickerOptions)}`);
            await remote(page, 10009);
            await remote(page, 10009);
            // SubtitlesPane.timingRows (TVPlayerInfoHUD.swift, silo-apple main 9dabb62): Sync to Audio, its progress and Reset Timing.
            const timing = { key: "stored-7", canSync: true, canReset: true, busy: false, inProgress: false, forbidden: undefined, progress: undefined, note: undefined };
            assert.notEqual(text("player.tracks.syncToAudioButton", language), "Sync to Audio", `the ${language} file carries the sync keys`);
            await show(page, playing({ tracks: { ...TRACKS, syncTiming: timing } }));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-sync"] .player-setting-label').textContent(), text("player.tracks.syncToAudioButton", language));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-reset-timing"] .player-setting-label').textContent(), text("player.tracks.resetTimingButton", language));
            await show(page, playing({ tracks: { ...TRACKS, syncTiming: { ...timing, inProgress: true, progress: { percent: 40, phase: "" } } } }));
            assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-sync"] .player-setting-label').textContent(), text("player.tracks.syncing", language));
            assert.equal(await page.locator(".player-sync-progress").getAttribute("aria-label"), text("player.subtitleSync.progressLabel", language));
        } finally { await page.close(); }
    });

    // SubtitleTranslateMenu's tvOS panel (silo-apple main 9dabb62): title, subtitle, Back, headings, hints, quota, then a job or a failure.
    test(`the AI Subtitles menu reads in ${language}`, async () => {
        const page = await open(language);
        try {
            assert.notEqual(text("player.aiTranslate.aiSubtitles", language), "AI Subtitles", `the ${language} file carries the AI keys`);
            const ai: NonNullable<TrackView["ai"]> = { available: { translate: true, transcribe: true }, languages: ["fr", "de"], preferred: "fr", quota: { limited: true, remaining: 0, period: "", used: 5, limit: 5 }, busy: false, message: "", results: [], phase: "idle", kind: undefined, progress: undefined, held: false };
            const aiMenu: NonNullable<TrackView["aiMenu"]> = {
                menu: { detected: { code: "__detected__", label: "Spoken language", hint: "player.aiTranslate.detectedFromAudio", disabled: false }, suggested: [{ code: "fr", label: "French", hint: "subtitleSearch.preferred", disabled: false }], other: [{ code: "de", label: "German", hint: undefined, disabled: false }] },
                quota: "Transcription limit reached", quotaExhausted: true,
            };
            const menu = async (state: Partial<NonNullable<TrackView["ai"]>>): Promise<void> => {
                await show(page, playing({ tracks: { ...TRACKS, ai: { ...ai, ...state }, aiMenu } }));
                if (await page.locator(".player-ai-menu").count() > 0) return;
                await page.locator('[data-focus="ai-menu"]').focus();
                await remote(page, ENTER);
            };
            await show(page, playing({ tracks: { ...TRACKS, ai, aiMenu } }));
            await openPanel(page, "subtitles");
            assert.equal(await page.locator('[data-focus="ai-menu"] .player-setting-label').textContent(), text("player.aiTranslate.openMenu", language));
            await menu({});
            assert.equal(await page.locator(".player-ai-title").textContent(), text("player.aiTranslate.aiSubtitles", language));
            assert.equal(await page.locator(".player-ai-subtitle").textContent(), text("player.aiTranslate.explainerShort", language));
            assert.equal(await page.locator('[data-focus="ai-language-back"]').count(), 0);
            assert.equal(await page.locator(".player-subtitle-dialog-back-text").textContent(), text("player.tracks.backToSubtitles", language));
            assert.equal(await page.locator(".player-ai-quota-note").textContent(), text("player.aiTranslate.quotaExhaustedNote", language));
            assert.deepEqual(await texts(page, ".player-ai-menu .player-menu-heading"), [upper(text("player.aiTranslate.suggestedHeader", language), language), upper(text("subtitleSearch.allLanguagesHeader", language), language)]);
            assert.deepEqual(await texts(page, ".player-ai-menu .player-choice-detail"), [text("player.aiTranslate.detectedFromAudio", language), text("subtitleSearch.preferred", language)]);
            await menu({ phase: "busy", kind: "transcribe", progress: { percent: 40, message: "" } });
            assert.equal(await page.locator(".player-ai-subtitle").textContent(), text("player.aiTranslate.preparing", language));
            assert.equal(await page.locator(".player-ai-job").textContent(), text("player.aiTranslate.transcribingAudio", language));
            assert.equal(await page.locator('[data-focus="ai-cancel"]').textContent(), text("common.cancel", language));
            await menu({ phase: "failed", held: true });
            assert.equal(await page.locator(".player-ai-subtitle").textContent(), text("player.aiTranslate.failedTitle", language));
            assert.equal(await page.locator(".player-ai-failure").textContent(), text("player.aiTranslate.failed", language));
            assert.equal(await page.locator('[data-focus="ai-dismiss"]').textContent(), text("player.aiTranslate.dismiss", language));
            assert.equal(await page.locator('[data-focus="ai-discard"]').textContent(), text("player.aiTranslate.discardHeldRequest", language));
        } finally { await page.close(); }
    });

    test(`Up Next, Keep Watching and the skip pill read in ${language}`, async () => {
        const page = await open(language);
        try {
            const next = { contentId: "next", fileId: "43", title: "Nächste Folge", startSeconds: 0, episode: true as const };
            await show(page, playing({ upNext: { next, deck: [next], countdown: 30, status: text("upNext.heading", language) } }));
            assert.equal(await page.locator('[data-focus="keep-watching"]').textContent(), text("upNext.keepWatching", language));
            assert.equal(await page.locator('[data-focus="play-next"]').textContent(), text("settings.playback.nextEpisode", language));
            // PlayerView.swift:1466-1477 (silo-apple b54fefb1): Up Next's dismiss button is upNext.close, its countdown upNext.playingNextIn.
            assert.equal(await page.locator('[data-focus="back"]').textContent(), text("upNext.close", language));
            assert.equal(await page.locator(".player-countdown").getAttribute("aria-label"), text("upNext.playingNextIn", language, { seconds: 30 }));
            assert.equal(await page.locator(".player-countdown-seconds").textContent(), language === "ar" ? "٣٠" : "30", "the ring writes the seconds in the language's digits");
            assert.equal(await page.locator(".player-next-deck .browse-section-title").first().textContent(), text("upNext.onDeck", language));
            await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, countdown: 1 });
            assert.equal(await page.locator(".player-countdown").getAttribute("aria-label"), text("upNext.playingNextIn", language, { seconds: 1 }));
            assert.equal(await page.locator('[data-focus="back"]').textContent(), text("upNext.close", language));
            await show(page, playing({ skipMarker: { kind: "intro", startSeconds: 20, endSeconds: 60 }, positionSeconds: 25 }));
            assert.equal(await page.locator(".player-skip-label").textContent(), text("introSkip.pill.skip", language));
            await show(page, playing({ skipMarker: { kind: "credits", startSeconds: 7000, endSeconds: 7200 }, positionSeconds: 7010 }));
            assert.equal(await page.locator(".player-skip-label").textContent(), text("marker.skipCredits", language));
            await show(page, playing({ undoSkipSeconds: 25, positionSeconds: 61 }));
            assert.equal(await page.locator(".player-skip-label").textContent(), text("introSkip.pill.undo", language));
            assert.equal(await page.locator(".player-skip").getAttribute("aria-label"), text("player.introSkip.undoAccessibility", language));
            assert.equal(await page.locator(".player-skip-caption").textContent(), text("introSkip.pill.undoCaption", language));
        } finally { await page.close(); }
    });

    test(`the error wall reads a lost connection, no response and a server's problem in ${language}, as Apple's player does; a message Apple has no key for stays English`, async () => {
        const page = await open(language);
        try {
            await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
            assert.equal(await page.locator(".player-error-text").innerText(), text("player.error.connectionLost", language));
            assert.equal(await page.locator('[data-focus="settings-retry"]').textContent(), text("common.tryAgain", language));
            await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), text("player.error.couldNotStartRetry", language));
            await show(page, { phase: "error", title: "The Movie", error: { kind: "playback_failed" }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), text("player.error.couldNotStartRetry", language));
            await show(page, { phase: "error", title: "The Movie", error: { kind: "playback_failed" }, retryable: false });
            assert.equal(await page.locator(".player-error-text").textContent(), text("player.error.couldNotStart", language));
            await show(page, { phase: "error", title: "The Movie", error: { kind: "unavailable" }, retryable: false });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.capability_unsupported"]);
            await show(page, { phase: "error", title: "The Movie", error: { kind: "session_expired" }, retryable: false });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.playback_session_ended"]);
            await show(page, { phase: "error", title: "The Movie", error: { kind: "installation_changed" }, retryable: false });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.installation_changed"]);
            await show(page, { phase: "error", title: "The Movie", error: { kind: "revoked" }, retryable: false });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.invalid_token"]);
            // problem.localized (APIv2Models.swift:357-365): the field code's line, else the problem type's, else the server's own text.
            // Never the server's own text, which can carry private values: a problem type with no line reads Apple's HTTP status line.
            await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 400, problemId: "validation_failed" } }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.validation_failed"]);
            await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 422, problemId: "validation_failed", fieldCode: "required" } }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), catalog(language)["error.field.required"]);
            await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 409, problemId: "not_a_problem_we_know" } }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), text("errors.apple.v2.httpStatus", language, { status: "409" }));
            await show(page, { phase: "error", title: "The Movie", error: { kind: "network", noResponse: true }, retryable: true });
            assert.equal(await page.locator(".player-error-text").textContent(), text("player.error.serverNoResponse", language));
            assert.equal(await page.locator('[data-focus="back"]').textContent(), text("player.goBack", language));
            assert.equal(await page.locator('[data-focus="settings-retry"]').textContent(), text("common.retry", language));
        } finally { await page.close(); }
    });
}

const center = (page: Page, selector: string): Promise<number> => page.locator(selector).first().evaluate(node => { const box = node.getBoundingClientRect(); return box.left + box.width / 2; });
const direction = (page: Page, selector: string): Promise<string> => page.locator(selector).first().evaluate(node => getComputedStyle(node).direction);
const MIDDLE = 960;
const NEXT = { contentId: "next", fileId: "43", title: "Nächste Folge", startSeconds: 0, episode: true as const };
const promptView = (): Extract<PlaybackView, { phase: "playing" | "paused" }> => playing({ upNext: { next: NEXT, deck: [NEXT], countdown: 30, status: "Up Next" }, captions: { text: "A visible line", secondaryText: "", appearance: DEFAULT_APPEARANCE } });
const PROMPT = { kind: "prompt" as const, remainingMs: 15_000, totalMs: 15_000, running: true, revision: 1 };

/** Labels must measure in Inter, not a fallback: fonts.ready resolves before anything asks for Inter. */
const loadInter = (page: Page): Promise<void> => page.evaluate(async () => { await document.fonts.load("600 26px Inter"); });
/** Each shown Up Next button as `focus:lines`, the number of lines its label draws on. */
const actionLines = (page: Page): Promise<string[]> => page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>(".player-next-up .player-error-actions > .player-button"))
    .filter(button => !button.hidden)
    .map(button => { const range = document.createRange(); range.selectNodeContents(button.lastChild ?? button); return `${button.getAttribute("data-focus") ?? ""}:${range.getClientRects().length}`; }));

// Every Up Next label stays on one line, as on Apple TV (PlayerView.actionRow, silo-apple 4d661fe1).
test("Up Next's buttons keep their labels on one line in every shipped language", async () => {
    const next = { contentId: "movie:2", fileId: "43", title: "Random Pick", startSeconds: 0 };
    const finished: PlaybackView = { phase: "completion", status: "upNext.headingShuffle", state: "ready", retryable: false, next, countdown: 9, autoNext: true };
    const states = [
        ["prompt", promptView(), ["play-next", "keep-watching", "back"]],
        ["finished", finished, ["play-next", "back"]],
        ["shuffle", { ...finished, shuffle: true }, ["play-next", "pick-another", "back"]],
    ] as const;
    const measured: string[] = [];
    const expected: string[] = [];
    for (const tag of SHIPPED_LANGUAGES) {
        const page = await open(tag === "en" ? undefined : tag);
        try {
            await loadInter(page);
            for (const [state, view, buttons] of states) {
                await show(page, view);
                measured.push(...(await actionLines(page)).map(line => `${tag} ${state} ${line}`));
                expected.push(...buttons.map(button => `${tag} ${state} ${button}:1`));
            }
        } finally { await page.close(); }
    }
    assert.deepEqual(measured, expected);
});

// A Shuffle's row is the longest: Play Next Up, the ring, Pick Another, Keep Watching and Exit Playback.
test("Up Next's actions fit one row inside the page in every language", async () => {
    const page = await open("de");
    try {
        await loadInter(page);
        const next = { contentId: "movie:2", fileId: "43", title: "Random Pick", startSeconds: 0 };
        for (const file of readdirSync(new URL("../../src/i18n/catalog/", import.meta.url)).filter(name => name.endsWith(".json"))) {
            const language = file.slice(0, -".json".length);
            await page.evaluate(([tag, strings]) => window.player.setLanguage(tag, strings), [language, catalog(language)] as const);
            await show(page, playing({ upNext: { next, deck: [], countdown: 30, shuffle: true, status: "" } }));
            const boxes = await page.evaluate(() => ["play-next", "pick-another", "keep-watching", "back"].map(id => document.querySelector(`[data-focus="${id}"]`)!.getBoundingClientRect().toJSON() as DOMRect));
            assert.ok(boxes.every(box => box.height === 76 && box.top === boxes[0]!.top && box.left >= 88 && box.right <= 1832), `${language}: ${JSON.stringify(boxes.map(box => [box.left, box.right, box.top, box.height]))}`);
        }
    } finally { await page.close(); }
});

test("in Arabic the player mirrors, and only the transport, the scrubber and its time row stay left to right", async () => {
    const page = await open("ar");
    try {
        await show(page, playing({ seriesTitle: "مسلسل", skipMarker: { kind: "intro", startSeconds: 20, endSeconds: 60 }, positionSeconds: 25, bufferingPill: PROMPT, buffering: false }));
        assert.equal(await page.locator("section.player").getAttribute("dir"), "rtl");
        assert.equal(await page.locator("section.player").getAttribute("lang"), "ar");
        assert.equal(await direction(page, "section.player"), "rtl");
        for (const selector of [".player-transport", ".player-bar", ".player-time"]) assert.equal(await direction(page, selector), "ltr", selector);
        assert.ok(await center(page, '[data-focus="pause"]') < await center(page, '[data-focus="subtitles"]') && await center(page, '[data-focus="subtitles"]') < await center(page, '[data-focus="audio"]'));
        assert.ok(await center(page, ".player-time-elapsed") < await center(page, ".player-time-remaining"), "elapsed on the left, remaining on the right");
        assert.ok(await center(page, ".player-skip") < MIDDLE, "the skip pill takes the bottom-trailing corner, on the left");
        assert.ok(await center(page, '[data-focus="pause"]') > MIDDLE, "in Arabic the LTR transport cluster aligns to the physical right edge");
        assert.ok(await page.locator(".player-skip").evaluate(skip => {
            const transport = document.querySelector(".player-transport")!;
            const buttons = Array.from(transport.querySelectorAll<HTMLElement>("button")).filter(b => !b.hidden);
            const leftMostTransport = Math.min(...buttons.map(b => b.getBoundingClientRect().left));
            return skip.getBoundingClientRect().right < leftMostTransport;
        }), "skip pill and transport row do not overlap in Arabic");
        assert.ok(await center(page, ".player-buffering") < MIDDLE, "the buffering card takes the top-leading corner, on the left");
        for (const selector of [".player-title", ".player-series"]) assert.equal(await page.locator(selector).first().evaluate(node => getComputedStyle(node).unicodeBidi), "plaintext", selector);
        // Return to <time> also takes the logical trailing corner (physical left in Arabic) without overlapping transport.
        await show(page, playing({ positionSeconds: 400, hud: { chapters: [{ title: "Start", seconds: 0 }, { title: "Mid", seconds: 400 }], chapterState: "ready", overview: "", stats: { nowPlaying: [], playback: [], stream: [], engine: [] }, speeds: [1], aspects: ["Fit"], speed: 1, aspect: "Fit", busy: false } }));
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowLeft");
        await page.keyboard.press("Enter");
        await show(page, playing({ positionSeconds: 0 }));
        await page.keyboard.press("ArrowUp");
        const returnTime = page.locator('[data-focus="return-time"]');
        assert.equal(await returnTime.isVisible(), true);
        assert.ok(await center(page, '[data-focus="return-time"]') < MIDDLE, "Return to <time> sits on the physical left in Arabic");
        assert.ok(await returnTime.evaluate(btn => {
            const pause = document.querySelector('[data-focus="pause"]')!;
            return btn.getBoundingClientRect().right < pause.getBoundingClientRect().left;
        }), "Return to <time> clears the right-aligned transport row in Arabic");
        await page.keyboard.press("ArrowLeft");
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-focus")), "return-time");
        await page.keyboard.press("ArrowRight");
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-focus")), "pause");
    } finally { await page.close(); }
});

test("a cue takes its own direction from its text, not from an Arabic interface: English dialogue keeps its punctuation, Arabic dialogue reads right to left", async () => {
    const page = await open("ar");
    try {
        const order = async (cue: string, layer = ".player-captions"): Promise<{ first: number; last: number }> => {
            await show(page, playing({ captions: { text: layer === ".player-captions" ? cue : "Primary", secondaryText: layer === ".player-captions" ? "" : cue, appearance: DEFAULT_APPEARANCE } }));
            return page.locator(`${layer} span`).evaluate(node => {
                const text = node.firstChild as Text;
                const at = (index: number): number => { const range = document.createRange(); range.setStart(text, index); range.setEnd(text, index + 1); return range.getBoundingClientRect().left; };
                return { first: at(0), last: at(text.length - 1) };
            });
        };
        const english = await order("Hello!");
        assert.ok(english.first < english.last, "Hello! reads H first on the left, ! last on the right");
        const arabic = await order("مرحبا!");
        assert.ok(arabic.first > arabic.last, "an Arabic cue reads from the right, its ! on the left");
        const secondary = await order("Hello!", ".player-captions-secondary");
        assert.ok(secondary.first < secondary.last, "an English secondary cue reads H first too");
        const secondaryArabic = await order("مرحبا!", ".player-captions-secondary");
        assert.ok(secondaryArabic.first > secondaryArabic.last, "an Arabic secondary cue reads from the right");
    } finally { await page.close(); }
});

test("positioned subtitles keep physical anchors in Arabic through Fit, Stretch and Up Next", async () => {
    const page = await open("ar");
    try {
        const positioned = [{ text: "Exit!", placement: { alignment: 7, position: { x: 0.25, y: 0.1 } } }] as const;
        const captions = { text: "", positioned, appearance: DEFAULT_APPEARANCE };
        const wide = { ...captions, pictureAspect: 2.39 };
        const sign = page.locator(".player-caption-viewport").getByText("Exit!", { exact: true });
        const point = async () => {
            const rect = (await sign.boundingBox())!;
            return [Math.round(rect.x), Math.round(rect.y)];
        };
        await show(page, playing({ captions: wide }));
        assert.equal(await direction(page, "section.player"), "rtl");
        assert.equal(await sign.count(), 1);
        assert.deepEqual(await point(), [480, 219]);
        await show(page, playing({ captions: wide, hud: { ...HUD, aspect: "Stretch" } }));
        assert.deepEqual(await point(), [480, 108]);
        await show(page, playing({ captions }));
        assert.deepEqual(await point(), [480, 108], "unknown source size");
        await show(page, playing({ captions: { ...captions, pictureAspect: 4 / 3 } }));
        assert.deepEqual(await point(), [600, 108], "pillarboxed picture");
        await show(page, { ...promptView(), captions: wide });
        assert.deepEqual(await point(), [208, 143], "the 480px preview starts at (88, 88)");
        await show(page, playing({ captions: wide, phase: "paused" }));
        assert.deepEqual(await point(), [480, 219]);
        await show(page, playing());
        assert.equal(await sign.count(), 0);
    } finally { await page.close(); }
});

test("positioned subtitles wrap towards each edge and keep every row on screen at the largest size", async () => {
    const page = await open("ar");
    try {
        const appearance = { ...DEFAULT_APPEARANCE, fontFamily: "monospace", fontSize: "xxlarge" } as const;
        for (const [alignment, x, side] of [[7, 0.88, "left"], [9, 0.12, "right"]] as const) {
            const positioned = [{ text: "WIDE WORD SIGN", placement: { alignment, position: { x, y: 0.97 } } }];
            const captions = { text: "", appearance, positioned };
            await show(page, playing({ captions }));
            const sign = page.getByText("WIDE WORD SIGN", { exact: true });
            assert.equal(await sign.count(), 1);
            const box = (await sign.boundingBox())!;
            assert.equal(Math.round(side === "left" ? box.x : box.x + box.width), side === "left" ? 1690 : 230);
            assert.ok(box.width <= 231 && box.height > 2 * 88);
            assert.ok(box.x >= 0 && box.x + box.width <= 1920 && box.y >= 0 && box.y + box.height <= 1080);
            assert.equal(await sign.evaluate(node => getComputedStyle(node).textAlign), side);
            const rows = await sign.evaluate(node => {
                const range = document.createRange();
                range.selectNodeContents(node);
                return Array.from(range.getClientRects(), rect => [rect.left, rect.top, rect.right, rect.bottom] as const);
            });
            assert.ok(rows.length >= 3 && rows.every(([l, t, r, b]) => l >= 0 && t >= 0 && r <= 1920 && b <= 1080));
        }
        const positioned = [{ text: "Centre", placement: { alignment: 2, position: { x: 0.5, y: 0.75 } } }] as const;
        const captions = { text: "", appearance, positioned };
        await show(page, playing({ captions }));
        const box = (await page.getByText("Centre", { exact: true }).boundingBox())!;
        assert.equal(Math.round(box.x + box.width / 2), 960);
        assert.equal(Math.round(box.y + box.height), 810);
        const huge = { text: "W".repeat(80), placement: { alignment: 7, position: { x: 1, y: 1 } } } as const;
        const top = { text: "Top", placement: { alignment: 7 } } as const;
        await show(page, playing({ captions: { ...captions, positioned: [huge, top] } }));
        const edge = (await page.getByText(huge.text, { exact: true }).boundingBox())!;
        assert.ok(edge.width > 0 && edge.height > 0 && edge.x >= 0 && edge.y >= 0 && edge.x + edge.width <= 1920 && edge.y + edge.height <= 1080);
        const inset = (await page.locator(".player-caption-viewport").getByText("Top", { exact: true }).boundingBox())!;
        assert.deepEqual([Math.round(inset.x), Math.round(inset.y)], [77, 86]);
    } finally { await page.close(); }
});

test("English keeps the corners: the skip pill and the buffering card on the right, the transport and the scrubber left to right", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing({ skipMarker: { kind: "intro", startSeconds: 20, endSeconds: 60 }, positionSeconds: 25, bufferingPill: PROMPT, buffering: false }));
        assert.equal(await direction(page, "section.player"), "ltr");
        assert.ok(await center(page, ".player-skip") > MIDDLE);
        assert.ok(await center(page, ".player-buffering") > MIDDLE);
        assert.ok(await center(page, '[data-focus="pause"]') < await center(page, '[data-focus="playback"]'));
    } finally { await page.close(); }
});

test("the transport, the scrubber and a held seek keep the remote's physical keys in Arabic", async () => {
    const page = await open("ar");
    try {
        await show(page, playing());
        await page.locator('[data-focus="pause"]').focus();
        await remote(page, RIGHT);
        assert.equal(await focusedId(page), "subtitles", "Right is the next button to the right, as on the screen");
        await remote(page, LEFT);
        await remote(page, LEFT);
        assert.equal(await focusedId(page), "pause");
        await page.locator('[data-focus="position"]').focus();
        await page.evaluate(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 39, bubbles: true, cancelable: true })));
        await page.clock.fastForward(1500);
        assert.equal(await page.locator(".player-bar-preview").count(), 1, "a held Right opens the scrub preview");
        assert.ok(Number(await page.getByRole("slider").getAttribute("aria-valuenow")) > 754, "and moves it forward, left to right");
    } finally { await page.close(); }
});

test("larger German text wraps track details and every audio row scrolls clear of the timeline", async () => {
    const page = await open("de");
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.evaluate(() => document.documentElement.style.setProperty("--silo-sf-cap-scale", "1.2"));
        const choices = Array.from({ length: 18 }, (_, i) => ({
            id: `a${i}`, label: `Deutsch mit Audiodeskription für Sehbehinderte ${i}`, detail: "Dolby Digital Plus · 5.1 · Originalfassung",
        }));
        await show(page, playing({ tracks: { ...TRACKS, audio: { state: "ready", choices } } }));
        await openPanel(page, "audio");
        await page.evaluate(() => document.fonts.ready);
        const panel = await page.locator(".player-menu").evaluate(node => node.getBoundingClientRect());
        assert.deepEqual([panel.width, panel.height, panel.right, panel.bottom], [570, 580, 1840, 754]);
        for (const { id } of choices) {
            assert.equal(await focusedId(page), id);
            const bounds = await page.locator(".player-choice:focus").evaluate(node => {
                const row = node.getBoundingClientRect();
                const label = node.querySelector(".player-choice-label")!.getBoundingClientRect();
                const detail = node.querySelector(".player-choice-detail")!.getBoundingClientRect();
                return { top: row.top, bottom: row.bottom, fits: detail.top >= label.bottom && node.scrollWidth <= node.clientWidth };
            });
            assert.ok(bounds.fits && bounds.top >= panel.top + 20 && bounds.bottom <= panel.bottom - 20, JSON.stringify(bounds));
            await remote(page, DOWN);
        }
        await remote(page, BACK);
        assert.equal(await focusedId(page), "audio");
    } finally { await page.close(); }
});

test("the options panel reads from the right in Arabic: the detail rows and the chevrons", async () => {
    const page = await open("ar");
    try {
        await show(page, playing());
        await openPanel(page, "info");
        const info = await page.locator(".player-menu-info .player-info-row").first().evaluate(row => {
            const label = row.querySelector(".player-info-label")?.getBoundingClientRect();
            const value = row.querySelector(".player-info-value")?.getBoundingClientRect();
            return { label: (label?.left ?? 0) + (label?.width ?? 0) / 2, value: (value?.left ?? 0) + (value?.width ?? 0) / 2 };
        });
        assert.ok(info.label > info.value, "the label starts on the right, the value on the left");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-menu").evaluate(node => node.getBoundingClientRect().left), 80);
        const details = await page.locator(".player-menu-playback-details button").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
        assert.ok(details[0]! < details[1]!, "detail rows stay in order");
        assert.equal(await focusedId(page), "playback-info");
        await remote(page, UP);
        assert.equal(await focusedId(page), "playback-chapters");
        await remote(page, UP);
        assert.equal(await focusedId(page), "playback-chapters", "Up stops at the first row");
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focusedId(page), "video-aspect");
        await remote(page, LEFT);
        assert.equal(await focusedId(page), "video-aspect");
        await remote(page, DOWN);
        assert.equal(await focusedId(page), "video-speed");
        await remote(page, RIGHT);
        assert.equal(await focusedId(page), "video-speed");
        await remote(page, UP);
        assert.equal(await focusedId(page), "video-aspect");
        const chevron = page.locator('[data-focus="video-aspect"] .player-setting-chevron svg');
        assert.equal(await chevron.evaluate(node => getComputedStyle(node).transform), "matrix(-1, 0, 0, 1, 0, 0)", "chevron.forward points left");
        const row = await page.locator('[data-focus="video-aspect"]').evaluate(node => {
            const value = node.querySelector(".player-setting-value")?.getBoundingClientRect();
            const mark = node.querySelector(".player-setting-chevron")?.getBoundingClientRect();
            return { value: value?.left ?? 0, chevron: mark?.left ?? 0 };
        });
        assert.ok(row.chevron < row.value, "the chevron ends the row on the left");
    } finally { await page.close(); }
});

for (const language of [undefined, "ar"]) {
    test(`The panel mirrors while Up and Down follow the same order (${language ?? "en"})`, async () => {
        const page = await open(language);
        try {
            await show(page, playing());
            await openPanel(page, "subtitles");
            const columns = page.locator(".player-menu-subtitles .player-menu-column");
            assert.equal(await columns.count(), 2, "Subtitles has two sections");
            const panel = await page.locator(".player-menu").evaluate(node => node.getBoundingClientRect());
            assert.equal(panel.left, language === undefined ? 1270 : 80);
            const sections = await columns.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
            assert.equal(sections[0]!.left, sections[1]!.left);
            assert.ok(sections[0]!.bottom < sections[1]!.top);
            assert.equal(await columns.nth(0).locator(":focus").count(), 1, "the pane opens in its first column");
            await remote(page, toEnd(page));
            assert.equal(await focusedId(page), "subtitle-primary");
            await remote(page, DOWN);
            assert.equal(await columns.nth(1).locator(":focus").count(), 1, "Down reaches the next section");
            await remote(page, toStart(page));
            assert.equal(await columns.nth(1).locator(":focus").count(), 1);
            await remote(page, UP);
            assert.equal(await columns.nth(0).locator(":focus").count(), 1);
        } finally { await page.close(); }
    });

    test(`Up Next reads from its leading side and Left and Right step its buttons by the layout (${language ?? "en"})`, async () => {
        const page = await open(language);
        try {
            await show(page, promptView());
            const next = await center(page, '[data-focus="play-next"]');
            const exit = await center(page, '[data-focus="back"]');
            assert.equal(next < exit, language === undefined, "Play Next Up is on the leading side, Exit Playback ends the row");
            assert.equal(await center(page, ".player-next-up .player-title") < MIDDLE, language === undefined, "the panel is on the left in English, on the right in Arabic");
            const captions = await page.locator(".player-captions").evaluate(node => (node.parentElement as HTMLElement).style.transform);
            assert.ok(captions.startsWith(`translate(${language === undefined ? 1352 : 88}px, 88px)`), `the caption box follows the preview: ${captions}`);
            // One row of actions, then On Deck: Left and Right stay in a row (by the layout), Up and Down move between rows (#721).
            await page.locator('[data-focus="play-next"]').focus();
            await remote(page, toEnd(page));
            assert.equal(await focusedId(page), "keep-watching", "the ring takes no focus");
            await remote(page, toEnd(page));
            assert.equal(await focusedId(page), "back");
            await remote(page, toStart(page));
            assert.equal(await focusedId(page), "keep-watching");
            await remote(page, DOWN);
            assert.equal(await focusedId(page), "deck:next", "Down from the actions goes to On Deck");
            await remote(page, UP);
            assert.equal(await focusedId(page), "play-next", "and Up comes back to the first action");
        } finally { await page.close(); }
    });

    test(`the buffering card's two buttons mirror and Left and Right choose by the layout (${language ?? "en"})`, async () => {
        const page = await open(language);
        try {
            await show(page, playing({ bufferingPill: PROMPT, buffering: false }));
            const primary = await center(page, '[data-focus="buffering-primary"]');
            const keep = await center(page, '[data-focus="buffering-keep"]');
            assert.equal(primary < keep, language === undefined, "Lower quality leads");
            await remote(page, UP);
            await remote(page, UP);
            assert.equal(await focusedId(page), "buffering-primary");
            await remote(page, toEnd(page));
            assert.equal(await focusedId(page), "buffering-keep", "toward the end of the row");
            await remote(page, toStart(page));
            assert.equal(await focusedId(page), "buffering-primary");
            await show(page, playing({ bufferingPill: PROMPT, buffering: false }));
            await page.clock.runFor(6000);
            assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "the controls are hidden");
            await remote(page, toEnd(page));
            assert.equal(await page.locator(".player-buffering-lit").innerText(), text("bufferingQuality.prompt.keep", language ?? "en"), "with the controls hidden, the button the press moves toward is lit");
            await remote(page, toStart(page));
            assert.equal(await page.locator(".player-buffering-lit").innerText(), text("bufferingQuality.prompt.lower", language ?? "en"));
        } finally { await page.close(); }
    });

    test(`the error page's two buttons mirror (${language ?? "en"})`, async () => {
        const page = await open(language);
        try {
            await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
            const retry = await center(page, '[data-focus="settings-retry"]');
            const goBack = await center(page, '[data-focus="back"]');
            assert.equal(retry < goBack, language === undefined, "Retry leads the row");
            assert.equal(await direction(page, ".player-error"), language === undefined ? "ltr" : "rtl");
            // chevron.backward mirrors with the layout; arrow.counterclockwise does not.
            const flip = (selector: string): Promise<string> => page.locator(`${selector} .player-button-symbol svg`).evaluate(node => getComputedStyle(node).transform);
            assert.equal(await flip('[data-focus="back"]'), language === undefined ? "none" : "matrix(-1, 0, 0, 1, 0, 0)");
            assert.equal(await flip('[data-focus="settings-retry"]'), "none");
            assert.equal(await page.locator(".player-error-wall .player-title").textContent(), translate("player.error.cantPlayTitle", undefined, language));
            // An English server message keeps its own direction on the mirrored page: it reads from the left, its full stop last.
            await show(page, { phase: "error", title: "The Movie", error: { kind: "terminal", reason: "source_unreadable", message: "The source file could not be read.", retryable: true }, retryable: true });
            const [first, stop] = await page.locator(".player-error-text").evaluate(node => [0, (node.textContent ?? "").length - 1].map(at => {
                const range = document.createRange();
                range.setStart(node.firstChild!, at);
                range.setEnd(node.firstChild!, at + 1);
                return range.getBoundingClientRect().left;
            }));
            assert.ok((first ?? 0) < (stop ?? 0), `the first letter (${first}) sits left of the full stop (${stop})`);
        } finally { await page.close(); }
    });
}

test("English is unchanged", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing());
        assert.equal(await page.locator('[data-focus="pause"]').getAttribute("aria-label"), "Pause");
        assert.deepEqual(await texts(page, ".player-transport-label:not([hidden])"), ["Pause", "Subtitles", "Audio", "Playback"]);
        await openPanel(page, "playback");
        assert.deepEqual(await texts(page, ".player-menu-playback-details .player-setting-label"), ["Chapters", "Info"]);
    } finally { await page.close(); }
});

test("a German catalog that lands while the player is up redraws it in German", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing());
        const playback = page.locator('.player-transport [data-focus="playback"]');
        assert.equal(await playback.innerText(), "Playback");
        await page.evaluate(strings => window.player.setLanguage("de", strings), catalog("de"));
        await page.getByRole("button", { name: text("player.hud.playback", "de"), exact: true }).waitFor();
        assert.equal(await playback.innerText(), "Wiedergabe");
        await openPanel(page, "playback");
        assert.equal(await page.locator('[data-focus="playback-stats"]').textContent(), text("options.tabStats", "de"));
    } finally { await page.close(); }
});

test("a German catalog that lands while the end-of-playback card is up redraws it", async () => {
    const page = await open(undefined);
    try {
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", next: undefined, retryable: false });
        assert.equal(await page.locator(".player-next-up .player-title").textContent(), "End of playback");
        await page.evaluate(strings => window.player.setLanguage("de", strings), catalog("de"));
        await page.waitForFunction(expected => document.querySelector(".player-next-up .player-title")?.textContent === expected, text("upNext.endOfPlayback", "de"));
    } finally { await page.close(); }
});

// The background still leaves the video preview clear, and the preview sits on the left in Arabic, so the cut-out does too.
test("in Arabic the background still's cut-out follows the preview to the left", async () => {
    const page = await open("ar");
    try {
        await show(page, playing({ upNext: { next: { ...NEXT, backdropUrl: "/images/next.jpg" }, deck: [], countdown: 30, status: "Up Next" } }));
        const clip = await page.locator(".player-next-backdrop").evaluate(node => getComputedStyle(node).clipPath);
        assert.ok(clip.includes("88px 108px") && !clip.includes("1352px 108px"), `the cut-out starts at x = 88: ${clip}`);
    } finally { await page.close(); }
});

test("an Arabic catalog that lands while Up Next is up mirrors the panel and moves the caption box with it", async () => {
    const page = await open(undefined);
    const box = (): Promise<string> => page.locator(".player-captions").evaluate(node => (node.parentElement as HTMLElement).style.transform);
    // The caption line must be drawn, with an area, inside the scaled preview (UP_NEXT_PREVIEW at upNextPreviewLeft), not merely start
    // with the right translate: a trailing scale(0) or an empty line would leave nothing to read.
    const insidePreview = async (rightToLeft: boolean): Promise<void> => {
        const line = await page.locator(".player-captions span").first().evaluate(node => { const rect = node.getBoundingClientRect(); return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, text: node.textContent }; });
        const left = upNextPreviewLeft(1920, rightToLeft);
        const preview = { left, top: UP_NEXT_PREVIEW.top, right: left + UP_NEXT_PREVIEW.width, bottom: UP_NEXT_PREVIEW.top + UP_NEXT_PREVIEW.height };
        assert.equal(line.text, "A visible line");
        assert.ok(line.right - line.left > 0 && line.bottom - line.top > 0, `the line has an area: ${JSON.stringify(line)}`);
        assert.ok(line.left >= preview.left && line.right <= preview.right && line.top >= preview.top && line.bottom <= preview.bottom, `the line sits inside the preview ${JSON.stringify(preview)}: ${JSON.stringify(line)}`);
    };
    try {
        await show(page, promptView());
        assert.equal(await direction(page, "section.player"), "ltr");
        assert.ok(await center(page, ".player-next-up .player-title") < MIDDLE, "English: the panel is on the left");
        assert.ok((await box()).startsWith("translate(1352px, 88px)"), "English: the caption box sits over the preview on the right");
        await insidePreview(false);
        await page.evaluate(strings => window.player.setLanguage("ar", strings), catalog("ar"));
        await page.waitForFunction(() => document.querySelector("section.player")?.getAttribute("dir") === "rtl");
        assert.equal(await direction(page, ".player-next-up"), "rtl");
        assert.ok(await center(page, ".player-next-up .player-title") > MIDDLE, "Arabic: the panel moves to the right");
        assert.ok((await box()).startsWith("translate(88px, 88px)"), `Arabic: the caption box moves with the preview to the left: ${await box()}`);
        await insidePreview(true);
    } finally { await page.close(); }
});

test("a catalog that lands while Select is held on a panel choice waits for the release, so the press is not cut off", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing());
        await openPanel(page, "audio");
        assert.equal(await page.locator(".player-menu-audio .player-menu-heading").textContent(), "AUDIO");
        await page.evaluate(() => document.activeElement?.setAttribute("data-mark", "held"));
        await page.keyboard.down("Enter");
        await page.evaluate(strings => window.player.setLanguage("de", strings), catalog("de"));
        await page.clock.runFor(50);
        assert.equal(await page.locator('[data-mark="held"]').count(), 1, "the pressed choice is still on screen while Select is down");
        assert.equal(await page.locator(".player-menu-audio .player-menu-heading").textContent(), "AUDIO", "still English while Select is held");
        assert.equal(await page.evaluate(() => window.player.refreshes), 0, "the controller is not asked to send its view again while Select is held");
        await page.keyboard.up("Enter");
        await page.clock.runFor(50);
        assert.equal(await focusedId(page), "audio");
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-menu-audio .player-menu-heading").textContent(), upper(text("options.tabAudio", "de"), "de"), "German once it is released");
        assert.deepEqual(await page.evaluate(() => window.player.commands.filter(command => command.startsWith("selectAudio"))), ["selectAudio a0"], "the press still acted on release");
        assert.equal(await page.evaluate(() => window.player.refreshes), 1, "and it is asked once after the release");
    } finally { await page.close(); }
});

const press = async (page: Page, focusId: string): Promise<void> => {
    await page.locator(`[data-focus="${focusId}"]`).focus();
    await remote(page, ENTER);
};
const picker = (page: Page) => page.locator(".player-menu-picker");
const landGerman = (page: Page): Promise<void> => page.evaluate(strings => window.player.setLanguage("de", strings), catalog("de"));
const focusedId = (page: Page): Promise<string | null> => page.evaluate(() => document.activeElement?.getAttribute("data-focus") ?? null);

test("an Aspect picker that is open when German lands is drawn again in German, with the focus on its option", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing({ hud: { ...HUD, speeds: [1, 2] } }));
        await openPanel(page, "playback");
        await press(page, "video-aspect");
        assert.equal(await picker(page).getAttribute("aria-label"), "Aspect");
        assert.deepEqual(await texts(page, ".player-menu-picker .player-choice-label"), ["Fit", "Stretch"]);
        assert.equal(await focusedId(page), "subtitle-picker:Fit");
        await landGerman(page);
        await page.waitForFunction(title => document.querySelector(".player-menu-picker")?.getAttribute("aria-label") === title, text("player.hud.aspect", "de"));
        assert.equal(await picker(page).locator(".player-menu-picker-title").textContent(), text("player.hud.aspect", "de"));
        assert.deepEqual(await texts(page, ".player-menu-picker .player-choice-label"), [text("player.aspect.fit", "de"), text("player.aspect.stretch", "de")]);
        assert.equal(await focusedId(page), "subtitle-picker:Fit", "the focus stays on the option it was on");
    } finally { await page.close(); }
});

test("a Subtitle Delay picker opened from the Subtitles menu is drawn again in German", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing());
        await openPanel(page, "subtitles");
        await press(page, "subtitle-delay");
        assert.equal(await picker(page).getAttribute("aria-label"), "Subtitle Delay");
        await landGerman(page);
        await page.waitForFunction(title => document.querySelector(".player-menu-picker")?.getAttribute("aria-label") === title, text("player.settings.subtitleDelayTitle", "de"));
        assert.equal(await focusedId(page), "subtitle-picker:0");
    } finally { await page.close(); }
});

test("a subtitle Appearance picker that is open when German lands is drawn again in German, and Back still closes it", async () => {
    const page = await open(undefined);
    try {
        await show(page, playing());
        await openPanel(page, "subtitles");
        await press(page, "subtitle-appearance");
        await press(page, "subtitle-appearance:fontSize");
        assert.equal(await picker(page).getAttribute("aria-label"), "Subtitle Size");
        assert.deepEqual((await texts(page, ".player-menu-picker .player-choice-label")).slice(0, 2), ["Small", "Medium"]);
        assert.equal(await focusedId(page), "subtitle-picker:large", "the current size");
        await landGerman(page);
        await page.waitForFunction(title => document.querySelector(".player-menu-picker")?.getAttribute("aria-label") === title, text("player.hud.pickerSubtitleSize", "de"));
        assert.deepEqual((await texts(page, ".player-menu-picker .player-choice-label")).slice(0, 2), [text("player.subtitles.size.small", "de"), text("player.subtitles.size.medium", "de")]);
        assert.equal(await focusedId(page), "subtitle-picker:large", "the focus stays on the current size");
        await remote(page, 10009);
        assert.equal(await picker(page).count(), 0, "Back closes the picker");
        assert.equal(await page.locator('[data-focus="subtitle-appearance:fontSize"]').count(), 1, "and returns to the Appearance rows");
    } finally { await page.close(); }
});

test("scrubber end time, episode tag in footer and Info, and rate chip digits localize in German and Arabic (#777)", async () => {
    const de = await open("de");
    try {
        await show(de, playing({ seriesTitle: "Die Serie", seasonNumber: 1, episodeNumber: 25, positionSeconds: 754, durationSeconds: 7200 }));
        assert.equal(await de.locator(".player-episode").textContent(), "S1 · F25");
        assert.match(await de.locator(".player-time-remaining").textContent() ?? "", /^−1:47:26$/);
        assert.ok((await de.locator(".player-ends").textContent() ?? "").includes(catalog("de")["player.scrubber.endsAt"]!.split("{time}")[0]!));
        await openPanel(de, "info");
        assert.equal(await de.locator(".player-info-episode").textContent(), "S1 · F25");
    } finally { await de.close(); }

    const ar = await open("ar");
    try {
        await show(ar, playing({ seriesTitle: "مسلسل", seasonNumber: 1, episodeNumber: 25, positionSeconds: 754, durationSeconds: 7200 }));
        assert.equal(await ar.locator(".player-episode").textContent(), "م1 · ح25");
        const remainingText = await ar.locator(".player-ends").textContent() ?? "";
        assert.ok(remainingText.includes("\u2068") && remainingText.includes("\u2069"), `Arabic end time is isolated: ${remainingText}`);
        await remote(ar, UP);
        await ar.evaluate(() => {
            const target = document.activeElement ?? document.body;
            target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 39, bubbles: true, cancelable: true }));
        });
        await ar.clock.fastForward(300);
        assert.equal(await ar.locator(".player-rate-glyph svg").count(), 1);
        assert.equal(await ar.locator(".player-rate-value").textContent(), "١x");
    } finally { await ar.close(); }
});

test("Secondary heading and Secondary Off row use the catalog in German and Arabic (#780)", async () => {
    for (const language of ["de", "ar"] as const) {
        const page = await open(language);
        try {
            await show(page, playing({
                tracks: {
                    ...TRACKS,
                    selectedSubtitleId: "file:42:subtitle:0",
                    secondary: { choices: [{ id: "file:42:subtitle:0", label: "English", unavailable: true }, { id: "file:42:subtitle:1", label: "Japanese" }], selectedId: undefined },
                },
            }));
            await openPanel(page, "subtitles");
            assert.equal(await focusedId(page), "subtitle-primary");
            await remote(page, DOWN);
            assert.equal(await focusedId(page), "subtitle-secondary");
            assert.equal(await page.locator('[data-focus="subtitle-secondary"] .player-setting-label').textContent(), text("player.tracks.secondarySubtitles", language));
            await remote(page, ENTER);
            assert.deepEqual(await texts(page, ".player-menu-subtitles .player-menu-heading"), [upper(text("player.tracks.secondarySubtitles", language), language)]);
            assert.equal(await page.locator('[data-focus="secondary-off"] .player-choice-label').textContent(), text("player.tracks.subtitlesOff", language));
        } finally { await page.close(); }
    }
});

test("Chapters localize untitled chapter numbers, row digits and current-chapter label in German and Arabic (#779)", async () => {
    for (const [language, expectedNumberPrefix, expectedTitleNumeral] of [["de", "01", "1"], ["ar", "٠١", "١"]] as const) {
        const page = await open(language);
        try {
            await show(page, playing({
                positionSeconds: 10,
                hud: { ...HUD, chapters: [{ title: undefined, seconds: 0 }, { title: "Finale", seconds: 800 }] },
            }));
            await openPanel(page, "info");
            const expectedUntitled = text("options.chapterNumbered", language, { number: integerText(1, formattingLocale(language, undefined)) });
            assert.ok(expectedUntitled.includes(expectedTitleNumeral), `expected numeral ${expectedTitleNumeral} in ${expectedUntitled}`);
            assert.ok((await page.locator(".player-menu-info").innerText()).includes(expectedUntitled));

            await remote(page, BACK);
            await remote(page, UP);
            await remote(page, ENTER);
            assert.equal(await focusedId(page), "chapter:0");
            assert.equal(await page.locator('[data-focus="chapter:0"] .player-chapter-number').textContent(), expectedNumberPrefix);
            assert.equal(await page.locator('[data-focus="chapter:0"] .player-chapter-title').textContent(), expectedUntitled);
            await remote(page, RIGHT);
            assert.equal(await focusedId(page), "chapter:1", "the cards run left to right in every language");
            await remote(page, LEFT);
            assert.equal(await focusedId(page), "chapter:0");
            assert.equal(await page.locator('[data-focus="chapter:0"] .player-chapter-playing svg').count(), 1);
            assert.equal(await page.locator('[data-focus="chapter:0"]').getAttribute("aria-description"), text("player.hud.currentlyPlaying", language));
            assert.equal(await page.locator('[data-focus="chapter:1"] .player-chapter-playing svg').count(), 0);
            if (language === "ar") {
                const titleAlign = await page.locator('[data-focus="chapter:1"] .player-chapter-title').evaluate(node => getComputedStyle(node).textAlign);
                assert.equal(titleAlign, "right");
            }
        } finally { await page.close(); }
    }
});
