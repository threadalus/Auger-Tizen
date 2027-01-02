// The player screen in Chromium with stub controls: remote keys, focus and readable states.
// Desktop Chromium is not the TV's Chromium 108; this proves behavior, not TV rendering.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import type { CompanionScript } from "./playerHarness.ts";
import type { PlaybackView, TrackView } from "../../src/player/controller.ts";
import { DEFAULT_APPEARANCE } from "../../src/contracts/v2/subtitles.ts";
import type { SkipMarker } from "../../src/contracts/v2/markers.ts";
import { decodeItemDetail, type ItemDetail } from "../../src/contracts/v2/catalog.ts";
import { suiteBrowser, readLive } from "./support/tv.ts";
import { checkBackdrop, picture } from "./support/backdrop.ts";

const ORIGIN = "https://tv.example.test";
const CSS = ["theme.css", "app.css", "ui/browse.css", "ui/liveTV.css", "player/player.css"].map((name) => readFileSync(new URL(`../../src/${name}`, import.meta.url), "utf8")).join("\n");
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
const CAP = 0.9685;
const capped = (points: number): string => `${Math.round(points * CAP * 10000) / 10000}px`;

const NO_TRACKS: TrackView = { audio: { state: "loading" }, selectedAudioId: undefined, subtitles: [], selectedSubtitleId: undefined, subtitleMode: "off", change: { state: "idle" }, notices: [] };
const TRACKS: TrackView = {
    audio: {
        state: "ready",
        choices: [
            { id: "file:42:audio:0", label: "English · 5.1 · EAC3" },
            { id: "file:42:audio:1", label: "Japanese · Stereo · AAC" },
        ],
    },
    selectedAudioId: "file:42:audio:0",
    subtitles: [
        { id: "file:42:subtitle:0", label: "English" },
        { id: "file:42:subtitle:1", label: "English (Signs) · Forced" },
        { id: "file:42:subtitle:2", label: "Japanese" },
    ],
    selectedSubtitleId: undefined,
    subtitleMode: "off",
    change: { state: "idle" },
    notices: [],
};
const playing = (tracks: TrackView): Extract<PlaybackView, { phase: "playing" | "paused" }> => ({ phase: "playing", title: "The Movie", positionSeconds: 754, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks });
/** What the controller's `planStats` gives the fixture's direct play (test/native/playerHUD.test.ts). */
const STATS = {
    nowPlaying: [{ label: "Video", value: "1080p" }, { label: "Audio", value: "English · EAC3 5.1" }, { label: "Subtitles", value: "Off" }, { label: "Playback", value: "Direct play" }],
    playback: [{ label: "Playback", value: "Direct play · MP4" }, { label: "Video", value: "H.264 · 1920×1080 · 23.976 fps · 8.0 Mbps" }, { label: "Dynamic range", value: "SDR" }, { label: "Audio", value: "English · EAC3 5.1" }, { label: "Subtitles", value: "Off" }, { label: "Diagnostics", value: "Validated original playback" }, { label: "", value: "HDR was tone-mapped to SDR." }],
    stream: [{ label: "Playback status", value: "Playing" }],
    engine: [{ label: "Delivery", value: "Original HTTP" }, { label: "Source", value: "media.example" }],
};
const NO_STATS = { nowPlaying: [], playback: [], stream: [], engine: [] };

test("Info Retry remains visible when Down is pressed on its focused action", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "failed", overview: "Long overview. ".repeat(400), stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "info");
        const retry = page.locator('[data-focus="chapters-retry"]');
        await retry.focus();
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.clock.runFor(200);
        const before = await page.locator(".player-menu-info").evaluate(node => node.scrollTop);
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-menu-info").evaluate(node => node.scrollTop), before);
        const visible = await retry.evaluate(node => {
            const r = node.getBoundingClientRect();
            const p = node.closest(".player-menu-info")!.getBoundingClientRect();
            return r.top >= p.top && r.bottom <= p.bottom;
        });
        assert.equal(visible, true);
    } finally { await page.close(); }
});

// HUDScrollablePane (silo-apple 71a3beb TVPlayerInfoHUD.swift:396-420, InfoPane :611-617): Info's scroll targets are its top and bottom.
// Down pages to the next target's top, Up to the previous one, and Back returns to Playback.
test("Info pages Down to its end and Up to its top, then Up stays in the pane (#556)", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "ready", overview: "Long overview. ".repeat(400), stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "info");
        await page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await focused(page), "info");
        const pane = page.locator(".player-menu-info");
        const scroll = (): Promise<{ top: number; end: number }> => pane.evaluate(node => ({ top: node.scrollTop, end: node.scrollHeight - node.clientHeight }));
        const start = await scroll();
        assert.ok(start.end > 1000, "the overview is far taller than the pane");
        await remote(page, DOWN);
        assert.equal((await scroll()).top, start.end, "one Down pages to the bottom target, not 80 % of the pane");
        await remote(page, DOWN);
        assert.equal((await scroll()).top, start.end);
        assert.equal(await focused(page), "info");
        await remote(page, UP);
        assert.equal((await scroll()).top, 0, "Up pages back to the top target");
        assert.equal(await focused(page), "info");
        await remote(page, UP);
        assert.equal(await focused(page), "info", "Up from the first target stays in the pane");
    } finally { await page.close(); }
});

// #739 review: a paged pane starts again at its top when the detail or its parent reopens, as Apple rebuilds the pane.
for (const route of ["another detail", "reopening the panel"] as const) {
    test(`a paged Info pane starts at its top again after ${route} (#556)`, async () => {
        const { page } = await open();
        try {
            await page.emulateMedia({ reducedMotion: "reduce" });
            await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "ready", overview: "Long overview. ".repeat(400), stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
            await openDetail(page, "info");
            const pane = page.locator(".player-menu-info");
            const scroll = (): Promise<{ top: number; end: number }> => pane.evaluate(node => ({ top: node.scrollTop, end: node.scrollHeight - node.clientHeight }));
            await remote(page, DOWN);
            const paged = await scroll();
            assert.equal(paged.top, paged.end);
            await remote(page, BACK);
            assert.equal(await focused(page), "playback-info");
            if (route === "another detail") {
                await stepTo(page, DOWN, "playback-stats");
                await remote(page, ENTER);
                assert.equal(await focused(page), "stats");
                await remote(page, BACK);
                await stepTo(page, UP, "playback-info");
                await remote(page, ENTER);
            } else {
                await remote(page, BACK);
                await page.clock.runFor(1000);
                await openDetail(page, "info");
            }
            assert.equal(await focused(page), "info");
            assert.equal((await scroll()).top, 0, "the pane opens at its top");
            await remote(page, DOWN);
            assert.equal((await scroll()).top, paged.end, "and the next Down pages to its end again");
        } finally { await page.close(); }
    });
}

// #739 review: a target at the pane's current offset moves nothing, so it is skipped. In a pane that fits, Down goes straight to a row below
// (Info's Retry, a Tizen-only row), and no Up is spent on an invisible step.
test("in an Info pane that fits, Down reaches Retry and one Up returns to Info (#556)", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "failed", stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "info");
        assert.equal(await page.locator(".player-menu-info").evaluate(node => node.scrollHeight - node.clientHeight), 0, "the pane fits");
        assert.equal(await focused(page), "info");
        await remote(page, DOWN);
        assert.equal(await focused(page), "chapters-retry");
        await remote(page, UP);
        assert.equal(await focused(page), "info");
        await remote(page, UP);
        assert.equal(await focused(page), "info");
    } finally { await page.close(); }
});

test("a movie and a series start at the same top inset", async () => {
    const { page } = await open();
    try {
        const top = async (series: boolean): Promise<number | undefined> => {
            await show(page, { ...playing(TRACKS), ...(series ? { title: "Pilot", seriesTitle: "Series", episodeTag: "S1 · E1" } : { title: "Movie" }) } as PlaybackView);
            return (await page.locator(series ? ".player-series" : ".player-overlay .player-title").boundingBox())?.y;
        };
        assert.equal(await top(false), await top(true));
    } finally { await page.close(); }
});

test("transport symbols draw at Apple's sizes", async () => {
    const { page } = await open();
    const ink = (): Promise<Record<string, number[]>> => page.locator(".player-transport button:not([hidden])").evaluateAll(async buttons => {
        const sizes: Record<string, number[]> = {};
        for (const button of buttons as HTMLElement[]) {
            const node = button.querySelector("svg")!;
            const box = node.getBoundingClientRect();
            const copy = node.cloneNode(true) as SVGElement;
            copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
            copy.setAttribute("width", String(box.width));
            copy.setAttribute("height", String(box.height));
            copy.style.color = "#000";
            const image = new Image();
            image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(copy.outerHTML);
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 100;
            const context = canvas.getContext("2d")!;
            context.drawImage(image, 0, 0, box.width, box.height);
            const { data } = context.getImageData(0, 0, 100, 100);
            const xs: number[] = [], ys: number[] = [];
            for (let i = 0; i < 10000; i++) if (data[i * 4 + 3]! > 127) { xs.push(i % 100); ys.push(Math.floor(i / 100)); }
            sizes[button.dataset.focus!] = [Math.max(...xs) - Math.min(...xs) + 1, Math.max(...ys) - Math.min(...ys) + 1];
        }
        return sizes;
    });
    try {
        // The shared transport renders every symbol in a 32 pt frame (TVPlayerChrome.swift).
        const expected: Record<string, readonly [number, number]> = { pause: [16, 21], "up-next": [25, 21], audio: [25, 19], subtitles: [26, 25], playback: [26, 22] };
        await show(page, { ...playing(TRACKS), nextButton: "episode", phase: "playing" });
        const drawn = await ink();
        await show(page, { ...playing(TRACKS), nextButton: "episode", phase: "paused" });
        drawn.play = (await ink()).pause!;
        for (const [id, size] of Object.entries({ ...expected, play: [17, 19] as const })) {
            assert.ok(drawn[id]?.every((value, axis) => Math.abs(value - size[axis]!) <= 1), `${id}: ${drawn[id]}, expected ${size}`);
        }
    } finally { await page.close(); }
});

test("Audio opens a long list with the current track centered", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const choices = Array.from({ length: 40 }, (_, index) => ({ id: `audio-${index}`, label: `Audio ${index + 1}`, summary: `Audio ${index + 1}` }));
        await show(page, playing({ ...TRACKS, audio: { state: "ready", choices }, selectedAudioId: "audio-7" }));
        await openTransport(page, "audio");
        assert.equal(await focused(page), "audio-7", "a row already in view, which focus alone leaves where it is");
        const offset = await page.locator(".player-menu-list").evaluate(node => {
            const pane = node.getBoundingClientRect();
            const row = document.activeElement!.getBoundingClientRect();
            return row.y + row.height / 2 - (pane.y + pane.height / 2);
        });
        assert.ok(Math.abs(offset) <= 1, `center offset ${offset}`);
    } finally { await page.close(); }
});

test("Chapters centers the current chapter on entry and preserves navigation across updates", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const chapters = Array.from({ length: 40 }, (_, index) => ({ title: `Chapter ${index + 1}`, seconds: index * 60 }));
        const hud = { chapters, chapterState: "ready" as const, stats: STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit" as const, busy: false };
        await show(page, { ...playing(TRACKS), positionSeconds: 901, hud });
        await openDetail(page, "chapters");
        assert.equal(await focused(page), "chapter:15");
        const offset = await page.locator(".player-menu-chapters").evaluate(node => {
            const pane = node.getBoundingClientRect();
            const card = document.activeElement!.getBoundingClientRect();
            return card.x + card.width / 2 - (pane.x + pane.width / 2);
        });
        assert.ok(Math.abs(offset) <= 1, `center offset ${offset}`);
        await remote(page, LEFT);
        await show(page, { ...playing(TRACKS), positionSeconds: 960, hud });
        assert.equal(await focused(page), "chapter:14");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-chapters");
        await remote(page, ENTER);
        assert.equal(await focused(page), "chapter:16");
    } finally { await page.close(); }
});

test("Chapters opens at its start again after returning to Playback (#556)", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const chapters = Array.from({ length: 40 }, (_, index) => ({ title: `Chapter ${index + 1}`, seconds: index * 60 }));
        await show(page, { ...playing(TRACKS), positionSeconds: 0, hud: { chapters, chapterState: "ready", stats: STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "chapters");
        const pane = page.locator(".player-menu-chapters");
        assert.ok(await pane.evaluate(node => node.scrollWidth > node.clientWidth + 200), "the chapter strip scrolls");
        assert.equal(await focused(page), "chapter:0");
        await pane.evaluate(node => { node.style.scrollBehavior = "auto"; node.scrollLeft = 400; node.style.scrollBehavior = ""; });
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-chapters");
        await remote(page, ENTER);
        assert.equal(await pane.evaluate(node => node.scrollLeft), 0, "the pane is shown from its start");
    } finally { await page.close(); }
});

// #739 review: a redraw with new contents keeps the pane on the target it was paged to, recomputed for those contents, and paging carries on from there.
test("a paged Stats pane keeps its Engine target, recomputed, when its rows change (#556)", async () => {
    const { page } = await open();
    const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `Row ${index + 1}`, value: "value" }));
    const stats = (stream: number) => ({ ...STATS, playback: rows(30), stream: rows(stream), engine: Array.from({ length: 4 }, (_, index) => ({ label: `Engine ${index + 1}`, value: "value" })) });
    const hud = (stream: number) => ({ chapters: [], chapterState: "ready" as const, stats: stats(stream), speeds: [], aspects: [], speed: 1, aspect: "Fit" as const, autoNext: false, busy: false });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud: hud(1) });
        await openDetail(page, "stats");
        const pane = page.locator(".player-menu-stats");
        const at = (): Promise<{ top: number; end: number; engine: number }> => pane.evaluate(node => {
            const engine = Array.from(node.querySelectorAll(".player-stats-heading")).find(heading => heading.textContent === "Engine");
            return { top: node.scrollTop, end: node.scrollHeight - node.clientHeight, engine: engine instanceof HTMLElement && engine.offsetParent === node ? engine.offsetTop : NaN };
        });
        await remote(page, DOWN);
        const before = await at();
        assert.equal(before.top, before.engine, "paged to Engine");
        await show(page, { ...playing(TRACKS), hud: hud(6) });
        const after = await at();
        assert.ok(after.engine > before.engine, `Engine moved down (${before.engine} to ${after.engine})`);
        assert.equal(after.top, after.engine, "the pane stays on Engine at its new offset");
        assert.equal(await focused(page), "stats");
        await remote(page, DOWN);
        assert.equal((await at()).top, after.end, "Down carries on to the end");
        await remote(page, UP);
        assert.equal((await at()).top, after.engine, "and Up returns to Engine");
    } finally { await page.close(); }
});

// TVPlayerHUDInfoPanes disables the focus effect on both scroll panes.
test("focused Info and Stats have no inner ring or zoom and keep their text clear of the corners", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "failed", stats: STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "info");
        const checkPane = async (name: string): Promise<void> => {
            assert.equal(await focused(page), name);
            const styles = await page.locator(".player-menu-list, .player-menu-list > :focus").evaluateAll(nodes => nodes.map(node => {
                const style = getComputedStyle(node);
                return [style.outlineWidth, style.transform];
            }));
            assert.deepEqual(styles, [["0px", "none"], ["0px", "none"]]);
        };
        await checkPane("info");
        // On the S95C the pane's rounded corner used to clip TITLE.
        const clearance = await page.locator(".player-menu-info").evaluate(node => {
            const pane = node.getBoundingClientRect();
            const label = node.querySelector(".player-menu-heading")!.getBoundingClientRect();
            return { left: label.left - pane.left, top: label.top - pane.top, right: pane.right - label.right };
        });
        assert.ok(clearance.left >= 10 && clearance.top >= 10 && clearance.right >= 0, `TITLE clears the rounded edge by 10 px (${JSON.stringify(clearance)})`);
        await remote(page, DOWN);
        assert.equal(await focused(page), "chapters-retry");
        assert.equal(await page.locator(".player-menu-info").evaluate(node => getComputedStyle(node).transform), "none");
        await remote(page, BACK);
        await stepTo(page, DOWN, "playback-stats");
        await remote(page, ENTER);
        await checkPane("stats");
    } finally { await page.close(); }
});

// StatsPane's scroll targets (TVPlayerInfoHUD.swift:772-787): top, the Engine section when it has rows, then bottom.
test("Stats pages Down from the top to Engine to the bottom and back, then Up stays in the pane (#556)", async () => {
    const { page } = await open();
    const tall = { ...STATS, playback: Array.from({ length: 30 }, (_, index) => ({ label: `Row ${index + 1}`, value: "value" })), engine: Array.from({ length: 4 }, (_, index) => ({ label: `Engine ${index + 1}`, value: "value" })) };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud: { chapters: [], chapterState: "ready", stats: tall, speeds: [], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "stats");
        assert.equal(await focused(page), "stats");
        const pane = page.locator(".player-menu-stats");
        const at = (): Promise<{ top: number; end: number; engine: number }> => pane.evaluate(node => {
            const engine = Array.from(node.querySelectorAll(".player-stats-heading")).find(heading => heading.textContent === "Engine");
            // The pane is the heading's offset parent; client rects would include the focused pane's 1.01 scale.
            return { top: node.scrollTop, end: node.scrollHeight - node.clientHeight, engine: engine instanceof HTMLElement && engine.offsetParent === node ? engine.offsetTop : NaN };
        });
        const start = await at();
        assert.ok(start.end > start.engine && start.engine > 0, `Engine (${start.engine}) sits above the end (${start.end})`);
        await remote(page, DOWN);
        assert.equal((await at()).top, start.engine, "the first Down brings Engine to the top");
        await remote(page, DOWN);
        assert.equal((await at()).top, start.end, "the next reaches the bottom");
        await remote(page, UP);
        assert.equal((await at()).top, start.engine);
        await remote(page, UP);
        assert.equal((await at()).top, 0);
        assert.equal(await focused(page), "stats");
        await remote(page, UP);
        assert.equal(await focused(page), "stats");
    } finally { await page.close(); }
});

test("chapters seek in source time, close options and retain a remote focus target", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), hud: { chapters: [{ title: "Opening", seconds: 0 }, { title: "Second", seconds: 800 }], chapterState: "ready", stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openTransport(page, "playback");
        assert.deepEqual(await page.locator(".player-menu-playback-details .player-setting-label").allTextContents(), ["Chapters", "Info"]);
        await remote(page, DOWN);
        assert.equal(await focused(page), "playback-info");
        await remote(page, ENTER);
        assert.equal(await focused(page), "info");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "info", "Right stays inside Info");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-info");
        await remote(page, UP);
        await remote(page, ENTER);
        assert.equal(await focused(page), "chapter:0");
        await remote(page, DOWN);
        assert.equal(await focused(page), "chapter:0", "Down cannot move across a horizontal strip");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "chapter:1");
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, repeat: true, bubbles: true, cancelable: true })), ENTER);
        assert.deepEqual(await commands(page), [], "a chapter waits for Select's release");
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 800"]);
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "playback");
    } finally { await page.close(); }
});

test("Video actions and Stats are remote reachable and updates preserve the selected control", async () => {
    const { page } = await open();
    try {
        const hud = { chapters: [], chapterState: "ready" as const, overview: "An overview.", stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
        await show(page, { ...playing(TRACKS), hud });
        await openDetail(page, "info");
        assert.match(await text(page, ".player-menu-info"), /An overview/);
        await remote(page, BACK);
        await stepTo(page, DOWN, "playback-stats");
        await remote(page, DOWN);
        assert.equal(await focused(page), "playback-stats", "Stats ends the menu");
        await remote(page, ENTER);
        assert.equal(await focused(page), "stats");
        assert.match(await text(page, ".player-menu-stats"), /Delivery\s+Original HTTP/);
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-stats");
        await stepTo(page, UP, "playback-info");
        await remote(page, DOWN);
        // VideoPane rows open pickers (TVPlayerInfoHUD.swift:816-876): Aspect tops PICTURE when there is no quality choice.
        assert.equal(await focused(page), "video-aspect");
        assert.equal(await text(page, '[data-focus="video-speed"]'), "Speed\n1×");
        assert.equal(await text(page, '[data-focus="video-aspect"]'), "Aspect\nFit");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-speed");
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-quality .player-menu-picker-title"), "Playback Speed");
        assert.equal(await focused(page), "subtitle-picker:1", "the picker opens on the current speed");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await focused(page), "playback");
        assert.equal(await menuShown(page), false);
        await show(page, { ...playing(TRACKS), hud: { ...hud, speed: 2 } });
        await remote(page, ENTER);
        await stepTo(page, DOWN, "video-speed");
        assert.equal(await text(page, '[data-focus="video-speed"]'), "Speed\n2×");
        await remote(page, UP);
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-quality .player-menu-picker-title"), "Aspect");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await focused(page), "playback");
        await remote(page, ENTER);
        await stepTo(page, DOWN, "video-aspect");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-speed", "Down continues into PLAYBACK");
        await remote(page, DOWN);
        assert.equal(await focused(page), "auto-next");
        assert.equal(await text(page, '[data-focus="auto-next"]'), "Auto-play next\nOff");
        await remote(page, ENTER);
        assert.equal(await focused(page), "auto-next", "the toggle stays in Playback");
        assert.deepEqual(await commands(page), ["setVideo speed 2", "setVideo aspect Stretch", "toggleAutoNext"]);
        await show(page, { ...playing(TRACKS), hud: { ...hud, busy: true } });
        await remote(page, ENTER);
        assert.equal((await commands(page)).length, 3);
    } finally { await page.close(); }
});

const browser = suiteBrowser(() => chromium.launch());
let script: string;
before(async () => {
    const result = await build({
        entryPoints: [new URL("./playerHarness.ts", import.meta.url).pathname],
        bundle: true,
        format: "iife",
        target: "chrome108",
        write: false,
        logLevel: "silent",
    });
    script = result.outputFiles[0]?.text ?? "";
});
after(async () => {
    await browser.close();
});

async function open(hidden = false, videoDir?: string): Promise<{ page: Page; logs: string[] }> {
    // Unset, Chromium on Linux takes the host's LANG, so air dates would follow whoever runs the suite.
    const context = videoDir === undefined ? undefined : await browser.newContext({ viewport: { width: 1920, height: 1080 }, locale: "en-US", recordVideo: { dir: videoDir, size: { width: 1920, height: 1080 } } });
    const page = context === undefined ? await browser.newPage({ viewport: { width: 1920, height: 1080 }, locale: "en-US" }) : await context.newPage();
    const logs: string[] = [];
    page.on("console", (message) => logs.push(message.text()));
    page.on("pageerror", (error) => logs.push(`pageerror: ${error.message}`));
    await page.route("**/*", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/fonts/InterVariable.woff2") {
            // theme.css's ../fonts/ URL: the file the WGT packages.
            await route.fulfill({ status: 200, contentType: "font/woff2", body: readFileSync(new URL("../../app/fonts/InterVariable.woff2", import.meta.url)) });
            return;
        }
        if (path.startsWith("/img/")) {
            await route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(new URL(`../../app/img/${path.slice("/img/".length)}`, import.meta.url)) });
            return;
        }
        const body = path === "/index.html" ? HTML : path === "/harness.js" ? script : path === "/player.css" ? CSS : undefined;
        if (body === undefined) {
            await route.abort("internetdisconnected");
            return;
        }
        const type = path.endsWith(".js") ? "application/javascript" : path.endsWith(".css") ? "text/css" : "text/html";
        await route.fulfill({ status: 200, contentType: type, body });
    });
    const time = new Date("2026-11-05T00:00:00Z");
    await page.clock.install({ time });
    // Real time passes between install and here on a slow runner, so a fixed target can already be past.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    if (hidden) {
        await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
    }
    await page.goto(`${ORIGIN}/index.html`);
    return { page, logs };
}

/** Use the physical transport order, skipping buttons the current item does not offer. */
async function openTransport(page: Page, target: "audio" | "subtitles" | "playback"): Promise<void> {
    if (await focused(page) !== "pause") {
        if (await page.locator(".player-transport :focus").count()) await remote(page, UP);
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
    }
    const buttons = await page.locator(".player-transport button:not([hidden])").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
    const steps = buttons.indexOf(target) - buttons.indexOf("pause");
    assert.ok(steps > 0, `missing ${target} in ${buttons.join(", ")}`);
    for (let i = 0; i < steps; i++) await remote(page, RIGHT);
    assert.equal(await focused(page), target);
    await remote(page, ENTER);
}

async function openDetail(page: Page, target: "chapters" | "info" | "stats"): Promise<void> {
    await openTransport(page, "playback");
    await stepTo(page, DOWN, `playback-${target}`);
    await remote(page, ENTER);
}

/** Press one arrow until a row in the open menu has focus. */
async function stepTo(page: Page, key: number, target: string): Promise<void> {
    for (let step = 0; step < 10 && await focused(page) !== target; step += 1) await remote(page, key);
    assert.equal(await focused(page), target);
}

const remote = (page: Page, keyCode: number): Promise<void> => page.evaluate((code) => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true }));
}, keyCode);
const show = (page: Page, view: PlaybackView): Promise<void> => page.evaluate((next) => window.player.show(next), view);
const commands = (page: Page): Promise<string[]> => page.evaluate(() => window.player.commands.slice());
const focused = (page: Page): Promise<string | null> => page.evaluate(() => document.activeElement?.getAttribute("data-focus") ?? null);

test("measured Apple playback geometry", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.evaluate(() => document.fonts.ready);
        await page.clock.runFor(200);
        const geometry = await readLive({ page, eventually: async (check, what) => { assert.ok(await check(), what); } }, () => {
            return [".player-bar-track", ".player-time-elapsed", ".player-time-remaining", ".player-transport"].map(selector => {
                const r = document.querySelector(selector)!.getBoundingClientRect();
                return { x: r.x, right: r.right, center: r.y + r.height / 2 };
            });
        }, undefined, () => true, "settled playback geometry");
        assert.deepEqual(geometry, [
            { x: 80, right: 1840, center: 796 },
            { x: 80, right: geometry[1]!.right, center: 841 },
            { x: geometry[2]!.x, right: 1840, center: 841 },
            { x: 80, right: 1840, center: 909 },
        ]);
    } finally { await page.close(); }
});

test("transport focus re-arms five seconds then hides and hidden Up reveals Play/Pause", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        await page.clock.runFor(4900);
        await remote(page, RIGHT);
        await page.clock.runFor(4900);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        await page.clock.runFor(100);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, UP);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

const cited = (text: string, number: number, seconds: number) => ({ text, episode: { id: `e${number}`, season: 1, number }, line: { text: `Line ${number}`, start_seconds: seconds } });
const COMPANION: CompanionScript = {
    read: {
        previously: { state: "ready", language: "en", bullets: [cited("Mara found the map.", 1, 1264), cited("The crew split up.", 2, 65)] },
        last_season: { state: "ready", language: "en", range: { season: 1, first_episode: 1, last_episode: 8 }, bullets: [cited("It began with a storm.", 8, 3900)] },
        so_far: { state: "ready", language: "en", up_to_seconds: 300, exact: true, events: [{ text: "Mara reaches the harbour.", line: { text: "We made it.", start_seconds: 92 } }, { text: "Ivo stays behind." }] },
        earlier_available: true,
    },
    lines: { state: "ready", fallback: false, lines: [{ text: "Did you hear that?", start_seconds: 281, end_seconds: 283 }, { text: "Run.", start_seconds: 296, end_seconds: 297 }] },
};
/** Nothing but So far is stored yet, so opening Previously on has to wait for its read. */
const UNWRITTEN: CompanionScript = { ...COMPANION, read: { ...COMPANION.read, previously: { state: "not_started" } }, playback: { isPaused: true } };
const companion = (page: Page, value: CompanionScript): Promise<void> => page.evaluate(next => window.player.companion(next), value);
/** Playing with Watch Companion offered, and its button pressed. */
async function openCompanion(page: Page, value: CompanionScript = COMPANION): Promise<void> {
    await show(page, playing(TRACKS));
    await companion(page, value);
    const button = page.locator('[data-focus="companion"]');
    await button.waitFor({ state: "visible" });
    await button.focus();
    await remote(page, ENTER);
    await page.locator(".companion").waitFor({ state: "visible" });
}
const requested = (page: Page): Promise<string[]> => page.evaluate(() => window.player.companionRequests.slice());

test("Catch Up sits before Playback, reads once, and opens on the text at once (silo-apple ba1fe4df)", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        assert.equal(await page.locator('[data-focus="companion"]').isHidden(), true);
        await companion(page, { ...COMPANION, playback: { isPaused: true } });
        await page.locator('[data-focus="companion"]').waitFor({ state: "visible" });
        const row = await page.locator(".player-transport button:not([hidden])").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        assert.deepEqual(row.slice(-2), ["companion", "playback"]);
        assert.equal(await page.locator('[data-focus="companion"]').textContent(), "Catch Up");
        await page.locator('[data-focus="companion"]').focus();
        for (let tick = 0; tick < 5; tick++) await show(page, playing(TRACKS));
        assert.equal((await requested(page)).length, 2, "focus and playback ticks ask for nothing");
        await remote(page, ENTER);
        await page.locator('[data-focus="companion-so_far-0"]').waitFor();
        assert.equal(await focused(page), "companion-so_far-0");
        assert.deepEqual(await commands(page), ["pauseForCompanion"]);
        assert.equal(await page.locator(".companion-scope").textContent(), "This episode · Up to 5:00");
        assert.equal(await page.locator(".companion-footnote").textContent(), "AI summary of subtitles. Select a line to check it.");
        const box = await page.locator(".companion").boundingBox();
        assert.deepEqual([box?.x, box?.y, box?.width, box?.height], [1920 - 80 - 1040, 1080 - 326 - 676, 1040, 676]);
        // A tick must not rebuild the rows the viewer is on.
        await page.evaluate(() => { document.activeElement?.setAttribute("data-kept", ""); });
        await show(page, playing(TRACKS));
        assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-kept")), true);
        assert.equal(await page.locator(".player-clock").isVisible(), false, "the panel reaches the clock");
        await remote(page, BACK);
        assert.equal(await page.locator(".companion").count(), 0);
        assert.equal(await page.locator(".player-clock").isVisible(), true);
        assert.equal(await focused(page), "companion");
        assert.deepEqual(await commands(page), ["pauseForCompanion", "resumeAfterCompanion"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Catch Up shows the line a sentence rests on, and jumps to it", async () => {
    const { page } = await open();
    try {
        await openCompanion(page, { ...COMPANION, playback: { isPaused: true } });
        await page.locator('[data-focus="companion-so_far-0"]').waitFor();
        await remote(page, ENTER);
        assert.equal(await page.locator(".companion-quote").textContent(), "“We made it.”");
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-jump");
        // Apple's highlight holds the sentence, its line and the jump.
        assert.equal(await page.locator(".companion-opened > .companion-row-open + .companion-jump").count(), 1);
        assert.equal(await page.locator(".companion-opened").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(255, 255, 255, 0.1)");
        // The row fades as focus leaves it.
        await page.waitForFunction(() => getComputedStyle(document.querySelector(".companion-opened > .companion-row-open")!).backgroundColor === "rgba(0, 0, 0, 0)");
        await remote(page, BACK);
        assert.equal(await focused(page), "companion-so_far-0", "Back closes the line first");
        assert.equal(await page.locator(".companion-quote").count(), 0);
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await page.locator(".companion-quote").count(), 0, "a sentence without a line opens nothing");
        await remote(page, UP);
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.deepEqual((await commands(page)).slice(-3), ["resumeAfterCompanion", "seekToSeconds 92", "setPaused false"]);
        assert.equal(await page.locator(".companion").isHidden(), true);
    } finally { await page.close(); }
});

test("Just said opens on the newest line and replays it, and moving along the pills loads nothing", async () => {
    const { page } = await open();
    try {
        await openCompanion(page);
        await page.locator('[data-focus="companion-line-1"]').waitFor();
        assert.equal(await focused(page), "companion-line-1");
        assert.equal(await page.locator('[data-focus="companion-line-1"]').getAttribute("aria-label"), "Replay from 4:56: “Run.”");
        await remote(page, UP);
        await remote(page, UP);
        assert.equal(await focused(page), "companion-tab-just_said");
        const before = (await requested(page)).length;
        await remote(page, LEFT);
        await remote(page, LEFT);
        await remote(page, LEFT);
        assert.equal(await focused(page), "companion-tab-previously");
        assert.equal((await requested(page)).length, before);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-line-0");
        await remote(page, ENTER);
        assert.ok((await commands(page)).includes("seekToSeconds 280"), "one second of lead-in");
    } finally { await page.close(); }
});

test("text that comes late leaves focus where the viewer has it", async () => {
    const { page } = await open();
    try {
        await openCompanion(page, UNWRITTEN);
        await page.locator('[data-focus="companion-so_far-0"]').waitFor();
        await remote(page, UP);
        await companion(page, { ...UNWRITTEN, hold: true });
        await remote(page, LEFT);
        await remote(page, ENTER);
        await page.locator(".companion-wait").waitFor({ state: "attached" });
        assert.equal(await page.locator(".companion-wait-title").textContent(), "Getting earlier episodes ready…");
        await page.clock.runFor(500);
        await companion(page, COMPANION);
        await page.locator('[data-focus="companion-previously-0"]').waitFor();
        assert.equal(await focused(page), "companion-tab-previously");
    } finally { await page.close(); }
});

test("Previously on opens last season in place and pages through earlier episodes", async () => {
    const { page } = await open();
    try {
        const page1 = { items: [{ episode: { id: "e9", season: 1, number: 9 }, synopsis: "Nine." }], page: { has_more: true, next_cursor: "c" } };
        await openCompanion(page, { ...COMPANION, playback: { positionSeconds: 60 }, earlier: page1 });
        await page.locator('[data-focus="companion-previously-0"]').waitFor();
        assert.equal(await page.locator(".companion-scope").textContent(), "Season 1 · Episodes 1–2");
        assert.deepEqual(await page.locator(".companion-label").allTextContents(), ["E1 · 21:04", "E2 · 1:05"]);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-last-season");
        assert.equal(await page.locator(".companion-meta").textContent(), "Last 8 episodes · Show");
        await remote(page, ENTER);
        await page.locator('[data-focus="companion-last_season-0"]').waitFor();
        assert.equal(await focused(page), "companion-last-season");
        assert.equal(await page.locator(".companion-label-season").textContent(), "S1 · E8 · 1:05:00");
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-earlier");
        await remote(page, ENTER);
        await page.locator('[data-focus="companion-e9-0"]').waitFor();
        assert.equal(await focused(page), "companion-back");
        await companion(page, { ...COMPANION, playback: { positionSeconds: 60 }, earlier: { items: [{ episode: { id: "e7", season: 1, number: 7 }, synopsis: "Seven." }], page: { has_more: false } } });
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-more");
        await remote(page, ENTER);
        await page.locator('[data-focus="companion-e7-0"]').waitFor();
        assert.equal(await focused(page), "companion-e7-0", "the page starts where the viewer left off");
        assert.equal(await page.locator(".companion-scope").textContent(), "Earlier episodes · E7–E9");
        await remote(page, BACK);
        assert.equal(await focused(page), "companion-earlier");
        await remote(page, BACK);
        assert.equal(await page.locator(".companion").isHidden(), true);
    } finally { await page.close(); }
});

test("Show original switches a translated recap both ways, and focus stays on it", async () => {
    const { page } = await open();
    try {
        const translation = { state: "ready", language: "en" };
        const translated: CompanionScript = {
            ...COMPANION, playback: { isPaused: true },
            read: { ...COMPANION.read, so_far: { state: "ready", language: "fr", translation, up_to_seconds: 300, exact: true, events: [{ text: "Mara reaches the harbour." }] } },
            original: { so_far: { state: "ready", language: "fr", up_to_seconds: 300, exact: true, events: [{ text: "Mara arrive au port." }] } },
        };
        await openCompanion(page, translated);
        const row = page.locator('[data-focus="companion-original-so_far"]'), text = page.locator('[data-focus="companion-so_far-0"] .companion-text');
        await row.waitFor();
        assert.equal(await row.textContent(), "Translated from FrenchShow original");
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-original-so_far");
        await remote(page, ENTER);
        await page.getByText("Mara arrive au port.").waitFor();
        assert.equal(await row.textContent(), "Show translation");
        assert.equal(await focused(page), "companion-original-so_far");
        await remote(page, ENTER);
        assert.equal(await text.textContent(), "Mara reaches the harbour.");
        assert.equal(await focused(page), "companion-original-so_far");
        assert.deepEqual((await requested(page)).filter(entry => entry.startsWith("POST")), []);
        assert.equal((await requested(page)).filter(entry => entry.includes("original=true")).length, 1);
    } finally { await page.close(); }
});

test("a line open in one recap does not hold the other's text back", async () => {
    const { page } = await open();
    try {
        const translating = (text: string, state: string) => ({ ...COMPANION, playback: { positionSeconds: 60 }, read: { ...COMPANION.read, last_season: { state: "ready", language: "fr", translation: { state, language: "en" }, bullets: [cited(text, 8, 3900)] } } });
        await openCompanion(page, translating("Avant.", "preparing"));
        await page.locator('[data-focus="companion-previously-0"]').waitFor();
        await remote(page, DOWN);
        await remote(page, DOWN);
        await remote(page, ENTER);
        await page.locator('[data-focus="companion-last_season-0"]').waitFor();
        await remote(page, UP);
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "companion-last_season-0");
        await companion(page, translating("Before.", "ready"));
        await page.clock.runFor(3500);
        const text = page.locator('[data-focus="companion-last_season-0"] .companion-text');
        assert.equal(await text.textContent(), "Avant.", "the sentence under focus stays");
        await remote(page, UP);
        assert.equal(await text.textContent(), "Before.");
    } finally { await page.close(); }
});

test("a failed recap offers Try Again, and pressing it asks once", async () => {
    const { page } = await open();
    try {
        await openCompanion(page, { ...COMPANION, playback: { positionSeconds: 60 }, read: { previously: { state: "failed" } } });
        // Nothing earlier is stored yet, but the failed recap is still offered.
        await page.locator('[data-focus="companion-retry"]').waitFor();
        assert.equal(await page.locator(".companion-notice").textContent(), "Couldn’t write a recap. Try again later.");
        assert.equal((await requested(page)).filter(entry => entry.startsWith("POST")).length, 0);
        await remote(page, DOWN);
        await remote(page, ENTER);
        await page.waitForFunction(() => window.player.companionRequests.some(entry => entry.startsWith("POST")));
        assert.equal(await focused(page), "companion-tab-previously", "the button goes as the recap is asked for");
    } finally { await page.close(); }
});

test("the companion button goes without recaps or text subtitles, and hands its focus to Play/Pause", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await companion(page, { recaps: false });
        const button = page.locator('[data-focus="companion"]');
        await button.waitFor({ state: "visible" });
        assert.equal(await button.textContent(), "Just said");
        await button.focus();
        await companion(page, { recaps: false, playback: { hasTextSubtitles: false } });
        assert.equal(await button.isHidden(), true);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("Catch Up mirrors in Arabic, follows the shown language and keeps still with reduced motion", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.evaluate(catalog => window.player.setLanguage("ar", catalog), JSON.parse(readFileSync(new URL("../../src/i18n/catalog/ar.json", import.meta.url), "utf8")) as Record<string, string>);
        await openCompanion(page, UNWRITTEN);
        await page.locator('[data-focus="companion-so_far-0"]').waitFor();
        assert.equal(await page.locator('[data-focus="companion-tab-just_said"]').textContent(), "قيل للتو");
        await remote(page, UP);
        const at = async (id: string): Promise<number> => (await page.locator(`[data-focus="${id}"]`).boundingBox())?.x ?? NaN;
        assert.ok(await at("companion-tab-previously") > await at("companion-tab-so_far"), "the first pill is on the right");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "companion-tab-previously");
        await companion(page, { ...UNWRITTEN, hold: true });
        await remote(page, ENTER);
        await page.locator(".companion-wait-row").first().waitFor({ state: "attached" });
        assert.equal(await page.locator(".companion-wait-row").first().evaluate(node => getComputedStyle(node).animationName), "none");
    } finally { await page.close(); }
});

// PlayerView.onExitCommand (silo-apple main 449ba476, PlayerView.swift:434-473): while playing, Back with the controls up
// dismisses them (PlayerViewModel.dismissControls, PlayerViewModel.swift:9697-9703), even from a transport button or while
// buffering; Back with them down, or while paused, leaves the player (#777).
test("Back while playing hides the controls first, from the scrubber or a transport button, and the next Back leaves", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "the scrubber's Back hides the controls");
        assert.deepEqual(await commands(page), []);
        await remote(page, UP);
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await focused(page), "pause");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "a transport button's Back hides the controls");
        assert.deepEqual(await commands(page), []);
        await page.clock.runFor(10000);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back"]);
    } finally { await page.close(); }
});

// onExitCommand runs once per Menu press (PlayerView.swift:440); a held Back's auto-repeat is not a second press (#805).
test("a held Back hides the controls once and its repeats never leave the player", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await page.evaluate((code) => {
            const target = document.activeElement ?? document.body;
            target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
            for (let n = 0; n < 3; n++) target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, repeat: true, bubbles: true, cancelable: true }));
            target.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true }));
        }, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        assert.deepEqual(await commands(page), [], "the repeats are not presses");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back"]);
    } finally { await page.close(); }
});

// dismissControls cancels a hold seek before it hides the controls (PlayerViewModel.swift:9697-9703) (#805).
test("Back that hides the controls disarms a pending skip or hold seek", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await page.clock.runFor(1000);
        await page.evaluate((code) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true })), RIGHT);
        await page.clock.runFor(1000);
        assert.deepEqual(await commands(page), [], "neither the hold nor the tap seeks");
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "nothing brings the controls back");
    } finally { await page.close(); }
});

test("a paused picture hides the pause badge during a hold seek and a track notice", async () => {
    const { page } = await open();
    try {
        const paused = { ...playing(TRACKS), phase: "paused" as const };
        await show(page, paused);
        await remote(page, BACK);
        const badge = page.locator(".player-paused");
        assert.equal(await badge.isVisible(), true);
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-overlay").getAttribute("data-mode"), "timeline");
        assert.equal(await badge.isVisible(), true);
        await page.clock.runFor(5000);
        await holdKey(page, RIGHT);
        await page.clock.runFor(300);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), true);
        assert.equal(await badge.isVisible(), false);
        await keyEvent(page, "keyup", RIGHT);
        await remote(page, BACK);
        await remote(page, UP);
        await openTransport(page, "audio");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await show(page, { ...paused, tracks: { ...TRACKS, change: { state: "refused", message: "Track unavailable" } } });
        await remote(page, BACK);
        assert.equal(await page.locator(".player-status").isVisible(), true);
        assert.equal(await badge.isVisible(), false);
        await page.clock.runFor(5000);
        assert.equal(await badge.isVisible(), true);
    } finally { await page.close(); }
});

test("Back while paused hides the controls before leaving the player", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused" });
        await remote(page, BACK);
        assert.deepEqual(await commands(page), []);
        assert.equal(await focused(page), "player");
        assert.equal(await page.locator(".player-paused").innerText(), "Paused");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back"]);
    } finally { await page.close(); }
});

test("Back while buffering hides the controls the buffering keeps up, and any other key brings them back", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), buffering: true });
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0, "buffering keeps the controls up");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        assert.deepEqual(await commands(page), []);
        await show(page, { ...playing(TRACKS), buffering: true, positionSeconds: 755 });
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "a repaint while still buffering keeps them down");
        await remote(page, UP);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back"]);
    } finally { await page.close(); }
});

test("a dismiss lasts only for its own stall, and a key that reveals during a stall keeps the controls up past the hide timer", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), buffering: true });
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await show(page, { ...playing(TRACKS), positionSeconds: 756 });
        await show(page, { ...playing(TRACKS), buffering: true, positionSeconds: 757 });
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0, "a new stall with no key pressed brings the controls back");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, UP);
        await page.clock.runFor(6000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0, "the stall holds them up once the hide timer has run");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a Select held while the window loses focus runs nothing on release", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), hud: { chapters: [{ title: "Opening", seconds: 0 }, { title: "Second", seconds: 800 }], chapterState: "ready", stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        await openDetail(page, "chapters");
        await remote(page, RIGHT);
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        assert.deepEqual(await commands(page), [], "the release after a lost window ran nothing");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 800"], "the next fresh Select runs");
    } finally { await page.close(); }
});

test("a Select whose focus leaves its control and returns runs nothing on release", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        await page.evaluate(() => {
            const pause = document.activeElement;
            document.querySelector<HTMLElement>('[data-focus="position"]')?.focus();
            if (pause instanceof HTMLElement) pause.focus();
        });
        assert.equal(await focused(page), "pause");
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        assert.deepEqual(await commands(page), [], "the press ended when focus left Pause");
        await keyEvent(page, "keydown", ENTER);
        await page.keyboard.press("Shift");
        assert.equal(await focused(page), "pause");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "any other key ends the held press");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["togglePause"], "the next fresh Select runs");
    } finally { await page.close(); }
});

const keyEvent = (page: Page, type: "keydown" | "keyup", code: number): Promise<void> => page.evaluate(({ type, code }) => { document.activeElement?.dispatchEvent(new KeyboardEvent(type, { keyCode: code, bubbles: true, cancelable: true })); }, { type, code });

test("a Select held on a menu row through a HUD repaint runs that row on release", async () => {
    const { page } = await open();
    try {
        const hud = { chapters: [{ title: "Opening", seconds: 0 }, { title: "Second", seconds: 800 }], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
        await show(page, { ...playing(TRACKS), hud });
        await openDetail(page, "chapters");
        await remote(page, RIGHT);
        const before = await page.evaluate(() => document.activeElement);
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...playing(TRACKS), hud: { ...hud, stats: { ...STATS, stream: [...STATS.stream, { label: "Dropped frames", value: "0" }] } } });
        assert.equal(await focused(page), "chapter:1");
        assert.equal(await page.evaluate(node => node !== document.activeElement, before), true, "the repaint replaced the focused row");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 800"]);
    } finally { await page.close(); }
});

test("a Select held through a HUD repaint still ends when focus leaves the repainted row", async () => {
    const { page } = await open();
    try {
        const hud = { chapters: [{ title: "Opening", seconds: 0 }, { title: "Second", seconds: 800 }], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
        await show(page, { ...playing(TRACKS), hud });
        await openDetail(page, "chapters");
        await remote(page, RIGHT);
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...playing(TRACKS), hud: { ...hud, stats: { ...STATS, stream: [...STATS.stream, { label: "Dropped frames", value: "0" }] } } });
        assert.equal(await focused(page), "chapter:1");
        await page.evaluate(() => {
            const row = document.activeElement;
            document.querySelector<HTMLElement>('[data-focus="chapter:0"]')?.focus();
            if (row instanceof HTMLElement) row.focus();
        });
        assert.equal(await focused(page), "chapter:1");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "focus left the repainted row, so the press ended");
    } finally { await page.close(); }
});

test("a prompt that appears while Select is held does not take the release", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.clock.runFor(5000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await keyEvent(page, "keydown", ENTER);
        await show(page, inMarker(INTRO, 25));
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "the Skip Intro that appeared mid-press did not run");
    } finally { await page.close(); }
});

test("a Select held while the controls hide does not run on the picture", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        const held = await focused(page);
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        await page.clock.runFor(5000);
        assert.notEqual(await focused(page), held, "hiding the controls moved focus");
        assert.equal(await focused(page), "player");
        await page.evaluate((code) => document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true })), ENTER);
        assert.deepEqual(await commands(page), [], "the release ran nothing");
        assert.equal(await page.locator(".player-hud").isVisible(), false);
    } finally { await page.close(); }
});

test("Up, Down and Select open on Play/Pause at keydown and consume the rest of the press", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        assert.equal(await focused(page), "pause");
        for (const code of [UP, DOWN, ENTER]) {
            await remote(page, BACK);
            assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
            await keyEvent(page, "keydown", code);
            assert.equal(await focused(page), "pause");
            await page.clock.runFor(500);
            if (code === UP) await remote(page, DOWN); // Up is still physically down.
            await page.evaluate(keyCode => {
                document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { keyCode, repeat: true, bubbles: true }));
            }, code);
            await keyEvent(page, "keydown", code);
            await keyEvent(page, "keyup", code);
            assert.equal(await focused(page), "pause");
            assert.equal(await menuShown(page), false);
            await remote(page, UP);
            assert.equal(await focused(page), "position");
            await remote(page, DOWN);
            assert.equal(await focused(page), "pause");
        }
        assert.deepEqual(await commands(page), []);
        await remote(page, ENTER);
        await remote(page, 10252);
        await remote(page, BACK);
        await remote(page, 10252);
        assert.deepEqual(await commands(page), ["togglePause", "togglePause", "togglePause"]);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("Play/Pause over an existing Skip prompt reveals the transport on Play/Pause", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await show(page, inMarker(INTRO, 25));
        await remote(page, 10252);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await commands(page), ["togglePause"]);
    } finally { await page.close(); }
});

for (const [name, reveal] of [
    ["Fast Forward", (page: Page) => remote(page, 417)],
    ["a pause from elsewhere", (page: Page) => show(page, { ...inMarker(INTRO, 25), phase: "paused" })],
    ["a stall", (page: Page) => show(page, { ...inMarker(INTRO, 25), buffering: true })],
] as const) test(`${name} over an existing Skip prompt opens the controls on Play/Pause`, async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await show(page, inMarker(INTRO, 25));
        await reveal(page);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("blur clears a lost Up release and opening over Skip leaves Play/Pause focused", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await show(page, inMarker(INTRO, 25));
        await keyEvent(page, "keydown", UP);
        assert.equal(await focused(page), "pause");
        await page.evaluate(() => { window.dispatchEvent(new Event("blur")); });
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("an arrow whose release the TV lost works again on its next press", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await keyEvent(page, "keydown", UP);
        assert.equal(await focused(page), "pause");
        await page.clock.runFor(1000);
        await keyEvent(page, "keydown", UP);
        assert.equal(await focused(page), "pause", "a repeat within a second belongs to the same press");
        await page.clock.runFor(1001);
        await keyEvent(page, "keydown", UP);
        assert.equal(await focused(page), "position");
    } finally { await page.close(); }
});

test("hidden Down returns to Play/Pause after Playback and Back restores the playing picture", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openDetail(page, "stats");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-stats");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback");
        await page.clock.runFor(5000);
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        assert.equal(await menuShown(page), false);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, UP);
        await openTransport(page, "playback");
        assert.equal(await focused(page), "playback-info");
    } finally { await page.close(); }
});

for (const [kind, key, start, first, last] of [
    ["film", RIGHT, 754, 764, 804],
    ["episode", LEFT, 34, 24, 0],
    ["film", RIGHT, 7160, 7170, 7200],
] as const) test(`five picture skips on the ${kind} from ${start}s show only the timeline and seek twice`, async () => {
    const { page, logs } = await open();
    try {
        const episode = kind === "episode" ? { seriesTitle: "Harbor Lights", episodeNumber: 12 } : {};
        await show(page, { ...playing(TRACKS), ...episode, positionSeconds: start });
        await remote(page, BACK);
        await remote(page, key);
        assert.deepEqual(await commands(page), ["seekToSeconds " + first]);
        for (let i = 0; i < 4; i++) {
            await page.clock.runFor(100);
            await remote(page, key);
        }
        const timeline = async () => {
            assert.equal(await focused(page), "player");
            assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
            assert.equal(await page.locator(".player-bar").isVisible(), true);
            assert.equal(await page.locator(".player-time").isVisible(), true);
            assert.equal(await page.locator(".player-bar").getAttribute("aria-valuenow"), String(last));
            assert.equal((await page.locator(".player-puck").boundingBox())?.width, 22);
            assert.equal((await page.locator(".player-bar").boundingBox())?.height, 26);
            assert.equal(await page.locator(".player-footer:visible, .player-transport:visible, .player-thumbnail:visible").count(), 0);
        };
        await timeline();
        if (start === 754) await capture(page, "skip-timeline");
        await page.clock.runFor(349);
        assert.deepEqual(await commands(page), ["seekToSeconds " + first]);
        await page.clock.runFor(1);
        assert.deepEqual(await commands(page), ["seekToSeconds " + first, "seekToSeconds " + last]);
        await page.clock.runFor(2649);
        await timeline();
        await page.clock.runFor(1);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        assert.equal(await focused(page), "player");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

for (const [name, key] of [["Select", ENTER], ["Up", UP], ["Down", DOWN]] as const) test(`${name} cancels a pending picture skip when revealing Play/Pause`, async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-bar").getAttribute("aria-valuenow"), "774");
        await remote(page, key);
        assert.equal(await focused(page), "pause");
        if (key === ENTER) await remote(page, ENTER);
        else {
            await remote(page, BACK);
            assert.equal(await focused(page), "player");
            assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        }
        await page.clock.runFor(350);
        assert.deepEqual(await commands(page), key === ENTER ? ["seekToSeconds 764", "togglePause"] : ["seekToSeconds 764"]);
    } finally { await page.close(); }
});

for (const origin of ["picture", "timeline"]) test(`a ${origin} hold starts from the immediate skip still in flight`, async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, origin === "picture" ? BACK : UP);
        await remote(page, RIGHT);
        await holdKey(page, RIGHT);
        await page.clock.runFor(300);
        await keyEvent(page, "keyup", RIGHT);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 766", ...(origin === "timeline" ? ["setPaused false"] : [])]);
    } finally { await page.close(); }
});

for (const origin of ["picture", "timeline"]) test(`a ${origin} hold takes over before the second tap lands`, async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, origin === "picture" ? BACK : UP);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-bar").getAttribute("aria-valuenow"), "774");
        await holdKey(page, RIGHT);
        await page.clock.runFor(300);
        await keyEvent(page, "keyup", RIGHT);
        await remote(page, ENTER);
        await page.clock.runFor(350);
        assert.deepEqual(await commands(page), origin === "picture"
            ? ["seekToSeconds 764", "seekToSeconds 766"]
            : ["seekToSeconds 764", "seekToSeconds 776", "setPaused false"]);
    } finally { await page.close(); }
});

test("loading disarms an arrow before its hold begins even if playback returns before release", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await holdKey(page, RIGHT);
        await page.clock.runFor(200);
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, playing(TRACKS));
        await page.clock.runFor(100);
        await keyEvent(page, "keyup", RIGHT);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        await page.clock.runFor(350);
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a picture hold counts unmarked repeats once and keeps running after release until Select", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await holdKey(page, RIGHT);
        await page.clock.runFor(200);
        await holdKey(page, RIGHT);
        await page.clock.runFor(99);
        assert.equal(await page.locator(".player-hold-seek:visible").count(), 0);
        await page.clock.runFor(1);
        assert.equal(await page.locator(".player-hold-seek:visible").count(), 1);
        await holdKey(page, RIGHT);
        await keyEvent(page, "keyup", RIGHT);
        await page.clock.runFor(200);
        assert.deepEqual(await commands(page), []);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 760"]);
        assert.equal(await focused(page), "position");
    } finally { await page.close(); }
});

test("a lost Right release expires after the last repeat and blur drops a new press", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, BACK);
        await holdKey(page, RIGHT);
        await page.clock.runFor(700);
        await holdKey(page, RIGHT);
        await page.clock.runFor(700);
        await holdKey(page, RIGHT);
        await page.clock.runFor(1001);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "2×");
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "4×");
        await remote(page, BACK);
        await holdKey(page, RIGHT);
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        await page.clock.runFor(300);
        await keyEvent(page, "keyup", RIGHT);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        assert.equal(await focused(page), "player");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

for (const plan of ["same", "new"]) test(`a skip pressed as the previous seek lands on the ${plan} plan`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "same" });
        await remote(page, BACK);
        await remote(page, RIGHT);
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await holdKey(page, RIGHT);
        await show(page, { ...playing(TRACKS), positionSeconds: 764, previewKey: plan });
        await keyEvent(page, "keyup", RIGHT);
        await page.clock.runFor(349);
        assert.deepEqual(await commands(page), ["seekToSeconds 764"]);
        await page.clock.runFor(1);
        assert.deepEqual(await commands(page), plan === "same" ? ["seekToSeconds 764", "seekToSeconds 774"] : ["seekToSeconds 764"]);
        assert.equal(await focused(page), "player");
    } finally { await page.close(); }
});

test("Playback opens Info and hidden Right skips with focus on the picture", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.clock.runFor(5000);
        await openDetail(page, "info");
        assert.equal(await page.locator(".player-hud").isVisible(), true);
        assert.equal((await page.locator(".player-menu").boundingBox())?.y, 60, "Info opens inside the safe area");
        assert.equal(await page.locator(".player-overlay .player-title").isVisible(), false);
        assert.equal(await page.locator(".player-bar").isVisible(), false);
        assert.equal(await page.locator(".player-transport").isVisible(), false);
        await show(page, { ...playing(TRACKS), phase: "paused" });
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-info");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay .player-title").isVisible(), true);
        assert.equal(await page.locator(".player-bar").isVisible(), true);
        assert.equal(await page.locator(".player-transport").isVisible(), true);
        assert.equal(await focused(page), "playback");
        await show(page, playing(TRACKS));
        await page.clock.runFor(5000);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "player");
        assert.deepEqual(await commands(page), ["seekToSeconds 764"]);
    } finally { await page.close(); }
});

// TVPlayerTransportCluster.swift:48-70,96-103 (silo-apple 9cf66a72).
test("Next episode is the last labelled capsule and draws nothing when hidden", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const capsule = (key: string): Promise<{ height: number; radius: string; text: string; clipped: boolean; icon: number; gap: number; fill: string; ink: string; stroke: string }> =>
            page.locator(`[data-focus="${key}"]`).evaluate(node => {
                const style = getComputedStyle(node);
                const icon = node.querySelector("svg")?.getBoundingClientRect();
                const words = document.createRange();
                words.selectNodeContents(node.lastChild as Node);
                return {
                    height: node.getBoundingClientRect().height,
                    radius: style.borderTopLeftRadius,
                    text: (node as HTMLElement).innerText,
                    clipped: node.scrollWidth > node.clientWidth,
                    icon: icon?.width ?? 0,
                    gap: node.textContent ? Math.round(words.getBoundingClientRect().left - (icon?.right ?? 0)) : 0,
                    fill: style.backgroundColor,
                    ink: style.color,
                    stroke: style.borderTopColor,
                };
            });
        const width = (key: string): Promise<number> => page.locator(`[data-focus="${key}"]`).evaluate(node => node.getBoundingClientRect().width);
        await show(page, { ...playing(TRACKS), nextButton: "episode" });
        assert.equal(await page.getByRole("button", { name: "Next episode", exact: true }).count(), 1, "the icon keeps its spoken name");
        assert.equal(await page.getByRole("button", { name: "Playback", exact: true }).count(), 1, "the spoken name is the visible name");
        await show(page, { ...playing(TRACKS), nextButton: "shuffle" });
        assert.equal(await page.locator('[data-focus="up-next"]').textContent(), "Pick Another");
        await show(page, { ...playing(TRACKS), nextButton: "episode" });
        const unfocused = { height: 66, radius: "33px", clipped: false, icon: 32, gap: 12, fill: "rgba(0, 0, 0, 0.42)", ink: "rgb(255, 255, 255)", stroke: "rgba(255, 255, 255, 0.2)" };
        const focusedLook = { ...unfocused, fill: "rgb(255, 255, 255)", ink: "rgb(0, 0, 0)", stroke: "rgba(0, 0, 0, 0)" };
        await show(page, { ...playing(TRACKS), nextButton: "episode", phase: "paused" });
        assert.deepEqual(await capsule("pause"), { ...focusedLook, text: "Play" });
        await show(page, { ...playing(TRACKS), nextButton: "episode" });
        await remote(page, DOWN);
        await remote(page, LEFT);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await capsule("pause"), { ...focusedLook, text: "Pause" });
        for (const [id, text] of [["subtitles", "Subtitles"], ["audio", "Audio"], ["playback", "Playback"], ["up-next", "Next episode"]] as const) {
            assert.ok(await width(id) > 66);
            assert.deepEqual(await capsule(id), { ...unfocused, text });
            await remote(page, RIGHT);
            assert.equal(await focused(page), id);
            assert.deepEqual(await capsule(id), { ...focusedLook, text });
        }
        await remote(page, RIGHT);
        assert.equal(await focused(page), "up-next");
        await show(page, { ...playing(TRACKS) });
        assert.deepEqual(await page.locator('[data-focus="up-next"]').evaluate(node => ({ display: getComputedStyle(node).display, width: node.getBoundingClientRect().width })), { display: "none", width: 0 }, "hidden: no empty capsule");
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("Next Up is in the transport and its panel names the next episode", async () => {
    const { page } = await open();
    try {
        const view = playing(TRACKS);
        await show(page, { ...view, nextButton: "episode" });
        await remote(page, DOWN);
        for (let i = 0; i < 4; i++) await remote(page, RIGHT);
        assert.equal(await focused(page), "up-next");
        assert.equal(await page.getByRole("button", { name: "Next episode", exact: true }).count(), 1);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["showUpNext"]);
        await show(page, { ...view, nextButton: "episode", upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true } });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "Finding the next episode");
        assert.equal(await page.getByText("Loading Up Next").count(), 0);
        await show(page, { ...view, nextButton: "episode", upNext: { next: { contentId: "episode:s1e13", fileId: "43", title: "Harbor Lights chapter 1.3", startSeconds: 0 }, deck: [], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "Harbor Lights chapter 1.3");
        assert.equal(await page.getByText("Nothing to watch next").count(), 0);
        assert.equal(await page.getByText("Loading Up Next").count(), 0);
    } finally { await page.close(); }
});

const reachUpNext = async (page: Page): Promise<void> => {
    await show(page, { ...playing(TRACKS), nextButton: "episode" });
    // With the controls shown, as a viewer reaches the button.
    await remote(page, DOWN);
    for (let i = 0; i < 4; i++) await remote(page, RIGHT);
    assert.equal(await focused(page), "up-next");
};

// AGENTS.md (TV focus): focus is never lost. Desktop Chromium empties focus the moment a node gets the hidden attribute, and the screen's
// later "focus outside the transport" fallback then catches it. A TV engine need not empty it, so the screen must move focus itself. The test
// stands in for such an engine: while the button hides, document.activeElement keeps reporting it whenever the browser has emptied focus.
test("a focused Show Up Next that hides during playback hands focus to Play/Pause, and draws nothing (#698)", async () => {
    const { page } = await open();
    try {
        await reachUpNext(page);
        const active = await page.evaluate(next => {
            const held = document.activeElement as HTMLElement;
            const real = Object.getOwnPropertyDescriptor(Document.prototype, "activeElement")!.get!;
            Object.defineProperty(document, "activeElement", { configurable: true, get(this: Document) { const focusedNode = real.call(this) as Element | null; return focusedNode === null || focusedNode === this.body ? held : focusedNode; } });
            try {
                window.player.show(next);
                return document.activeElement?.getAttribute("data-focus") ?? null;
            } finally { delete (document as unknown as Record<string, unknown>).activeElement; }
        }, { ...playing(TRACKS) });
        assert.equal(active, "pause", "the screen moved focus to Play/Pause, though the engine still reported the hidden button");
        const drawn = await page.locator('[data-focus="up-next"]').evaluate(node => { const box = node.getBoundingClientRect(); return { width: box.width, height: box.height }; });
        assert.deepEqual(drawn, { width: 0, height: 0 }, "and the CSS leaves no empty ring where it was");
    } finally { await page.close(); }
});

test("a focused Show Up Next that hides while a timed Skip Credits arrives hands focus to the timed pill (#698, P20)", async () => {
    const { page } = await open();
    try {
        await reachUpNext(page);
        await show(page, { ...playing(TRACKS), skipMarker: { kind: "credits", startSeconds: 7000, endSeconds: 7200 }, positionSeconds: 7010 });
        assert.equal(await page.locator(".player-skip").isVisible(), true, "the pill is up");
        assert.equal(await focused(page), "skip", "a newly arriving timed Skip Credits takes focus over open controls");
        await page.clock.runFor(4000);
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await page.clock.runFor(4000);
        await remote(page, UP);
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        await page.clock.runFor(2000);
        assert.equal(await page.locator(".player-skip").isVisible(), true, "timed-out Skip Credits stays untimed while controls are open");
        assert.equal(await focused(page), "pause", "expiring into untimed hands focus back to Play/Pause");
    } finally { await page.close(); }
});

// A guard, not a check of this PR's CSS: a load already focuses the overlay, before and after #698.
test("guard: a load that hides a focused Show Up Next focuses the overlay", async () => {
    const { page } = await open();
    try {
        await reachUpNext(page);
        await show(page, { phase: "loading", title: "The Movie" });
        assert.equal(await focused(page), "player");
    } finally { await page.close(); }
});

test("Select reveals hidden controls without pausing, scrubbing or activating the last menu button", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        for (let i = 0; i < 5; i++) await remote(page, RIGHT);
        assert.equal(await focused(page), "playback");
        await page.clock.runFor(5000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), []);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await focused(page), "pause");
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["setPaused true"], "Select on the timeline starts a scrub");
    } finally { await page.close(); }
});

test("track updates preserve Info focus under Playback", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.clock.runFor(5000);
        await openDetail(page, "info");
        assert.equal(await focused(page), "info");
        await show(page, playing({ ...TRACKS, notices: ["Updated"] }));
        assert.equal(await focused(page), "info");
    } finally { await page.close(); }
});

test("timeline scrub opacity takes precedence over focus", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-bar-track").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(255, 255, 255, 0.48)");
    } finally { await page.close(); }
});

test("the playback clock keeps one line height before and after the app font loads", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        // A font swap must keep the time labels between the timeline and the buttons.
        assert.equal(await page.locator(".player-time").evaluate(node => getComputedStyle(node).lineHeight), "34px");
    } finally { await page.close(); }
});

test("scrub thumbnail follows the playhead and stays 326px above the bottom edge", async () => {
    const { page } = await open();
    try {
        // TVPlayerControls.swift:961-970 at 9cf66a72 places the card at dockHeight + 16.
        const cardBottom = 1080 - (310 + 16);
        // padding 10 + image 180 + spacing 8 + 24pt rounded semibold line 28.265625 + padding 10.
        const cardHeight = 236.265625;
        const measure = async (seconds: number): Promise<{ x: number; bottom: number; height: number; width: number; barX: number; barRight: number; handle: number; puck: number }> => {
            await show(page, { ...playing(TRACKS), positionSeconds: seconds, durationSeconds: 7200 });
            await remote(page, UP);
            await remote(page, ENTER);
            return page.evaluate(() => {
                const card = document.querySelector<HTMLElement>(".player-thumbnail");
                const bar = document.querySelector(".player-bar");
                const puck = document.querySelector(".player-puck");
                if (card === null || bar === null || puck === null) throw new Error("missing scrub preview");
                card.hidden = false;
                const cardBox = card.getBoundingClientRect();
                const barBox = bar.getBoundingClientRect();
                const puckBox = puck.getBoundingClientRect();
                return { x: cardBox.x, bottom: cardBox.bottom, height: cardBox.height, width: cardBox.width, barX: barBox.x, barRight: barBox.right, handle: barBox.y + barBox.height / 2, puck: puckBox.x + puckBox.width / 2 };
            });
        };
        const start = await measure(0);
        assert.deepEqual([start.bottom, start.handle], [cardBottom, 796]);
        assert.ok(Math.abs(start.height - cardHeight) < 0.01, `thumbnail height ${start.height}`);
        assert.ok(Math.abs(start.x - start.barX) < 1, `thumbnail x ${start.x}, track ${start.barX}`);
        await remote(page, BACK);
        const middle = await measure(3600);
        assert.ok(Math.abs(middle.x + middle.width / 2 - middle.puck) < 1, `thumbnail center ${middle.x + middle.width / 2}, puck ${middle.puck}`);
        assert.deepEqual([middle.bottom, middle.handle], [cardBottom, 796]);
        assert.ok(Math.abs(middle.height - cardHeight) < 0.01, `middle height ${middle.height}`);
        await remote(page, BACK);
        const end = await measure(7200);
        assert.deepEqual([end.bottom, end.handle], [cardBottom, 796]);
        assert.ok(Math.abs(end.x + end.width - end.barRight) < 1, `thumbnail right ${end.x + end.width}, track ${end.barRight}`);
    } finally { await page.close(); }
});

test("a date-labeled series' footer and Info pane name the episode by its air date, not its synthetic numbers (silo-apple 5495cdfc)", async () => {
    const { page } = await open();
    const item = (overrides: Partial<ItemDetail>): ItemDetail => ({ ...decodeItemDetail(JSON.parse(readFileSync(new URL("../../src/contracts/v2/fixtures/get_catalog_item_ok.json", import.meta.url), "utf8"))), ...overrides });
    const metadata = item({ type: "episode", title: "Lakers vs Celtics", year: 2026, contentRating: "PG", genres: ["Sport"], seriesTitle: "NBA" });
    const hud = { chapters: [], chapterState: "ready" as const, metadata, overview: "Tip-off.", stats: STATS, speeds: [1], aspects: ["Fit"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), title: "Lakers vs Celtics", seriesTitle: "NBA", seasonNumber: 2026, episodeNumber: 296, episodeLabels: "air_date", airDate: "2026-11-20", hud });
        assert.equal(await page.locator(".player-episode").textContent(), "Nov 20, 2026");
        await openDetail(page, "info");
        assert.deepEqual(await page.locator(".player-info-column:first-child > *:not(.player-menu-heading)").allInnerTexts(), ["NBA", "Lakers vs Celtics", "Nov 20, 2026", "2h", "Tip-off."]);
        await show(page, { ...playing(TRACKS), title: "Lakers vs Celtics", seriesTitle: "NBA", seasonNumber: 2026, episodeNumber: 296, airDate: "2026-11-20" });
        assert.equal(await page.locator(".player-episode").textContent(), "S2026 · E296", "a numbered series keeps its code");
    } finally { await page.close(); }
});

test("episode footer shows series, title and episode tag without an empty status row", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), title: "Going Green", ...{ seriesTitle: "The Series", seasonNumber: 1, episodeNumber: 25 } });
        assert.equal(await page.locator(".player-series").textContent(), "The Series");
        assert.equal(await page.locator(".player-title").first().textContent(), "Going Green");
        assert.equal(await page.locator(".player-episode").textContent(), "S1 · E25");
        assert.equal(await page.locator(".player-status").isVisible(), false);
        const tops = async (): Promise<{ series: number; title: number; episode: number; episodeX: number }> => page.evaluate(() => {
            const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            return { series: box(".player-series").y, title: box(".player-overlay .player-title").y, episode: box(".player-episode").y, episodeX: box(".player-episode").x };
        });
        const playingTops = await tops();
        assert.ok(Math.abs(playingTops.series - 60) < 0.5, `series y ${playingTops.series}`);
        assert.ok(Math.abs(playingTops.title - 120) < 0.5, `title y ${playingTops.title}`);
        assert.ok(Math.abs(playingTops.episode - 120) < 0.5, `episode y ${playingTops.episode}`);
        assert.equal(await page.locator(".player-series").evaluate((node) => node.getBoundingClientRect().x), 80);
        await show(page, { ...playing(TRACKS), phase: "paused", title: "Going Green", seriesTitle: "The Series", seasonNumber: 1, episodeNumber: 25 });
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.deepEqual(await tops(), playingTops);
        await show(page, { ...playing(TRACKS), buffering: true, title: "Going Green", seriesTitle: "The Series", seasonNumber: 1, episodeNumber: 25 });
        await page.clock.runFor(500);
        assert.equal(await page.locator(".player-spinner:not([hidden])").isVisible(), true);
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.deepEqual(await tops(), playingTops);
    } finally { await page.close(); }
});

test("holding Left or Right with controls hidden shows HoldSeekIndicator, auto-ramps 2x/4x/8x, loads 480x270 preview, and Select commits or Back cancels (#777)", async () => {
    const { page } = await open();
    try {
        // Provide a trickplay tile for the 480x270 preview frame.
        await page.route("**/trickplay.jpg", route => route.fulfill({
            status: 200,
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#234"/></svg>',
        }));
        await page.evaluate(() => {
            window.player.setThumbnail(async () => ({ index: 0, sheet: 0, url: "https://tv.example.test/trickplay.jpg", x: 0, y: 0, width: 160, height: 90, sheetWidth: 320, sheetHeight: 180 }));
        });
        await show(page, { ...playing(TRACKS), positionSeconds: 100, durationSeconds: 1000 });
        // Hide controls after 5s.
        await page.clock.fastForward(5000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);

        // A short tap leaves focus on the picture.
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        assert.equal(await focused(page), "player");
        assert.deepEqual(await commands(page), ["seekToSeconds 110"]);
        await page.evaluate(() => { window.player.commands.length = 0; });
        await show(page, { ...playing(TRACKS), positionSeconds: 110, durationSeconds: 1000 });
        await page.clock.fastForward(5000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);

        // Hold Right for 300ms with controls hidden: controls STAY hidden, HoldSeekIndicator opens at 1×.
        await holdKey(page, RIGHT);
        await page.clock.fastForward(300);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "controls remain hidden during hold-seek");
        assert.equal(await page.locator(".player-hold-seek").isVisible(), true);
        assert.equal(await page.locator(".player-hold-seek").getAttribute("data-direction"), "forward");
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "1×");
        assert.equal(await page.locator(".player-hold-seek-progress").evaluate(node => getComputedStyle(node).width), "520px");
        assert.deepEqual(await page.locator(".player-hold-seek-hint-label").allTextContents(), ["Speed", "Play", "Cancel"]);
        await page.waitForFunction(() => !document.querySelector<HTMLElement>(".player-hold-seek-preview")?.hidden);
        const previewBox = await page.locator(".player-hold-seek-preview").boundingBox();
        assert.ok(previewBox !== null && Math.abs(previewBox.width - 480) <= 2 && Math.abs(previewBox.height - 270) <= 2, JSON.stringify(previewBox));

        // Auto-ramp steps 1× -> 2× -> 4× -> 8× every 1.2s.
        await page.clock.fastForward(1200);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "2×");
        await page.clock.fastForward(1200);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "4×");
        await page.clock.fastForward(1200);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "8×");
        // When the thumbnail provider subsequently returns no tile, the stale preview frame hides.
        await page.evaluate(() => { window.player.setThumbnail(undefined); });
        await page.clock.fastForward(500);
        await page.waitForFunction(() => document.querySelector<HTMLElement>(".player-hold-seek-preview")?.hidden === true);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        assert.deepEqual(await commands(page), []);

        // Manual tap before a scheduled ramp step cancels the pending auto-ramp so rate stays fixed past the deadline.
        await holdKey(page, RIGHT);
        await page.clock.fastForward(300);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "1×");
        await page.clock.fastForward(1200);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "2×");
        await remote(page, LEFT);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "1×");
        await page.clock.fastForward(2400);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "1×", "manual steer cancelled the pending 4× auto-ramp");
        await remote(page, BACK);

        // Hold Left -> press Select right before an auto-ramp step -> release after ramp -> Select still commits the seek.
        await holdKey(page, LEFT);
        await page.clock.fastForward(300);
        assert.equal(await page.locator(".player-hold-seek").getAttribute("data-direction"), "backward");
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "1×");
        await page.clock.fastForward(1100);
        await page.evaluate(() => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { keyCode: 13, bubbles: true, cancelable: true })));
        await page.clock.fastForward(200);
        assert.equal(await page.locator(".player-hold-seek-rate").textContent(), "2×");
        await page.evaluate(() => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keyup", { keyCode: 13, bubbles: true, cancelable: true })));
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal((await commands(page)).length, 1);
        assert.match((await commands(page))[0] ?? "", /^seekToSeconds \d+$/);
    } finally { await page.close(); }
});

test("remaining time shows Ends clock at playback speed and ticks forward while paused (#777)", async () => {
    const { page } = await open();
    try {
        const formatEnd = (remainingSeconds: number, speed: number): Promise<string> => page.evaluate(([left, rate]) => {
            const end = new Date(Date.now() + (left / rate) * 1000);
            return new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit", hourCycle: "h12" }).format(end);
        }, [remainingSeconds, speed] as const);
        await show(page, { ...playing(TRACKS), phase: "paused", positionSeconds: 754, durationSeconds: 7200, hud: { chapters: [], chapterState: "ready", stats: NO_STATS, speeds: [1, 2], aspects: [], speed: 1, aspect: "Fit", autoNext: false, busy: false } });
        const at1x = await formatEnd(6446, 1);
        assert.equal(await page.locator(".player-time-remaining").textContent(), "−1:47:26");
        assert.equal(await page.locator(".player-ends").textContent(), `Ends ${at1x}`);
        await show(page, { ...playing(TRACKS), phase: "paused", positionSeconds: 754, durationSeconds: 7200, hud: { chapters: [], chapterState: "ready", stats: NO_STATS, speeds: [1, 2], aspects: [], speed: 2, aspect: "Fit", autoNext: false, busy: false } });
        const at2x = await formatEnd(6446, 2);
        assert.equal(await page.locator(".player-time-remaining").textContent(), "−1:47:26");
        assert.equal(await page.locator(".player-ends").textContent(), `Ends ${at2x}`);
        assert.notEqual(at2x, at1x);
        await page.clock.runFor(60_000);
        const ticked = await formatEnd(6446, 2);
        assert.notEqual(ticked, at2x);
        assert.equal(await page.locator(".player-time-remaining").textContent(), "−1:47:26");
        assert.equal(await page.locator(".player-ends").textContent(), `Ends ${ticked}`);
    } finally { await page.close(); }
});

test("scrubber rate chip draws a directional arrow 7px before the rate and episode tags fall back to season or episode (#777)", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), title: "Going Green", seriesTitle: "The Series", seasonNumber: 3 });
        assert.equal(await page.locator(".player-episode").textContent(), "S3");
        await show(page, { ...playing(TRACKS), title: "Going Green", seriesTitle: "The Series", episodeNumber: 12 });
        assert.equal(await page.locator(".player-episode").textContent(), "E12");
        await openDetail(page, "info");
        assert.equal(await page.locator(".player-info-episode").textContent(), "E12");
        await remote(page, BACK);
        await remote(page, BACK);
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.fastForward(300);
        assert.equal(await page.locator(".player-rate").getAttribute("data-direction"), "forward");
        const forwardPath = await page.locator(".player-rate-glyph svg path").getAttribute("d");
        assert.ok(forwardPath?.startsWith("M1.5 2.2"), `expected forward double-arrow glyph, got ${forwardPath}`);
        assert.equal(await page.locator(".player-rate-value").textContent(), "1x");
        assert.equal(await page.locator(".player-rate").evaluate(node => getComputedStyle(node).columnGap), "7px");
        await remote(page, LEFT);
        assert.equal(await page.locator(".player-rate").getAttribute("data-direction"), "backward");
        const backwardPath = await page.locator(".player-rate-glyph svg path").getAttribute("d");
        assert.ok(backwardPath?.startsWith("M22.5 2.2"), `expected backward double-arrow glyph, got ${backwardPath}`);
        assert.notEqual(backwardPath, forwardPath);
        assert.equal(await page.locator(".player-rate-value").textContent(), "1x");
        await remote(page, LEFT);
        assert.equal(await page.locator(".player-rate").getAttribute("data-direction"), "backward");
        assert.equal(await page.locator(".player-rate-value").textContent(), "2x");
    } finally { await page.close(); }
});

test("loading spinner waits 500ms before showing, stays for 500ms minimum, fades 0.2s, and moves below the open HUD (#777)", async () => {
    const { page } = await open();
    try {
        // Short initial load (< 500ms) never flashes the spinner.
        const opacity = (): Promise<string> => page.locator(".player-spinner").evaluate(node => {
            for (const animation of node.getAnimations()) animation.finish();
            return getComputedStyle(node).opacity;
        });
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), true);
        assert.equal(await opacity(), "0");
        await page.clock.runFor(499);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), true);
        await page.clock.runFor(1);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), false);
        assert.equal(await opacity(), "1");
        const fade = await page.locator(".player-spinner").evaluate(node => {
            const style = getComputedStyle(node);
            return { property: style.transitionProperty.split(", ")[0], duration: style.transitionDuration.split(", ")[0], timing: style.transitionTimingFunction.split(", ")[0] };
        });
        assert.deepEqual(fade, { property: "opacity", duration: "0.2s", timing: "ease-out" });

        // Ending playback stall 100ms after spinner appears holds it for the remaining 400ms, then fades opacity to 0.
        await page.clock.runFor(100);
        await show(page, playing(TRACKS));
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), false);
        await page.clock.runFor(399);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), false);
        await page.clock.runFor(1);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), true);
        assert.equal(await opacity(), "0");

        // Transitioning to error before the 500ms show delay expires cancels the pending spinner.
        await show(page, { phase: "loading", title: "The Movie" });
        await page.clock.runFor(250);
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        await page.clock.runFor(600);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), true);
        assert.equal(await opacity(), "0");

        // With the options panel open during buffering, alerts snap below the panel immediately and the spinner clears it too.
        await show(page, { ...playing(TRACKS), buffering: true });
        await page.clock.runFor(500);
        await openDetail(page, "info");
        assert.equal(await page.locator(".player-alerts").evaluate(node => getComputedStyle(node).transitionProperty), "none", "alerts snap below the open HUD without sliding across it");
        // When Up Next closes the options panel, the alert stack clears the Info inset immediately.
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true }, deck: [], countdown: 30, status: "Up Next" } });
        assert.equal(await page.locator(".player").getAttribute("data-menu"), null);
        await show(page, { ...playing(TRACKS), buffering: true });
        await page.clock.runFor(500);
        await openDetail(page, "info");
        await page.emulateMedia({ reducedMotion: "reduce" });
        const layout = await page.evaluate(() => {
            const menu = document.querySelector<HTMLElement>(".player-menu")!.getBoundingClientRect();
            const spinner = document.querySelector<HTMLElement>(".player-spinner")!;
            const mark = document.querySelector<HTMLElement>(".player-spinner-mark")!.getBoundingClientRect();
            return { menuBottom: menu.bottom, paddingTop: getComputedStyle(spinner).paddingTop, markTop: mark.top };
        });
        assert.equal(layout.paddingTop, "560px");
        assert.ok(layout.markTop >= 560 && layout.markTop > layout.menuBottom, JSON.stringify(layout));
    } finally { await page.close(); }
});

test("player loading screen renders the Auger wordmark above the spinner without covering video frames (#992)", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { phase: "loading", title: "The Movie" });
        const backdrop = page.locator(".player-backdrop");
        const wordmark = backdrop.locator(".player-loading-wordmark");
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), false);
        await wordmark.waitFor({ state: "visible" });
        assert.equal(await wordmark.getAttribute("src"), "img/auger-wordmark.png");
        await page.waitForFunction(() => {
            const img = document.querySelector<HTMLImageElement>(".player-backdrop .player-loading-wordmark");
            return img !== null && img.complete && img.naturalWidth > 0;
        });
        await page.clock.runFor(500);
        assert.equal(await page.locator(".player-spinner").evaluate(node => (node as HTMLElement).hidden), false);
        const geometry = await page.evaluate(() => {
            const markRect = document.querySelector<HTMLElement>(".player-backdrop .player-loading-wordmark")!.getBoundingClientRect();
            const spinnerRect = document.querySelector<HTMLElement>(".player-spinner-mark")!.getBoundingClientRect();
            return { width: markRect.width, height: markRect.height, wordmarkBottom: markRect.bottom, spinnerTop: spinnerRect.top };
        });
        assert.ok(geometry.width > 0 && geometry.height > 0 && geometry.wordmarkBottom < geometry.spinnerTop, JSON.stringify(geometry));

        await show(page, playing(TRACKS));
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);
        assert.equal(await wordmark.isVisible(), false);

        await show(page, { ...playing(TRACKS), buffering: true });
        await page.clock.runFor(500);
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        // Stream replan (loading phase after the first video frame) keeps the backdrop hidden.
        await show(page, { phase: "loading", title: "The Movie" });
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        await show(page, { phase: "loading", title: "The Movie", detail: "reconnecting" });
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        await show(page, { phase: "loading", title: "The Movie", detail: "restoring" });
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        await show(page, { phase: "completion", status: "common.loading", state: "ready", next: undefined, retryable: false });
        assert.equal(await backdrop.evaluate(node => (node as HTMLElement).hidden), true);

        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("scrubber draws marker bands in Apple colors and chapter ticks that widen during timeline scrub (#777)", async () => {
    const { page } = await open();
    try {
        await show(page, {
            ...playing(TRACKS),
            durationSeconds: 1000,
            positionSeconds: 100,
            markers: [
                { kind: "intro", startSeconds: 50, endSeconds: 150 },
                { kind: "recap", startSeconds: 0, endSeconds: 40 },
                { kind: "credits", startSeconds: 850, endSeconds: 950 },
                { kind: "preview", startSeconds: 950, endSeconds: 1000 },
            ],
            hud: {
                chapters: [
                    { title: "Start", seconds: 0 },
                    { title: "Act 1", seconds: 250 },
                    { title: "Act 2", seconds: 500 },
                ],
                chapterState: "ready",
                stats: NO_STATS,
                speeds: [],
                aspects: [],
                speed: 1,
                aspect: "Fit",
                autoNext: false,
                busy: false,
            },
        });
        await remote(page, UP);
        const focusedBands = await page.locator(".player-bar-band").evaluateAll(nodes => nodes.map(node => {
            const style = getComputedStyle(node);
            return { bg: style.backgroundColor, opacity: style.opacity, left: (node as HTMLElement).style.left, width: (node as HTMLElement).style.width };
        }));
        assert.deepEqual(focusedBands, [
            { bg: "rgb(81, 162, 255)", opacity: "0.45", left: "5%", width: "10%" },
            { bg: "rgb(255, 137, 4)", opacity: "0.45", left: "0%", width: "4%" },
            { bg: "rgb(194, 122, 255)", opacity: "0.45", left: "85%", width: "10%" },
            { bg: "rgb(0, 211, 242)", opacity: "0.45", left: "95%", width: "5%" },
        ]);
        // Unfocus the scrubber onto transport: band opacity drops to 0.34.
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-bar-band").first().evaluate(node => getComputedStyle(node).opacity), "0.34");
        await remote(page, UP);
        // Chapter-0 tick at x=0 is omitted; Act 1 and Act 2 draw 3x21 ticks at 85% white.
        const idleTicks = await page.locator(".player-bar-tick").evaluateAll(nodes => nodes.map(node => {
            const style = getComputedStyle(node);
            return { width: style.width, height: style.height, bg: style.backgroundColor, left: (node as HTMLElement).style.left };
        }));
        assert.deepEqual(idleTicks, [
            { width: "3px", height: "21px", bg: "rgba(255, 255, 255, 0.85)", left: "calc(25% - 1px)" },
            { width: "3px", height: "21px", bg: "rgba(255, 255, 255, 0.85)", left: "calc(50% - 1px)" },
        ]);
        // Timeline scrub widens ticks to 4x26.
        await remote(page, ENTER);
        const scrubTick = await page.locator(".player-bar-tick").first().evaluate(node => {
            const style = getComputedStyle(node);
            return { width: style.width, height: style.height };
        });
        assert.deepEqual(scrubTick, { width: "4px", height: "26px" });
    } finally { await page.close(); }
});

test("Info panel measured placement and Up Down Menu focus", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openDetail(page, "info");
        assert.equal(await focused(page), "info");
        await remote(page, DOWN);
        assert.equal(await focused(page), "info");
        await remote(page, UP);
        assert.equal(await focused(page), "info");
        await page.clock.runFor(200);
        const rect = await readLive({ page, eventually: async (check, what) => { assert.ok(await check(), what); } }, () => {
            const r = document.querySelector(".player-menu")!.getBoundingClientRect();
            return { y: r.y, width: r.width, height: r.height };
        }, undefined, () => true, "settled Info panel");
        assert.deepEqual({ ...rect, height: Math.round(rect.height) }, { y: 60, width: 1100, height: 166 });
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-info");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "playback");
    } finally { await page.close(); }
});

for (const commit of ["debounce", "select", "timeline"] as const) test(`pending ${commit} seek holds labels and accumulates another tap`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "plan" });
        await remote(page, UP);
        if (commit === "timeline") await remote(page, ENTER);
        else await remote(page, RIGHT);
        await remote(page, RIGHT);
        if (commit === "debounce") await page.clock.runFor(350);
        else await remote(page, ENTER);
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await page.clock.runFor(1000);
        assert.equal(await page.locator(".player-time-elapsed").textContent(), commit === "timeline" ? "12:44" : "12:54");
        assert.equal(await page.locator(".player-time-remaining").textContent(), commit === "timeline" ? "−1:47:16" : "−1:47:06");
        assert.match(await page.locator(".player-ends").textContent() ?? "", /^Ends \d{1,2}:\d{2}\s?[AP]M$/);
        await remote(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), commit === "timeline" ? "774" : "784");
    } finally { await page.close(); }
});

test("Up Next is one page: nothing moves when the video ends, and the text and On Deck clear the corner video", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 13, overview: "A storm closes the harbor and the town waits. ".repeat(20), airDate: "2022-02-18", runtimeMinutes: 57 };
        const deck = [{ contentId: "movie:deck", fileId: "9", title: "Bright", startSeconds: 0 }];
        const boxes = (): Promise<Record<string, readonly number[]>> => page.evaluate(() => Object.fromEntries([".player-next-series", ".player-next-up .player-title", ".player-next-synopsis", '[data-focus="play-next"]', '[data-focus="keep-watching"]', '[data-focus="back"]', ".player-next-deck"].map(selector => {
            const box = document.querySelector(selector)!.getBoundingClientRect();
            return [selector, [box.left, box.top, box.right, box.bottom].map(Math.round)];
        })));
        await show(page, { ...playing(TRACKS), upNext: { next, deck, countdown: 9, countdownTotal: 10, status: "Up Next" } });
        await page.evaluate(() => document.fonts.ready);
        const during = await boxes();
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, deck, countdown: 9, offersKeepWatching: true });
        assert.deepEqual(await boxes(), during);
        for (const state of ["finalizing", "resolving"] as const) {
            await show(page, { phase: "completion", status: "upNext.headingEnded", state, retryable: false, next, deck, offersKeepWatching: true });
            // The countdown ring has gone, so only the buttons after it close up.
            const withoutLaterButtons = ({ '[data-focus="keep-watching"]': _keep, '[data-focus="back"]': _back, ...rest }: Record<string, readonly number[]>): Record<string, readonly number[]> => rest;
            assert.deepEqual(withoutLaterButtons(await boxes()), withoutLaterButtons(during), `${state} keeps the page`);
            assert.equal(await page.locator(".player-next-spinner").isHidden(), true, state);
        }
        for (const [selector, [left, top, right, bottom]] of Object.entries(during)) {
            assert.ok(bottom! - top! > 10, `${selector} is drawn: ${[left, top, right, bottom].join()}`);
            assert.ok(right! <= 1352 || left! >= 1832 || top! >= 358 || bottom! <= 88, `${selector} covers the video: ${[left, top, right, bottom].join()}`);
        }
        assert.ok(during[".player-next-deck"]![3]! <= 1080, `On Deck fits the page: ${during[".player-next-deck"]!.join()}`);
        await capture(page, "player-up-next-one-page");
    } finally { await page.close(); }
});

// PlayerView.metadata(for:) and CountdownRing (PlayerView.swift:1348-1395, :1777, silo-apple main f70e16a): the series line, the S·E code
// before the title, the synopsis, and the countdown as a ring of seconds left over the countdown's length beside Play Now (#697).
// #801: every Up Next text is Apple's tvOS point size times the SF Pro cap scale, at Apple's weight (silo-apple 449ba47 PlayerView.swift).
test("Up Next draws its text at its own sizes times the cap scale, in every state", async () => {
    const { page } = await open();
    try {
        /** [selector, points, weight, PlayerView.swift source]. */
        type Role = readonly [string, number, string, string];
        const check = async (state: string, roles: readonly Role[]): Promise<void> => {
            const off = await page.evaluate(list => {
                const cap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale"));
                const found: string[] = [];
                for (const [selector, points, weight] of list) {
                    const nodes = [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length > 0);
                    if (nodes.length === 0) { found.push(`${selector}: not shown`); continue; }
                    for (const node of nodes) {
                        const css = getComputedStyle(node);
                        const drawn = parseFloat(css.fontSize) / cap;
                        if (Math.abs(drawn - points) > 0.01 || css.fontWeight !== weight) found.push(`${selector}: ${drawn.toFixed(2)} pt ${css.fontWeight}, not ${points} pt ${weight}`);
                    }
                }
                return found;
            }, roles);
            assert.deepEqual(off, [], state);
        };
        const episode = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 13, overview: "A storm closes the harbor.", airDate: "2022-02-18", runtimeMinutes: 57 };
        await show(page, { ...playing(TRACKS), upNext: { next: episode, deck: [], countdown: 12, countdownTotal: 30, status: "Up Next" } });
        await check("an episode on the prompt", [
            [".player-next-series", 64, "700", "the show"],
            [".player-next-up .player-title.player-next-episode-title", 28, "600", "the episode line"],
            [".player-next-synopsis", 24, "400", "the synopsis"],
            ['.player-next-up [data-focus="play-next"]', 27, "600", "actions"],
            ['.player-next-up [data-focus="keep-watching"]', 27, "600", "actions"],
            ['.player-next-up [data-focus="back"]', 27, "600", "actions"],
            [".player-countdown-seconds", 24, "700", ":1790 CountdownRing, 24 bold rounded"],
        ]);
        // The overview keeps to the text column, three lines at most.
        assert.deepEqual(await page.locator(".player-next-synopsis").evaluate(node => { const css = getComputedStyle(node); return [css.opacity, css.maxWidth, css.webkitLineClamp]; }), ["1", "760px", "3"]);
        // A synopsis that wraps past three lines shows three.
        await show(page, { ...playing(TRACKS), upNext: { next: { ...episode, overview: "A storm closes the harbor and the town waits. ".repeat(20) }, deck: [], countdown: 12, countdownTotal: 30, status: "Up Next" } });
        const clamp = await page.locator(".player-next-synopsis").evaluate(node => ({ height: node.getBoundingClientRect().height, line: parseFloat(getComputedStyle(node).lineHeight), full: node.scrollHeight }));
        assert.ok(clamp.full > clamp.line * 3, `the text wraps past three lines (${clamp.full} px)`);
        assert.ok(clamp.height <= clamp.line * 3 + 0.5, `but shows at most three: ${clamp.height} px for ${clamp.line} px lines`);
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "movie:aladdin", fileId: "7", title: "Aladdin", startSeconds: 0 }, deck: [], countdown: undefined, status: "Up Next" } });
        await check("a title with no episode code", [[".player-next-up .player-title", 64, "700", "Up Next title, bold"]]);
        await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true } });
        await check("while the next item is looked up", [[".player-next-up .player-title", 64, "700", "Up Next title, bold"]]);
        await page.route("**/images/bright-still.svg", route => route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#ffffff"/></svg>' }));
        const brightDeck = [{ contentId: "movie:bright", fileId: "9", title: "Bright", startSeconds: 0, backdropUrl: "/images/bright-still.svg" }];
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck: brightDeck, episode: true, finishedBackdropUrl: "/images/bright-still.svg" });
        await check("with nothing to follow and On Deck", [
            [".player-next-up .player-title", 64, "700", "Up Next title, bold"],
            [".player-next-up .player-error-text", 24, "400", "Watch Party overview, regular"],
            [".player-next-deck .browse-section-title", 28, "600", "the row heading"],
            [".player-next-deck .browse-card-title", 23, "500", "the card title"],
        ]);
        const message = async (): Promise<{ color: string; opacity: string; maxWidth: string; contrast: number; backdrop: readonly [number, number, number] }> => {
            await page.locator(".player-next-card img").evaluate(node => {
                const img = node as HTMLImageElement;
                return img.complete ? undefined : new Promise<void>(done => {
                    img.addEventListener("load", () => done(), { once: true });
                    img.addEventListener("error", () => done(), { once: true });
                });
            });
            await page.clock.runFor(50);
            const box = await page.locator(".player-next-up .player-error-text").boundingBox();
            assert.ok(box !== null, "finished message box");
            const pixelPng = await page.screenshot({ clip: { x: Math.max(0, Math.round(box.x - 40)), y: Math.round(box.y + box.height / 2), width: 1, height: 1 } });
            return page.locator(".player-next-up .player-error-text").evaluate(async (node, pngBytes) => {
                const backdropNode = document.querySelector<HTMLElement>(".player-next-backdrop");
                if (backdropNode === null || backdropNode.hidden) throw new Error("Up Next backdrop must be rendered for the contrast check");
                const bitmap = await createImageBitmap(new Blob([new Uint8Array(pngBytes)], { type: "image/png" }));
                const canvas = document.createElement("canvas");
                canvas.width = 1;
                canvas.height = 1;
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(bitmap, 0, 0);
                bitmap.close();
                const [bgR = 0, bgG = 0, bgB = 0] = ctx.getImageData(0, 0, 1, 1).data;
                const css = getComputedStyle(node);
                const [r = 0, g = 0, b = 0, a = 1] = css.color.match(/[\d.]+/g)!.map(Number);
                const alpha = a * Number(css.opacity);
                const mix = (fg: number, bg: number): number => fg * alpha + bg * (1 - alpha);
                const linear = (channel: number): number => { const c = channel / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
                const luminance = (red: number, green: number, blue: number): number => 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
                const text = luminance(mix(r, bgR), mix(g, bgG), mix(b, bgB));
                const ground = luminance(bgR, bgG, bgB);
                const lighter = Math.max(text, ground);
                const darker = Math.min(text, ground);
                return { color: css.color, opacity: css.opacity, maxWidth: css.maxWidth, contrast: Math.round((lighter + 0.05) / (darker + 0.05) * 100) / 100, backdrop: [bgR, bgG, bgB] as const };
            }, [...pixelPng]);
        };
        const finished = await message();
        assert.deepEqual({ color: finished.color, opacity: finished.opacity, maxWidth: finished.maxWidth }, { color: "rgba(255, 255, 255, 0.78)", opacity: "1", maxWidth: "760px" }, "the finished message");
        assert.ok(finished.backdrop.some(channel => channel > 0), `bright still rendered through backdrop: ${JSON.stringify(finished.backdrop)}`);
        assert.ok(finished.contrast >= 4.5, `contrast ${finished.contrast}:1 over backdrop ${JSON.stringify(finished.backdrop)}`);
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "failed", retryable: true, next: undefined, deck: brightDeck });
        const failed = await message();
        assert.deepEqual([failed.color, failed.opacity], ["rgba(255, 255, 255, 0.78)", "1"], "a failed lookup's sentence is the same text, not error red");
        assert.ok(failed.contrast >= 4.5, `failed lookup contrast ${failed.contrast}:1 over backdrop ${JSON.stringify(failed.backdrop)}`);
    } finally { await page.close(); }
});

test("Up Next names the series and the episode code, shows the synopsis and counts down in a ring beside Play Now", async () => {
    const { page } = await open();
    try {
        await page.route("**/images/harbor-113.jpg", route => route.fulfill(picture));
        const episode = { contentId: "episode:s1e13", fileId: "43", title: "Harbor Lights chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 13, overview: "A storm closes the harbor.", backdropUrl: "/images/harbor-113.jpg" };
        const backdrop = (): Promise<{ image: string; filter: string; opacity: string; clip: string } | undefined> => page.evaluate(() => {
            const node = document.querySelector<HTMLElement>(".player-next-backdrop");
            if (node === null || node.hidden) return undefined;
            const css = getComputedStyle(node.querySelector(".player-next-backdrop-art")!);
            return { image: node.querySelector("img")?.src ?? "none", filter: css.filter, opacity: css.opacity, clip: getComputedStyle(node).clipPath };
        });
        const ring = (): Promise<{ label: string | null; seconds: string; filled: number; afterPlayNow: boolean }> => page.evaluate(() => {
            const node = document.querySelector<HTMLElement>(".player-countdown")!;
            const progress = node.querySelector<SVGCircleElement>(".player-countdown-progress")!;
            const length = Number(progress.getAttribute("stroke-dasharray"));
            return { label: node.getAttribute("aria-label"), seconds: node.querySelector(".player-countdown-seconds")!.textContent ?? "", filled: Math.round((1 - Number(progress.getAttribute("stroke-dashoffset")) / length) * 100) / 100, afterPlayNow: node.previousElementSibling?.getAttribute("data-focus") === "play-next" };
        });
        await show(page, { ...playing(TRACKS), upNext: { next: episode, deck: [], countdown: 12, countdownTotal: 30, status: "Up Next" } });
        assert.equal(await text(page, ".player-next-series"), "Harbor Lights");
        assert.equal(await text(page, ".player-next-up .player-title"), "S1:E13 · Harbor Lights chapter 1.3");
        assert.equal(await page.locator('[data-focus="play-next"]').innerText(), "Next Episode");
        assert.equal(await text(page, ".player-next-synopsis"), "A storm closes the harbor.");
        assert.deepEqual(await ring(), { label: "Playing next in 12 seconds", seconds: "12", filled: 0.4, afterPlayNow: true });
        assert.equal(await page.locator(".player-next-up .player-error-text").textContent(), "", "the ring replaces the countdown sentence");
        // The next still fills the page behind the scrim. The live video plays
        // under the page on a TV, so the layer leaves a hole over the preview while it plays.
        await page.locator('.player-next-backdrop-art img[src$="harbor-113.jpg"]').waitFor();
        const shown = await backdrop();
        assert.ok(shown !== undefined && shown.image.includes("/images/harbor-113.jpg"), `the next still is drawn behind the card: ${JSON.stringify(shown)}`);
        assert.equal(shown.filter, "none", "sharp");
        assert.ok(shown.clip.includes("evenodd") && shown.clip.includes("1352px 108px"), `with a hole over the preview: ${shown.clip}`);
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "movie:aladdin", fileId: "7", title: "Aladdin", startSeconds: 0 }, deck: [], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator(".player-next-series").isHidden(), true, "a movie has no series line");
        assert.equal(await text(page, ".player-next-up .player-title"), "Aladdin", "nor an episode code");
        assert.equal(await text(page, '[data-focus="play-next"]'), "Play Next Up");
        assert.equal(await page.locator(".player-countdown").isHidden(), true, "no countdown, no ring");
        assert.equal((await backdrop())?.image, "none", "no still, a plain background");
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next: episode, countdown: 9 });
        assert.deepEqual(await ring(), { label: "Playing next in 9 seconds", seconds: "9", filled: 0.9, afterPlayNow: true }, "after the end, the ring runs over Apple's 10 seconds");
        assert.equal((await backdrop())?.clip, "none", "after the end there is no video to leave room for");
    } finally { await page.close(); }
});

test("Up Next draws the show's logo over the episode line, keeps it through redraws, and falls back to the name", async () => {
    const { page } = await open();
    try {
        await page.route("**/logo.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="#fff"/></svg>' }));
        const episode = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 13, logoUrl: "/logo.svg" };
        const prompt = (countdown: number, next: typeof episode): PlaybackView => ({ ...playing(TRACKS), upNext: { next, deck: [], countdown, countdownTotal: 30, status: "Up Next" } });
        await show(page, prompt(12, episode));
        const logo = page.locator(".player-next-series > .player-next-logo");
        await logo.waitFor();
        assert.equal(await logo.getAttribute("alt"), "Harbor Lights");
        await logo.evaluate(node => { (node as HTMLElement).dataset.kept = "yes"; });
        await show(page, prompt(11, episode));
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next: episode, countdown: 9 });
        assert.equal(await logo.getAttribute("data-kept"), "yes", "a tick and the video's end keep the same image");
        await page.route("**/missing.svg", route => route.fulfill({ status: 404 }));
        await show(page, prompt(10, { ...episode, logoUrl: "/missing.svg" }));
        assert.equal(await text(page, ".player-next-series"), "Harbor Lights");
        assert.equal(await logo.count(), 0);
        await show(page, prompt(9, episode));
        await logo.waitFor();
        await page.evaluate(() => { window.player.titleArt = false; });
        await show(page, prompt(8, episode));
        assert.equal(await text(page, ".player-next-series"), "Harbor Lights", "a profile without title art sees the name");
        assert.equal(await logo.count(), 0);
    } finally { await page.close(); }
});

test("Up Next shows the series name when title art is disabled", async () => {
    const { page } = await open();
    try {
        await page.route("**/logo.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="#fff"/></svg>' }));
        const episode = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 13, logoUrl: "/logo.svg" };
        await page.evaluate(() => { window.player.titleArt = false; });
        await show(page, { ...playing(TRACKS), upNext: { next: episode, deck: [], countdown: undefined, status: "Up Next" } });
        assert.equal(await text(page, ".player-next-series"), "Harbor Lights");
        assert.equal(await page.locator(".player-next-logo").count(), 0);
    } finally { await page.close(); }
});

// PlayerView.metadata(for:): Apple heads every episode with its series; its numbers are never missing there (PlayerNextUpEpisode's
// seasonNumber and episodeNumber are Int), so an episode the TV knows without them keeps the series line and drops only the code.
test("an episode without season or episode numbers keeps its series line and drops only the code", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "episode:x", fileId: "9", title: "The Pilot", startSeconds: 0, episode: true, seriesTitle: "Harbor Lights" }, deck: [], countdown: undefined, status: "Up Next" } });
        assert.equal(await text(page, ".player-next-series"), "Harbor Lights");
        assert.equal(await page.locator(".player-next-up .player-title").textContent(), "The Pilot");
    } finally { await page.close(); }
});

test("Up Next keeps its backdrop until the latest selection loads", async () => {
    const { page } = await open();
    try {
        const shown = () => page.locator(".player-next-backdrop-art").evaluate(node => /party-(\w+)\.svg/.exec(node.querySelector("img")?.src ?? "")?.[1]);
        const choose = async (id: string) => {
            if (id === "old") {
                await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true } });
                assert.equal(await shown(), "first", "keep the picture during the next title lookup");
            }
            await show(page, { ...playing(TRACKS), upNext: {
                next: { contentId: "movie:" + id, fileId: "43", title: id, startSeconds: 0,
                    ...id !== "missing" && { backdropUrl: "/art/party-" + id + ".svg" } },
                deck: [], countdown: undefined, status: "Up Next",
            } });
        };
        await checkBackdrop(page, choose, shown);
    } finally { await page.close(); }
});

// A still the spoiler setting hides is not drawn behind the page either, even when On Deck has art to fall back to.
test("a spoiler-hidden next still leaves the page background empty, though On Deck has art", async () => {
    const { page } = await open();
    try {
        await page.route("**/images/*.jpg", route => route.fulfill(picture));
        const deckCard = { contentId: "movie:other", fileId: "5", title: "Other", startSeconds: 0, backdropUrl: "/images/other.jpg" };
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true, backdropUrl: "/images/spoiler.jpg", hideBackdrop: true }, deck: [deckCard], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator(".player-next-backdrop-art img").count(), 0);
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true, backdropUrl: "/images/spoiler.jpg", seriesBackdropUrl: "/images/show.jpg", hideBackdrop: true }, deck: [deckCard], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator('.player-next-backdrop-art img[src$="show.jpg"]').getAttribute("src"), "https://media.test/images/show.jpg", "the show's art is no spoiler");
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true, backdropUrl: "/images/still.jpg" }, finishedBackdropUrl: "/images/finished.jpg", deck: [deckCard], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator('.player-next-backdrop-art img[src$="finished.jpg"]').getAttribute("src"), "https://media.test/images/finished.jpg", "what was just watched stands in for the show's art before the still does");
    } finally { await page.close(); }
});

test("Up Next renders finished art when the next episode has no series art", async () => {
    const { page } = await open();
    try {
        await page.route("**/images/show.jpg", route => route.fulfill(picture));
        const episode = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights" };
        await show(page, {
            phase: "completion",
            status: "upNext.headingEnded",
            state: "ready",
            retryable: false,
            next: episode,
            deck: [],
            finishedBackdropUrl: "/images/show.jpg",
        });
        assert.equal(await page.locator('.player-next-backdrop-art img[src$="show.jpg"]').getAttribute("src"), "https://media.test/images/show.jpg");
    } finally { await page.close(); }
});

// PlayerView.actionRow on tvOS (:1397-1475, silo-apple main f70e16a): Play Now and the ring on the first row (56 apart), Keep Watching and
// Close on the second (20 apart), each button with its symbol: play.fill, rectangle.inset.filled, xmark. The error page keeps plain buttons.
test("Up Next puts its actions on one row, each button with its symbol, and Left and Right walk them", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 3 };
        await show(page, { ...playing(TRACKS), upNext: { next, deck: [], countdown: 12, countdownTotal: 30, status: "Up Next" } });
        const layout = await page.evaluate(() => {
            const top = (selector: string): number => Math.round(document.querySelector(selector)!.getBoundingClientRect().top + document.querySelector(selector)!.getBoundingClientRect().height / 2);
            const icon = (selector: string): boolean => document.querySelector(`${selector} svg`) !== null;
            return {
                row: ['[data-focus="play-next"]', ".player-countdown", '[data-focus="keep-watching"]', '[data-focus="back"]'].map(top),
                icons: [icon('[data-focus="play-next"]'), icon('[data-focus="keep-watching"]'), icon('[data-focus="back"]')],
                labels: ['[data-focus="play-next"]', '[data-focus="keep-watching"]', '[data-focus="back"]'].map(selector => document.querySelector(selector)!.textContent),
            };
        });
        assert.equal(new Set(layout.row).size, 1, `one row: ${layout.row.join()}`);
        assert.deepEqual(layout.icons, [true, true, true]);
        assert.deepEqual(layout.labels, ["Next episode", "Keep Watching", "Exit Playback"], "the symbols add no text");
        const walk = [await focused(page)];
        for (const key of [RIGHT, RIGHT, RIGHT, LEFT]) { await remote(page, key); walk.push(await focused(page)); }
        assert.deepEqual(walk, ["play-next", "keep-watching", "back", "back", "keep-watching"]);
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        assert.equal(await page.locator('[data-focus="back"] svg').count(), 1, "the error card's Go Back trades Exit Playback's symbol for chevron.backward");
        assert.equal(await text(page, '[data-focus="back"]'), "Go Back");
    } finally { await page.close(); }
});

// #809: Up Next button symbols use Apple's point sizes times --silo-sf-cap-scale and HStack gaps (silo-apple d315ef9c PlayerView.swift:1405-1470).
test("Up Next sizes each button symbol at Apple's points times the cap scale with its HStack gap (#809)", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 1, episodeNumber: 3 };
        const measure = (selector: string): Promise<{ width: number; height: number; gap: number; cap: number; stroke: string | null }> => page.evaluate(sel => {
            const cap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale"));
            const node = document.querySelector<HTMLElement>(`${sel} .player-button-symbol`)!;
            const rect = node.getBoundingClientRect();
            const css = getComputedStyle(node);
            const stroked = node.querySelector("svg [stroke]");
            return { width: rect.width, height: rect.height, gap: parseFloat(css.marginInlineEnd), cap, stroke: stroked?.getAttribute("stroke-width") ?? null };
        }, selector);
        const assertBox = (label: string, got: { width: number; height: number; gap: number; cap: number }, points: number, gap: number): void => {
            const expected = points * got.cap;
            assert.ok(Math.abs(got.width - expected) < 0.1, `${label} width ${got.width} != ${expected}`);
            assert.ok(Math.abs(got.height - expected) < 0.1, `${label} height ${got.height} != ${expected}`);
            assert.equal(got.gap, gap, `${label} gap`);
        };
        await show(page, { ...playing(TRACKS), upNext: { next, deck: [], countdown: 12, countdownTotal: 30, status: "Up Next" } });
        assertBox("Play Now (prompt)", await measure('[data-focus="play-next"]'), 32, 18);
        const keepBox = await measure('[data-focus="keep-watching"]');
        assertBox("Keep Watching", keepBox, 25, 16);
        assert.equal(keepBox.stroke, "2.2", "Keep Watching uses semibold stroke");
        const closeBox = await measure('[data-focus="back"]');
        assertBox("Close (prompt)", closeBox, 24, 16);
        assert.equal(closeBox.stroke, "2.2", "Close uses semibold stroke");
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, autoNext: true, countdown: 9 });
        assertBox("Play Now (finished)", await measure('[data-focus="play-next"]'), 32, 18);
        assertBox("Close (finished)", await measure('[data-focus="back"]'), 24, 16);
        // Symbols outside Up Next that use the base .player-button-symbol class keep the 26x26 / 16px default.
        const fallback = await page.evaluate(() => {
            const probe = document.createElement("span");
            probe.className = "player-button-symbol";
            document.body.appendChild(probe);
            const rect = probe.getBoundingClientRect();
            const gap = parseFloat(getComputedStyle(probe).marginInlineEnd);
            probe.remove();
            return { width: rect.width, height: rect.height, gap };
        });
        assert.deepEqual(fallback, { width: 26, height: 26, gap: 16 });
    } finally { await page.close(); }
});

// During a shuffle Stop shuffling has a line of its own between the actions and On Deck (#807). The page has no Auto-play toggle.
test("Up Next shows Stop shuffling during a shuffle only, and wires remote focus and command (#807)", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "movie:2", fileId: "43", title: "Random Pick", startSeconds: 0 };
        const card = { contentId: "movie:other", fileId: "9", title: "Other", startSeconds: 0 };
        const stop = page.locator('[data-focus="stop-shuffling"]');
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, deck: [card], autoNext: true, countdown: 9 });
        assert.equal(await stop.isHidden(), true, "hidden outside a shuffle");
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "ready", retryable: false, next, deck: [card], shuffle: true, autoNext: true, countdown: 9 });
        assert.equal(await stop.isHidden(), false, "shown during a shuffle");
        assert.equal(await stop.innerText(), "Stop shuffling");
        assert.equal(await page.getByText(/Auto-play/i).count(), 0, "no Auto-play text on the page");
        const layout = await page.evaluate(() => {
            const cap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale"));
            const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
            const css = getComputedStyle(document.querySelector('[data-focus="stop-shuffling"]')!);
            const button = box('[data-focus="stop-shuffling"]');
            return {
                left: Math.round(button.left + parseFloat(css.paddingLeft)), ordered: box('[data-focus="back"]').bottom <= button.top && button.bottom <= box(".player-next-deck").top,
                size: Math.round(parseFloat(css.fontSize) / cap * 100) / 100, weight: css.fontWeight,
            };
        });
        assert.deepEqual(layout, { left: 88, ordered: true, size: 19, weight: "600" });
        await remote(page, DOWN);
        assert.equal(await focused(page), "stop-shuffling");
        await remote(page, UP);
        assert.equal(await focused(page), "play-next");
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "deck:movie:other");
        await remote(page, UP);
        assert.equal(await focused(page), "stop-shuffling");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["stopShuffling"]);
    } finally { await page.close(); }
});

// PlayerView's PlayerNextUpScreen(onClose: dismissPlayer) (silo-apple fc86b201, b4da090b PlayerView.swift:136-139): Exit Playback always leaves
// the player; Keep Watching is its own button, and the remote's Back (tvOS Menu, onExitCommand) still keeps watching.
test("Up Next's Exit Playback leaves the player, while the remote's Back keeps watching", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        await show(page, { ...playing(TRACKS), upNext: { next, deck: [next], countdown: 20, status: "Up Next" } });
        await page.locator('[data-focus="back"]').focus();
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["back"]);
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, countdown: 9, autoNext: true });
        await page.locator('[data-focus="back"]').focus();
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["back", "back"]);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back", "back", "keepWatching"]);
    } finally { await page.close(); }
});

// silo-apple fc86b201: PlayerViewModel.nextUpOffersKeepWatching.
test("the finished card offers Keep Watching beside Exit Playback after an early end, and the remote moves between them (#1021)", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        const finished: PlaybackView = { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next };
        await show(page, finished);
        assert.equal(await page.locator('[data-focus="keep-watching"]').isVisible(), false, "a natural end offers Exit Playback alone");
        await show(page, { ...finished, offersKeepWatching: true });
        assert.equal(await page.locator('[data-focus="keep-watching"]').isVisible(), true);
        assert.equal(await focused(page), "play-next");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "keep-watching");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await remote(page, LEFT);
        assert.equal(await focused(page), "keep-watching");
        await remote(page, ENTER);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["keepWatching", "keepWatching"]);
    } finally { await page.close(); }
});

test("an early end prefers a late play action until the viewer moves focus (#1360)", async () => {
    const { page } = await open();
    try {
        const resolving: PlaybackView = { phase: "completion", status: "upNext.headingEnded", state: "resolving", retryable: false, next: undefined, offersKeepWatching: true };
        const next = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        await show(page, resolving);
        await show(page, { ...resolving, state: "ready", next });
        assert.equal(await focused(page), "play-next");
        await show(page, playing(TRACKS));
        await show(page, resolving);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await show(page, { ...resolving, state: "ready", next });
        assert.equal(await focused(page), "back");
        await show(page, playing(TRACKS));
        const failed: PlaybackView = { ...resolving, state: "failed", retryable: true };
        await show(page, failed);
        assert.equal(await focused(page), "settings-retry");
        await show(page, playing(TRACKS));
        await show(page, resolving);
        assert.equal(await focused(page), "keep-watching");
        await show(page, failed);
        assert.equal(await focused(page), "keep-watching", "a late Retry leaves focus on Keep Watching");
        await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck: [next], countdown: undefined, status: "On Deck" } });
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "finalizing", retryable: false, next: undefined, deck: [next] });
        await show(page, { ...resolving, state: "ready", deck: [next] });
        assert.equal(await focused(page), "keep-watching", "an existing On Deck row survives the stop");
    } finally { await page.close(); }
});

test("finished-card countdown has no Cancel autoplay button, and keeps Play Now", async () => {
    const { page } = await open();
    const next = { contentId: "next", fileId: "43", title: "Next Episode", startSeconds: 0, episode: true as const };
    const view: PlaybackView = { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, autoNext: true, countdown: 10 };
    try {
        await show(page, view);
        assert.equal(await page.locator('[data-focus="cancel-autoplay"]').count(), 0, "Apple TV has no Cancel autoplay button");
        assert.equal(await page.locator('[data-focus="play-next"]').innerText(), "Next Episode");
        assert.equal(await page.locator(".player-countdown").getAttribute("aria-label"), "Playing next in 10 seconds", "the ring speaks Apple's upNext.playingNextIn");
        assert.equal(await page.locator('[data-focus="back"]').innerText(), "Exit Playback", "Apple's upNext.close");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await show(page, { ...view, countdown: 9 });
        assert.equal(await focused(page), "back");
        await remote(page, LEFT);
        assert.equal(await focused(page), "play-next");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext"]);
        await show(page, { ...playing(TRACKS), upNext: { next, deck: [], countdown: 20, status: "Up Next" } });
        assert.equal(await page.locator('[data-focus="cancel-autoplay"]').count(), 0);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "keep-watching");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
    } finally { await page.close(); }
});

test("Up Next cancels an armed scrub hold before it can pause behind the panel", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await holdKey(page, RIGHT);
        const candidate = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        await show(page, { ...playing(TRACKS), upNext: { next: candidate, deck: [], countdown: 30, status: "Up Next" } });
        await page.clock.runFor(2000);
        assert.deepEqual(await commands(page), []);
        assert.equal(await focused(page), "play-next");
    } finally { await page.close(); }
});

test("Up Next ends a timeline scrub and hides its preview as it appears, and the preview does not return when Up Next is dismissed", async () => {
    // silo-apple 0e17c3e3 (PlayerView.onChange(of: showNextUpScreen) hides the timeline preview at once).
    const { page } = await open();
    try {
        const view = { ...playing(TRACKS), positionSeconds: 600, durationSeconds: 7200 };
        await show(page, view);
        await remote(page, UP);
        await remote(page, ENTER);
        await remote(page, RIGHT);
        await page.clock.runFor(500);
        // The card itself waits for a thumbnail sheet; its clock is set while a preview is up and cleared with it.
        const previewClock = (): Promise<string> => page.locator(".player-thumbnail-time").evaluate(node => node.textContent ?? "");
        const barPreview = (): Promise<boolean> => page.locator(".player-bar").evaluate(node => node.classList.contains("player-bar-preview"));
        assert.equal(await barPreview(), true, "the timeline scrub is on");
        assert.notEqual(await previewClock(), "", "the preview is up");
        const candidate = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        // Entering the timeline scrub paused playback; ending it for Up Next sends nothing more and seeks nowhere.
        const sent = await commands(page);
        await show(page, { ...view, upNext: { next: candidate, deck: [], countdown: 30, status: "Up Next" } });
        assert.equal(await previewClock(), "", "the preview went with Up Next");
        assert.deepEqual(await commands(page), sent, "ending the scrub seeks nowhere");
        // Up Next is dismissed: the controls come back on the playhead, not on the old preview.
        await show(page, view);
        await page.clock.runFor(500);
        assert.equal(await barPreview(), false, "the scrub does not return");
        assert.equal(await previewClock(), "", "the preview does not return");
    } finally { await page.close(); }
});

test("Up Next hides a seek preview moved with Left or Right the moment it appears", async () => {
    const { page } = await open();
    try {
        const view = { ...playing(TRACKS), positionSeconds: 600, durationSeconds: 7200 };
        await show(page, view);
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.runFor(300);
        // The card itself waits for a thumbnail sheet; its clock is set while a preview is up and cleared with it.
        const previewClock = (): Promise<string> => page.locator(".player-thumbnail-time").evaluate(node => node.textContent ?? "");
        assert.notEqual(await previewClock(), "", "the seek preview is up");
        const candidate = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        await show(page, { ...view, upNext: { next: candidate, deck: [], countdown: 30, status: "Up Next" } });
        assert.equal(await previewClock(), "", "the seek preview goes with Up Next");
        await page.clock.runFor(2000);
        assert.deepEqual(await commands(page), [], "the pending seek is dropped, not committed");
        await show(page, view);
        await page.clock.runFor(500);
        assert.equal(await previewClock(), "", "the seek preview does not return");
    } finally { await page.close(); }
});

test("On Deck captions its cards as Home does, with a progress bar on a started one", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const };
        const inProgress = { contentId: "movie:half", fileId: "50", title: "Quarter Watched", year: 2005, startSeconds: 900, durationSeconds: 3600, watch: { played: false, positionSeconds: 900 } };
        const unstarted = { contentId: "movie:fresh", fileId: "51", title: "Fresh Movie", startSeconds: 0, durationSeconds: 3600, watch: { played: false } };
        const episode = { contentId: "episode:s3e1", fileId: "52", title: "The Eagle's Nest", startSeconds: 0, episode: true as const, seriesTitle: "Harbor Lights", seasonNumber: 3, episodeNumber: 1 };
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next, deck: [inProgress, unstarted, episode], autoNext: true, countdown: 9 });
        const captions = await page.locator(".player-next-card").evaluateAll(cards => cards.map(card => [...card.querySelectorAll(".browse-card-title, .browse-card-subtitle")].map(line => line.textContent)));
        assert.deepEqual(captions, [["Quarter Watched", "2005"], ["Fresh Movie"], ["Harbor Lights", "S03E01 · The Eagle's Nest"]]);
        assert.equal(await page.locator(".player-next-deck .browse-section-title").innerText(), "On Deck");
        const artBox = await page.locator('[data-focus="deck:movie:half"] .browse-art').boundingBox();
        assert.ok(artBox !== null && Math.abs(artBox.width - 300) < 0.5 && Math.abs(artBox.height - 168) < 0.5, `thumbnail art box: ${JSON.stringify(artBox)}`);
        assert.equal(await page.locator('[data-focus="deck:movie:half"] .skyline-progress .skyline-progress-fill').count(), 1, "in-progress card shows progress bar");
        assert.equal(await page.locator('[data-focus="deck:movie:half"] .skyline-progress-fill').evaluate(node => (node as HTMLElement).style.width), "25%");
        assert.equal(await page.locator('[data-focus="deck:movie:fresh"] .skyline-progress').count(), 0, "unstarted card hides progress bar");
    } finally { await page.close(); }
});

test("On Deck resolves relative artwork against the connected server", async () => {
    const { page } = await open();
    try {
        await page.route("**/api/v2/images/backdrop", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' }));
        const candidate = { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true as const, backdropUrl: "/api/v2/images/backdrop" };
        await show(page, { ...playing(TRACKS), upNext: { next: candidate, deck: [candidate], countdown: 30, status: "Up Next" } });
        assert.equal(await page.locator(".player-next-card img").getAttribute("src"), "https://media.test/api/v2/images/backdrop");
    } finally { await page.close(); }
});

test("On Deck blurs an unwatched episode still and leaves other artwork sharp", async () => {
    const { page } = await open();
    try {
        await page.route("**/api/v2/images/**", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' }));
        const still = { contentId: "still", fileId: "43", title: "Secret", startSeconds: 0, episode: true as const, backdropUrl: "/api/v2/images/still", hideBackdrop: true as const };
        const series = { contentId: "series-art", fileId: "44", title: "Key art", startSeconds: 0, episode: true as const, backdropUrl: "/api/v2/images/series" };
        await show(page, { ...playing(TRACKS), upNext: { next: still, deck: [still, series], countdown: undefined, status: "Up Next" } });
        assert.equal(await page.locator(".player-next-card .browse-art.episode-spoiler-blur .browse-art-image").count(), 1);
        assert.match(await page.locator(".player-next-card .browse-art.episode-spoiler-blur .browse-art-image").evaluate(node => getComputedStyle(node).filter), /blur\(24px\)/);
        assert.equal(await page.locator(".player-next-card .browse-art:not(.episode-spoiler-blur) .browse-art-image").count(), 1);
    } finally { await page.close(); }
});

for (const complete of [false, true]) {
    test(`On Deck preserves the focused content when later candidates arrive (${complete ? "EOF" : "pre-end"})`, async () => {
        const { page } = await open();
        const first = { contentId: "first", fileId: "43", title: "First", startSeconds: 0, episode: true as const };
        const second = { ...first, contentId: "second", title: "Second" };
        const view = (deck: readonly typeof first[]): PlaybackView => complete
            ? { phase: "completion", status: "upNext.heading", state: "ready", retryable: false, next: first, deck }
            : { ...playing(TRACKS), upNext: { next: first, deck, countdown: 30, status: "Up Next" } };
        try {
            await show(page, view([first]));
            for (let i = 0; i < 3 && await focused(page) !== "deck:first"; i++) await remote(page, DOWN);
            assert.equal(await focused(page), "deck:first");
            await show(page, view([{ ...first, fileId: "updated" }, second]));
            assert.equal(await focused(page), "deck:first");
            await remote(page, ENTER);
            assert.deepEqual(await commands(page), ["playNext first updated"]);
        } finally { await page.close(); }
    });
}

// Up and Down move between rows; on the last row there is none below, so Down leaves focus where it is (#721 review).
test("Down on the last Up Next row keeps focus where it is, on a later On Deck card or on Close", async () => {
    const { page } = await open();
    try {
        const next = { contentId: "episode:s1e13", fileId: "43", title: "Chapter 1.3", startSeconds: 0, episode: true as const };
        const deck = [0, 1, 2].map(index => ({ contentId: `deck-${index}`, fileId: `f${index}`, title: `Deck ${index}`, startSeconds: 0 }));
        await show(page, { ...playing(TRACKS), upNext: { next, deck, countdown: undefined, status: "Up Next" } });
        await page.locator('[data-focus="deck:deck-1"]').focus();
        await remote(page, DOWN);
        assert.equal(await focused(page), "deck:deck-1", "the second On Deck card keeps focus");
        await show(page, { ...playing(TRACKS), upNext: { next, deck: [], countdown: undefined, status: "Up Next" } });
        await page.locator('[data-focus="back"]').focus();
        await remote(page, DOWN);
        assert.equal(await focused(page), "back", "with no On Deck, Close is on the last row and keeps focus");
    } finally { await page.close(); }
});

test("Up Next captures remote input, preserves focus and exposes Keep Watching and On Deck", async () => {
    const { page } = await open();
    const candidate = { contentId: "next", fileId: "43", title: "Next episode", overview: "The next chapter.", startSeconds: 0, episode: true as const };
    const cards = Array.from({ length: 12 }, (_, index) => ({ ...candidate, contentId: `deck-${index}`, title: `Title ${index}` }));
    const view: PlaybackView = { ...playing(TRACKS), upNext: { next: candidate, deck: cards, countdown: 30, status: "Up Next" } };
    try {
        await show(page, view);
        assert.equal(await focused(page), "play-next");
        assert.equal(await page.locator(".player-next-synopsis").innerText(), "The next chapter.");
        assert.equal(await page.locator(".player-next-card").count(), 12);
        await remote(page, 19);
        await remote(page, 415);
        await remote(page, 10252);
        await remote(page, 412);
        await remote(page, 417);
        assert.deepEqual(await commands(page), ["setPaused true", "setPaused false", "playNext", "seekBy -10", "seekBy 10"]);
        await page.evaluate(() => { window.player.commands.length = 0; });
        await remote(page, RIGHT);
        assert.equal(await focused(page), "keep-watching");
        await show(page, view);
        assert.equal(await focused(page), "keep-watching");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["keepWatching"]);
        // Down from the actions enters On Deck (#721).
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await remote(page, DOWN);
        assert.equal(await focused(page), "deck:deck-0");
        await remote(page, RIGHT);
        await show(page, { ...playing(TRACKS), upNext: { next: candidate, deck: cards.map(card => ({ ...card, fileId: "new-file" })), countdown: 20, status: "Up Next" } });
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["keepWatching", "playNext deck-1 new-file"]);
        await remote(page, BACK);
        assert.equal((await commands(page)).at(-1), "keepWatching");
        // Physical Play/Pause during completion Up Next also plays next immediately (PlayerView.swift:507).
        await page.evaluate(() => { window.player.commands.length = 0; });
        await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next: candidate, deck: cards });
        await remote(page, 10252);
        assert.deepEqual(await commands(page), ["playNext"]);
    } finally { await page.close(); }
});

// TVPlayerInfoHUD sleep timer row and picker (silo-apple 8b41df2e): Off, 5-60 min, 2 hours; the row counts down while the timer runs.
test("Sleep Timer row opens its picker, sends the choice, and counts down", async () => {
    const { page } = await open();
    try {
        const hud = { chapters: [], chapterState: "ready" as const, overview: "", stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
        await show(page, { ...playing(TRACKS), hud });
        await openTransport(page, "playback");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-aspect");
        await remote(page, DOWN);
        for (let step = 0; step < 4 && await focused(page) !== "video-sleep"; step++) await remote(page, DOWN);
        assert.equal(await focused(page), "video-sleep");
        assert.equal(await text(page, '[data-focus="video-sleep"]'), "Sleep Timer\nOff");
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-quality .player-menu-picker-title"), "Sleep Timer");
        assert.equal(await focused(page), "subtitle-picker:0", "the picker opens on Off");
        assert.deepEqual(await page.locator(".player-menu-picker-options [data-focus]").allInnerTexts(), ["Off", "5 min", "15 min", "30 min", "45 min", "1 hour", "2 hours"]);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-picker:15");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["setSleepTimer 15"]);
        assert.equal(await focused(page), "playback");
        assert.equal(await menuShown(page), false);
        await show(page, { ...playing(TRACKS), hud: { ...hud, sleepTimer: 899 } });
        await remote(page, ENTER);
        await stepTo(page, DOWN, "video-sleep");
        assert.equal(await text(page, '[data-focus="video-sleep"]'), "Sleep Timer\n14:59");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-picker:15", "the picker opens on the running choice");
        await remote(page, UP);
        await remote(page, UP);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["setSleepTimer 15", "setSleepTimer 0"]);
    } finally { await page.close(); }
});

// PlayerView finishedContent (silo-apple 199deab1): the card names what finished instead of offering it as Up Next.
test("the finished card names the finished title, and Down reaches the first card", async () => {
    const { page } = await open();
    const deck = [{ contentId: "movie:bright", fileId: "9", title: "Bright", startSeconds: 0 }, { contentId: "movie:dark", fileId: "10", title: "Dark", startSeconds: 0 }];
    try {
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck, finishedTitle: "The Movie" });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "You've finished The Movie");
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "Pick something to watch next from On Deck.");
        assert.equal(await page.locator(".player-next-card").count(), 2);
        assert.equal(await focused(page), "back", "nothing to play next, so focus starts on Exit Playback");
        await remote(page, DOWN);
        assert.equal(await focused(page), "deck:movie:bright");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext movie:bright 9"]);
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck: [], finishedTitle: "The Movie" });
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "", "a finished movie with no On Deck gets no message");
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck, finishedTitle: "Harbor Lights", episode: true });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "You've finished Harbor Lights");
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "No next episode is available. Pick something from On Deck instead.");
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck: [], finishedTitle: "Harbor Lights", episode: true });
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "No next episode is available.");
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "failed", retryable: true, next: undefined, deck });
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "Couldn't load the next episode. Pick something from On Deck, or go back.");
        await show(page, { phase: "completion", status: "upNext.headingFinished", state: "ready", retryable: false, next: undefined, deck });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "End of playback", "an early end names nothing");
        await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck, countdown: undefined, status: "More To Watch" } });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "Almost finished", "before the credits nothing is finished yet");
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "Pick something to watch next from On Deck.");
        await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck: [], countdown: undefined, status: "Finished", shuffle: true } });
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "Nothing else in this shuffle can play.");
        await show(page, { ...playing(TRACKS), upNext: { next: undefined, deck, countdown: undefined, status: "Finished", finishedTitle: "The Movie" } });
        assert.equal(await page.locator(".player-next-up .player-title").innerText(), "You've finished The Movie", "in the credits the prompt names it");
        assert.equal(await page.locator(".player-next-up .player-error-text").innerText(), "Pick something to watch next from On Deck.");
    } finally { await page.close(); }
});

test("Subtitles stays hidden without tracks or actionable sources like Apple TV", async () => {
    const { page } = await open();
    try {
        await show(page, playing(NO_TRACKS));
        assert.deepEqual(await page.locator(".player-transport-label:not([hidden])").allTextContents(), ["Pause", "Playback"]);
        await openTransport(page, "playback");
        assert.deepEqual(await page.locator(".player-menu-playback-details .player-setting-label").allTextContents(), ["Info"]);
    } finally { await page.close(); }
});

test("an open subtitle search stays up when its button goes, then closes onto Play/Pause", async () => {
    const { page } = await open();
    const view = (phase: "closed" | "languages", offered: boolean): PlaybackView => playing({ ...NO_TRACKS, subtitleTools: {
        search: { offered, unavailableReason: "", phase, suggested: [{ code: "en", label: "English" }], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
        overlay: false,
    } });
    try {
        await show(page, view("closed", true));
        await openTransport(page, "subtitles");
        await show(page, view("languages", false));
        assert.equal(await page.locator('[data-focus="subtitles"]').isVisible(), false);
        assert.equal(await page.locator(".player-subtitle-dialog-host").isVisible(), true, "the dialog stays");
        assert.equal(await page.locator(".player-subtitle-dialog-host :focus").count(), 1);
        await show(page, view("closed", false));
        assert.equal(await page.locator(".player-hud").isVisible(), false, "the menu closes with the dialog");
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("Up Next captions stay inside the video preview and restore their full size", async () => {
    const { page } = await open();
    try {
        const view = { ...playing(TRACKS), captions: { text: "Dialogue", appearance: DEFAULT_APPEARANCE } };
        const full = async () => page.locator(".player-captions span").boundingBox();
        await show(page, view);
        const original = await full();
        await show(page, { ...view, upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next" } });
        const preview = await full();
        assert.ok(original !== null && preview !== null);
        assert.ok(preview.x >= 1352 && preview.x + preview.width <= 1832);
        assert.ok(preview.y >= 88 && preview.y + preview.height <= 358);
        assert.ok(Math.abs(preview.height / original.height - 480 / 1920) < 0.01);
        await show(page, view);
        assert.deepEqual(await full(), original);
    } finally { await page.close(); }
});

test("sans-serif captions use the bundled semibold face and leave other families unchanged", async () => {
    const { page } = await open();
    try {
        const face = (): Promise<{ family: string; weight: string }> => page.locator(".player-captions span").evaluate(node => {
            const style = getComputedStyle(node);
            return { family: style.fontFamily.replaceAll('"', ""), weight: style.fontWeight };
        });
        const showFace = async (fontFamily: string): Promise<{ family: string; weight: string }> => {
            await show(page, { ...playing(TRACKS), captions: { text: "Dialogue", appearance: { ...DEFAULT_APPEARANCE, fontFamily } } });
            return face();
        };
        assert.deepEqual(await showFace("sans-serif"), { family: "Inter, sans-serif", weight: "600" });
        assert.deepEqual(await showFace("serif"), { family: "serif, sans-serif", weight: "600" });
        assert.deepEqual(await showFace("monospace"), { family: "monospace, sans-serif", weight: "600" });
        assert.deepEqual(await showFace("Avenir Next"), { family: "Avenir Next, sans-serif", weight: "400" });
    } finally { await page.close(); }
});

// #789: Apple draws cues at its tvOS 1080-line ladder (SubtitleAppearance.swift:38-45), SF semibold for the generic families
// (AetherSubtitleOverlay.swift:571-590). The bundled Inter stands in for SF, so sans-serif takes the cap scale; Samsung's serif and
// monospace faces and a named family draw at raw points.
test("caption sizes follow Apple's tvOS ladder, with the cap scale only for the bundled sans-serif (#789)", async () => {
    const { page } = await open();
    try {
        const cap = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale")));
        const ladder = { small: 43, medium: 51, large: 58, xlarge: 74, xxlarge: 88 } as const;
        for (const family of ["sans-serif", "serif", "monospace", "Avenir Next"]) {
            for (const [size, points] of Object.entries(ladder) as [keyof typeof ladder, number][]) {
                await show(page, { ...playing(TRACKS), captions: { text: "Size", appearance: { ...DEFAULT_APPEARANCE, fontSize: size, fontFamily: family } } });
                const drawn = await page.locator(".player-captions span").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
                const expected = family === "sans-serif" ? points * cap : points;
                assert.ok(Math.abs(drawn - expected) < 0.01, `${family} ${size}: ${drawn} px, not ${expected}`);
            }
        }
    } finally { await page.close(); }
});

test("brightness dims both caption lines, their boxes and outlines without changing opacity", async () => {
    const { page } = await open();
    try {
        const appearance = { ...DEFAULT_APPEARANCE, textOpacity: 80, textOutline: true, textOutlineColor: "#6080a0", backgroundColor: "#204080" };
        const draw = (brightness: number) => show(page, { ...playing(TRACKS), captions: { text: "Hello", secondaryText: "Bonjour", appearance, brightness } });
        const colors = () => page.locator(".player-captions span, .player-captions-secondary span").evaluateAll(nodes => nodes.map(node => {
            const style = getComputedStyle(node);
            return [style.color, style.backgroundColor, style.textShadow.match(/rgb\([^)]+\)/)?.[0], style.opacity];
        }));
        await draw(50);
        assert.deepEqual(await colors(), Array(2).fill(["rgba(128, 128, 128, 0.8)", "rgba(16, 32, 64, 0.75)", "rgb(48, 64, 80)", "1"]));
        await draw(100);
        assert.deepEqual(await colors(), Array(2).fill(["rgba(255, 255, 255, 0.8)", "rgba(32, 64, 128, 0.75)", "rgb(96, 128, 160)", "1"]));
    } finally { await page.close(); }
});

test("captions apply profile styles, stay safe text and clear during recovery", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), captions: { text: '<img src=x onerror="alert(1)">', appearance: { ...DEFAULT_APPEARANCE, fontSize: "xxlarge", fontColor: "#00ff00", position: "top", backgroundOpacity: 50 } } });
        const layer = page.locator(".player-captions");
        assert.equal(await layer.innerText(), '<img src=x onerror="alert(1)">');
        assert.equal(await layer.locator("img").count(), 0);
        // Apple's XX-Large, 88 pt, times the cap scale for the bundled sans-serif (#789).
        assert.equal(await layer.locator("span").evaluate(element => getComputedStyle(element).fontSize), "85.228px");
        assert.equal(await layer.locator("span").evaluate(element => getComputedStyle(element).color), "rgb(0, 255, 0)");
        assert.ok(await layer.evaluate(node => node.getBoundingClientRect().top > document.querySelector(".player-footer")!.getBoundingClientRect().bottom));
        await show(page, { phase: "loading", title: "Movie", detail: "reconnecting" });
        assert.equal(await layer.isVisible(), false);
    } finally { await page.close(); }
});

test("the caption layer reports its load state, cue count and clock reading", async () => {
    const { page } = await open();
    try {
        const read = (): Promise<Record<string, string | undefined>> => page.locator(".player-captions").evaluate(node => ({ ...(node as HTMLElement).dataset }));
        await show(page, { ...playing(TRACKS), captions: { text: "", appearance: DEFAULT_APPEARANCE, status: "ready", cueCount: 1161, instant: 304.34 } });
        assert.deepEqual(await read(), { state: "ready", cues: "1161", at: "304.3" });
        await show(page, { ...playing(TRACKS), captions: undefined });
        assert.deepEqual(await read(), { state: "suppressed", cues: "0", at: "" });
    } finally { await page.close(); }
});

test("a subtitle that could not load says so over the video until it loads", async () => {
    const { page } = await open();
    try {
        const status = page.locator(".player-caption-status");
        await show(page, { ...playing(TRACKS), captions: { text: "", appearance: DEFAULT_APPEARANCE, status: "loading" } });
        assert.equal(await status.isVisible(), false, "loading stays quiet, as on Apple TV");
        await show(page, { ...playing(TRACKS), captions: { text: "", appearance: DEFAULT_APPEARANCE, status: "failed" } });
        assert.equal(await status.innerText(), "Subtitle data couldn’t be loaded. Turn subtitles off and on to retry.");
        // ASSSubtitleLayer.status: .callout (tvOS 31/38 Medium), white on black 0.8, padding 12, radius 8, centred 10% above the bottom.
        const style = await status.evaluate(node => {
            const computed = getComputedStyle(node);
            const box = node.getBoundingClientRect();
            return { size: computed.fontSize, weight: computed.fontWeight, color: computed.color, background: computed.backgroundColor, padding: computed.padding, radius: computed.borderRadius, centre: Math.round(box.top + box.height / 2), middle: Math.round(box.left + box.width / 2) };
        });
        assert.deepEqual(style, { size: capped(31), weight: "500", color: "rgb(255, 255, 255)", background: "rgba(0, 0, 0, 0.8)", padding: "12px", radius: "8px", centre: 972, middle: 960 });
        await show(page, { ...playing(TRACKS), captions: { text: "Hello", appearance: DEFAULT_APPEARANCE, status: "ready", cueCount: 1 } });
        assert.equal(await status.isVisible(), false);
        await show(page, { phase: "loading", title: "Movie", detail: "reconnecting" });
        assert.equal(await status.isVisible(), false);
    } finally { await page.close(); }
});

test("captions paint above the overlay gradient but below its controls and the menu", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), captions: { text: "Hello", appearance: DEFAULT_APPEARANCE } });
        // Hit-testing skips pointer-events: none, so the layer opts in for this probe only.
        const stack = (): Promise<string[]> => page.evaluate(() => {
            const layer = document.querySelector<HTMLElement>(".player-captions");
            if (layer === null) throw new Error("no caption layer");
            layer.style.pointerEvents = "auto";
            const box = layer.querySelector("span")?.getBoundingClientRect();
            if (box === undefined) throw new Error("no caption text");
            const hits = document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            layer.style.pointerEvents = "";
            return hits.map(element => element.className);
        });
        const order = await stack();
        const at = (names: readonly string[], name: string): number => names.findIndex(className => className.split(" ").includes(name));
        assert.equal(at(order, "player-transport"), -1);
        assert.ok(await page.locator(".player-captions").evaluate(node =>
            node.getBoundingClientRect().bottom < document.querySelector(".player-bar-track")!.getBoundingClientRect().top));
        assert.ok(at(order, "player-overlay") !== -1 && at(order, "player-captions") < at(order, "player-overlay"), order.join(" > "));
        await openDetail(page, "info");
        const menu = await page.evaluate(() => {
            const panel = document.querySelector(".player-menu");
            if (panel === null) throw new Error("no panel");
            const box = panel.getBoundingClientRect();
            return document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2).map(element => element.className);
        });
        assert.ok(at(menu, "player-menu") !== -1 && (at(menu, "player-captions") === -1 || at(menu, "player-menu") < at(menu, "player-captions")), menu.join(" > "));
    } finally { await page.close(); }
});

test("the Subtitles picker lists Off and tracks only, without an extra series-save row (#780)", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, ENTER);
        const ids = await page.locator(".player-menu-column-tracks [data-focus]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
        assert.deepEqual(ids, ["subtitles-off", ...TRACKS.subtitles.map(track => track.id)]);
    } finally { await page.close(); }
});

const AI_VIEW: NonNullable<TrackView["ai"]> = { available: { translate: true, transcribe: true }, languages: ["fr", "de"], preferred: "fr", quota: { limited: true, remaining: 3, period: "month", used: 2, limit: 5 }, busy: false, message: "", results: [], phase: "idle", kind: undefined, progress: undefined, held: false };
const AI_MENU: NonNullable<TrackView["aiMenu"]> = {
    menu: {
        detected: undefined,
        suggested: [{ code: "fr", label: "French", hint: "subtitleSearch.preferred", disabled: false }],
        other: [{ code: "de", label: "German", hint: undefined, disabled: false }, { code: "es", label: "Spanish", hint: undefined, disabled: true }],
    },
    quota: "2 of 5 used / month",
    quotaExhausted: false,
};
const aiTracks = (ai: Partial<NonNullable<TrackView["ai"]>> = {}, menu: NonNullable<TrackView["aiMenu"]> = AI_MENU): TrackView => ({ ...TRACKS, ai: { ...AI_VIEW, ...ai }, aiMenu: menu });

test("an AI failure before acceptance keeps the job dialog available", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await remote(page, ENTER);
        await show(page, playing(aiTracks({ busy: true, phase: "busy", kind: "translate" })));
        await show(page, playing(aiTracks({ phase: "failed", message: "Provider unavailable" })));
        assert.equal(await focused(page), "ai-dismiss");
        assert.match(await text(page, ".player-ai-menu"), /Provider unavailable/);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "startSubtitleAI fr"]);
    } finally { await page.close(); }
});

test("starting an AI subtitle job closes the HUD and returns focus to Subtitles", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await remote(page, ENTER);
        await show(page, playing(aiTracks({ busy: true, phase: "busy", kind: "translate", message: "Starting AI subtitles…" })));
        assert.equal(await focused(page), "ai-cancel", "the request can still fail before the server accepts it");
        await show(page, playing(aiTracks({ busy: true, phase: "busy", kind: "translate", progress: { percent: 0, message: "" }, message: "Generating AI subtitles…" })));
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "subtitles");
        assert.equal(await page.locator(".player-ai-menu").count(), 0);
        assert.equal(await text(page, ".player-status"), "Generating AI subtitles…");
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "startSubtitleAI fr"]);
    } finally { await page.close(); }
});

// SubtitleTranslateMenu (silo-apple main): AI Subtitles… is one row; the menu offers languages and the controller picks the method.
test("AI Subtitles… opens a language menu with Apple's headings and hints, and a language starts one job without stopping playback", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks({ results: [{ id: "opaque-result", label: "AI-translated · FR" }] })));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        assert.equal(await focused(page), "ai-menu");
        assert.equal(await page.locator('[data-focus="ai-menu"] .player-setting-label').textContent(), "AI Subtitles…");
        await remote(page, ENTER);
        assert.equal(await focused(page), "ai-language:fr", "focus starts on the first language you can use");
        const dialogBox = await page.locator(".player-subtitle-dialog.player-ai-menu").boundingBox();
        assert.ok(dialogBox !== null && Math.abs(dialogBox.width - 1280) <= 1 && Math.abs(dialogBox.height - 800) <= 1, JSON.stringify(dialogBox));
        assert.equal(await page.locator(".player-hud").evaluate(node => node.classList.contains("player-hud-covered") && (node as HTMLElement).inert), true, "HUD stays mounted but hidden/inert behind the dialog");
        assert.equal(await text(page, ".player-ai-title"), "AI Subtitles");
        assert.equal(await text(page, ".player-ai-subtitle"), "Choose a language. Auger translates existing subtitles or transcribes the audio.");
        assert.equal(await page.locator('[data-focus="ai-language-back"]').count(), 0, "no focusable Back row inside TVSubtitleDialog");
        assert.equal(await text(page, ".player-subtitle-dialog-back-text"), "Back to Subtitles");
        const headings = await page.evaluate(() => Array.from(document.querySelectorAll(".player-ai-menu .player-menu-heading")).map(node => node.textContent));
        assert.deepEqual(headings, ["SUGGESTED LANGUAGES", "ALL LANGUAGES"]);
        const rows = await page.evaluate(() => Array.from(document.querySelectorAll(".player-ai-menu [data-focus^='ai-language:']")).map(row => [row.getAttribute("data-focus"), row.querySelector(".player-setting-label")?.textContent, row.querySelector(".player-choice-detail")?.textContent ?? null, row.getAttribute("aria-disabled"), row.querySelectorAll(".player-setting-chevron").length]));
        assert.deepEqual(rows, [["ai-language:fr", "French", "Preferred", "false", 1], ["ai-language:de", "German", null, "false", 1], ["ai-language:es", "Spanish", null, "true", 1]]);
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "ai-language:es");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "startSubtitleAI fr"], "opening the menu tells the controller, and a disabled row dispatches nothing");
    } finally { await page.close(); }
});

test("the AI menu shows the transcription quota and, when it is used up, why a language is dimmed", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-ai-quota"), "2 of 5 used / month");
        assert.equal(await page.locator(".player-ai-quota-note").count(), 0);
        const exhausted = { ...AI_MENU, quota: "Transcription limit reached", quotaExhausted: true };
        await show(page, playing(aiTracks({}, exhausted)));
        assert.equal(await text(page, ".player-ai-quota"), "Transcription limit reached");
        assert.equal(await page.locator(".player-ai-quota").evaluate(node => getComputedStyle(node).color), "rgb(255, 193, 7)");
        assert.equal(await text(page, ".player-ai-quota-note"), "You've used all your transcription credits for this period. Translating an existing subtitle track still works.");
        await show(page, playing(aiTracks({}, { ...AI_MENU, quota: undefined })));
        assert.equal(await page.locator(".player-ai-quota").count(), 0, "no line when no language relies on transcription");
    } finally { await page.close(); }
});

test("the Spoken language row leads the suggestions when the spoken language is unknown", async () => {
    const { page } = await open();
    try {
        const menu = { ...AI_MENU, menu: { ...AI_MENU.menu, detected: { code: "ai-detected-spoken-language", label: "Spoken language", hint: "player.aiTranslate.detectedFromAudio" as const, disabled: false } } };
        await show(page, playing(aiTracks({}, menu)));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        const first = await page.locator(".player-ai-menu [data-focus^='ai-language:']").first().evaluate(row => [row.getAttribute("data-focus"), row.querySelector(".player-choice-detail")?.textContent]);
        assert.deepEqual(first, ["ai-language:ai-detected-spoken-language", "Detected from the audio"]);
        assert.equal(await focused(page), "ai-language:ai-detected-spoken-language", "focus starts on the Spoken language row");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "startSubtitleAI ai-detected-spoken-language"]);
    } finally { await page.close(); }
});

test("a running AI job shows its title, progress and message with Cancel, and the menu returns to the tracks when it finishes", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await show(page, playing(aiTracks({ busy: true, phase: "busy", kind: "transcribe_translate", progress: { percent: 40, message: "Listening to the audio" } })));
        assert.equal(await text(page, ".player-ai-subtitle"), "Preparing your subtitles");
        assert.equal(await text(page, ".player-ai-job"), "Transcribing & translating…");
        assert.equal(await page.locator(".player-ai-progress").getAttribute("aria-valuenow"), "40");
        // SubtitleTranslateMenu.progressPanel: a linear ProgressView, drawn like the sync bar (8 px, white over a 20% white track).
        const bar = await page.evaluate(() => {
            const track = document.querySelector(".player-ai-track")!;
            const fill = document.querySelector(".player-ai-fill")!;
            const box = track.getBoundingClientRect();
            return { height: box.height, width: box.width, filled: fill.getBoundingClientRect().width / box.width, track: getComputedStyle(track).backgroundColor, fill: getComputedStyle(fill).backgroundColor };
        });
        assert.equal(bar.height, 8);
        assert.ok(bar.width > 200, `the bar spans the panel, not ${bar.width} px`);
        assert.ok(Math.abs(bar.filled - 0.4) < 0.01, `the bar is 40% full, not ${bar.filled}`);
        assert.deepEqual([bar.track, bar.fill], ["rgba(255, 255, 255, 0.2)", "rgba(255, 255, 255, 0.85)"]);
        assert.equal(await text(page, ".player-ai-progress-message"), "Listening to the audio");
        assert.equal(await page.locator(".player-ai-menu [data-focus^='ai-language:']").count(), 0, "no language rows while a job runs");
        assert.equal(await focused(page), "ai-cancel", "focus moves to Cancel when the languages go");
        for (const [kind, title] of [["transcribe", "Transcribing audio…"], ["translate", "Translating subtitles…"]] as const) {
            await show(page, playing(aiTracks({ busy: true, phase: "busy", kind, progress: { percent: 0, message: "" } })));
            assert.equal(await text(page, ".player-ai-job"), title);
        }
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "subtitleAIAction cancel"]);
        await show(page, playing(aiTracks({ phase: "completed", results: [{ id: "opaque-result", label: "AI-translated · FR" }] })));
        assert.equal(await page.locator(".player-ai-menu").count(), 0, "the menu closes when the job finishes");
        assert.equal(await focused(page), "ai-menu", "focus returns to the AI Subtitles… row");
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "subtitleAIAction cancel", "subtitleAIAction dismiss"], "the finished job is dismissed so reopening shows languages");
    } finally { await page.close(); }
});

test("a failed AI job says so with Dismiss, and a held request adds Discard held request", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await show(page, playing(aiTracks({ phase: "failed", message: "Provider could not decode the source track." })));
        assert.equal(await text(page, ".player-ai-subtitle"), "AI subtitles could not finish");
        assert.equal(await text(page, ".player-ai-failure"), "Provider could not decode the source track.");
        assert.equal(await page.locator('[data-focus="ai-discard"]').count(), 0);
        assert.equal(await focused(page), "ai-dismiss");
        await remote(page, ENTER);
        // SubtitleTranslateMenu.progressPanel: Dismiss is onDismiss, which closes the menu; acknowledgeFailure runs as it goes.
        assert.equal(await page.locator(".player-ai-menu").count(), 0, "Dismiss leaves the panel");
        assert.equal(await focused(page), "ai-menu", "focus returns to the AI Subtitles… row");
        // A held request keeps its failure: reopening shows it again, now with Discard.
        await show(page, playing(aiTracks({ phase: "failed", message: "AI subtitles could not start: unavailable. Playback continues.", held: true })));
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-ai-failure"), "AI subtitles could not start: unavailable. Playback continues.");
        assert.equal(await page.locator('[data-focus="ai-discard"] .player-choice-label').textContent(), "Discard held request");
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-ai-menu").count(), 0, "Dismiss leaves a held failure too");
        await remote(page, ENTER);
        await page.locator('[data-focus="ai-discard"]').focus();
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "subtitleAIAction dismiss", "subtitleAIAction open", "subtitleAIAction dismiss", "subtitleAIAction open", "subtitleAIAction discard"]);
    } finally { await page.close(); }
});

test("Cancel, Dismiss and Discard act while a track change is pending, as Apple's job panel is not disabled by one", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        const changing = (ai: Partial<NonNullable<TrackView["ai"]>>): TrackView => ({ ...aiTracks(ai), change: { state: "changing" } });
        await show(page, playing(changing({ busy: true, phase: "busy", kind: "translate", progress: { percent: 10, message: "" } })));
        assert.equal(await focused(page), "ai-cancel");
        await remote(page, ENTER);
        await show(page, playing(changing({ phase: "failed", message: "Provider could not decode the source track.", held: true })));
        await page.locator('[data-focus="ai-discard"]').focus();
        await remote(page, ENTER);
        await show(page, playing(changing({ phase: "failed", message: "Provider could not decode the source track." })));
        assert.equal(await focused(page), "ai-dismiss");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["subtitleAIAction open", "subtitleAIAction cancel", "subtitleAIAction discard", "subtitleAIAction dismiss"]);
    } finally { await page.close(); }
});

test("Back leaves the AI menu for the AI Subtitles… row, and no AI row shows without anything to run", async () => {
    const { page } = await open();
    try {
        await show(page, playing(aiTracks()));
        await openTransport(page, "subtitles");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-ai-menu").count(), 0);
        assert.equal(await focused(page), "ai-menu");
        assert.equal(await page.locator(".player-menu").isVisible(), true, "Back closed only the menu");
        await show(page, playing({ ...TRACKS, ai: { ...AI_VIEW } }));
        assert.equal(await page.locator('[data-focus="ai-menu"]').count(), 0, "the server offers it but nothing here can run");
    } finally { await page.close(); }
});
const text = (page: Page, selector: string): Promise<string> => page.locator(selector).innerText();
// PlayerViewModel.connectionLostMessage (silo-apple b54fefb1): Apple's give-up after a lost connection, drawn on two lines.
const CONNECTION_LOST = "Connection lost\nAuger couldn't reconnect to the server. Check your connection, then try again to continue where you left off.";

const INTRO = { kind: "intro" as const, startSeconds: 20, endSeconds: 60 };
const RECAP = { kind: "recap" as const, startSeconds: 0, endSeconds: 15 };
const CREDITS = { kind: "credits" as const, startSeconds: 7000, endSeconds: 7200 };
const inMarker = (skipMarker: SkipMarker, positionSeconds: number): Extract<PlaybackView, { phase: "playing" | "paused" }> => ({ ...playing(TRACKS), positionSeconds, skipMarker });
const pill = (page: Page): Promise<string | null> => page.locator(".player-skip:not([hidden])").isVisible().then(visible => visible ? page.locator(".player-skip-label").innerText() : null);
const metrics = (page: Page): Promise<{ width: number; height: number; right: number; bottom: number; background: string; font: string }> => page.locator(".player-skip").evaluate(node => {
    const box = (node as HTMLElement).offsetParent?.getBoundingClientRect() ?? new DOMRect();
    const style = getComputedStyle(node);
    return { width: (node as HTMLElement).offsetWidth, height: (node as HTMLElement).offsetHeight, right: box.right - ((node as HTMLElement).offsetLeft + (node as HTMLElement).offsetWidth), bottom: box.bottom - ((node as HTMLElement).offsetTop + (node as HTMLElement).offsetHeight), background: style.backgroundColor, font: `${style.fontSize}/${style.fontWeight}` };
});

test("the skip pill says what Apple TV says for an intro, a recap and credits, with no icon", async () => {
    const { page, logs } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await pill(page), "Skip Intro");
        assert.equal(await page.locator(".player-skip").getAttribute("aria-label"), "Skip Intro");
        assert.equal(await page.locator(".player-skip svg").count(), 0);
        await show(page, inMarker(RECAP, 5));
        assert.equal(await pill(page), "Skip Recap");
        assert.equal(await page.locator(".player-skip svg").count(), 0, "Apple TV draws no icon on any skip pill");
        await show(page, inMarker(CREDITS, 7010));
        assert.equal(await pill(page), "Skip Credits");
        assert.equal(await page.locator(".player-skip svg").count(), 0);
        await show(page, playing(TRACKS));
        assert.equal(await pill(page), null);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("a Select pressed on a disabled Skip stays inert once it enables, and a changed skip prompt cancels a held press", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await focused(page), "skip");
        await page.evaluate(() => document.activeElement?.setAttribute("aria-disabled", "true"));
        await keyEvent(page, "keydown", ENTER);
        await page.evaluate(() => document.activeElement?.removeAttribute("aria-disabled"));
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "a press made on a disabled Skip runs nothing");
        await keyEvent(page, "keydown", ENTER);
        await show(page, inMarker(CREDITS, 7010));
        assert.equal(await pill(page), "Skip Credits");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "Skip Intro held into Skip Credits runs neither");
    } finally { await page.close(); }
});

test("the Skip Intro offer lasts ten seconds, returns untimed when controls open, and comes back timed after leaving it", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await page.clock.runFor(9900);
        await show(page, inMarker(INTRO, 34.9));
        assert.equal(await pill(page), "Skip Intro");
        assert.equal(await page.locator(".player-skip-track").isVisible(), true);
        await page.clock.runFor(100);
        assert.equal(await pill(page), null, "the timer alone takes it down while controls are hidden");
        await show(page, inMarker(INTRO, 40));
        assert.equal(await pill(page), null, "timing out does not re-offer on the spot");
        // Opening controls inside the timed-out intro brings it back untimed without stealing focus.
        await remote(page, DOWN);
        assert.equal(await pill(page), "Skip Intro");
        assert.equal(await page.locator(".player-skip-track").isVisible(), false, "untimed pill draws no fill");
        assert.equal(await focused(page), "pause", "untimed pill does not take focus");
        await remote(page, BACK);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "Back hides controls instead of dismissing untimed pill");
        assert.equal(await pill(page), null, "untimed pill hides with controls");
        await show(page, playing(TRACKS));
        await show(page, inMarker(INTRO, 21));
        assert.equal(await pill(page), "Skip Intro", "re-entering the intro offers it with a full ten-second timer");
        assert.equal(await page.locator(".player-skip-track").isVisible(), true);
        await page.clock.runFor(9900);
        assert.equal(await pill(page), "Skip Intro");
    } finally { await page.close(); }
});

test("the Skip Intro timer waits for playback, freezes on pause and rides out a short stall", async () => {
    const { page } = await open();
    try {
        const paused: PlaybackView = { ...inMarker(INTRO, 25), phase: "paused" };
        await show(page, paused);
        await page.clock.runFor(12000);
        assert.equal(await pill(page), null, "nothing is offered while the player is not playing");
        await show(page, inMarker(INTRO, 25));
        await page.clock.runFor(3000);
        await show(page, { ...inMarker(INTRO, 28), phase: "paused" });
        await page.clock.runFor(20000);
        assert.equal(await pill(page), "Skip Intro", "a pause freezes the timer");
        await show(page, inMarker(INTRO, 28));
        await page.clock.runFor(6900);
        assert.equal(await pill(page), "Skip Intro");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null, "seven seconds were left");
        await show(page, playing(TRACKS));
        await show(page, inMarker(INTRO, 21));
        await page.clock.runFor(1000);
        await show(page, { ...inMarker(INTRO, 22), buffering: true });
        await page.clock.runFor(1000);
        await show(page, inMarker(INTRO, 22));
        await page.clock.runFor(7900);
        assert.equal(await pill(page), "Skip Intro", "a stall shorter than 1.5 s leaves the deadline where it was");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null);
        await show(page, playing(TRACKS));
        await show(page, inMarker(INTRO, 21));
        await page.clock.runFor(1000);
        await show(page, { ...inMarker(INTRO, 22), buffering: true });
        await page.clock.runFor(8000);
        assert.equal(await pill(page), "Skip Intro", "a longer stall freezes the timer at what it had left");
        await show(page, inMarker(INTRO, 22));
        await page.clock.runFor(8900);
        assert.equal(await pill(page), "Skip Intro");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null);
    } finally { await page.close(); }
});

test("Skip Recap and Skip Credits run the ten-second timer with fill, return untimed with controls, and go when the window ends", async () => {
    const { page } = await open();
    try {
        for (const [marker, label, inside, outside] of [[RECAP, "Skip Recap", 5, 15], [CREDITS, "Skip Credits", 7010, 7200]] as const) {
            await show(page, inMarker(marker, inside));
            assert.equal(await pill(page), label);
            assert.equal(await page.locator(".player-skip-track").isVisible(), true, "Skip Recap and Skip Credits draw the ten-second fill");
            await page.clock.runFor(9900);
            await show(page, inMarker(marker, inside + 1));
            assert.equal(await pill(page), label);
            await page.clock.runFor(100);
            assert.equal(await pill(page), null, "timed out after ten seconds while controls are hidden");
            await remote(page, DOWN);
            assert.equal(await pill(page), label, "returns untimed when controls open");
            assert.equal(await page.locator(".player-skip-track").isVisible(), false, "untimed pill has no fill");
            assert.equal(await focused(page), "pause");
            await show(page, playing({ ...TRACKS }));
            await show(page, { ...playing(TRACKS), positionSeconds: outside });
            assert.equal(await pill(page), null);
        }
        await show(page, { phase: "loading", title: "The Movie" });
        assert.equal(await pill(page), null, "never while loading");
    } finally { await page.close(); }
});

test("Select on Skip Intro seeks to the end of the intro and the intro is not offered again", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await focused(page), "skip");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 60"]);
        await show(page, inMarker(INTRO, 26));
        assert.equal(await pill(page), null, "a decided intro stays decided after scrubbing back into it");
        assert.equal(await focused(page), "pause");
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 60", "setPaused true"]);
    } finally { await page.close(); }
});

test("Back takes the Skip Intro pill down without moving playback, and the next Back behaves normally", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await remote(page, BACK);
        assert.equal(await pill(page), null);
        assert.deepEqual(await commands(page), []);
        await show(page, inMarker(INTRO, 26));
        assert.equal(await pill(page), null, "Back decided the intro");
        assert.equal(await focused(page), "pause");
        // The controls are up while playing, so the next Back takes them down (silo-apple 449ba476, PlayerView.swift:469-470) and the one after leaves.
        await remote(page, BACK);
        assert.deepEqual(await commands(page), []);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["back"]);
    } finally { await page.close(); }
});

test("after an automatic skip the pill reads Intro skipped over Watch Intro and Select returns to the intro start", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 });
        assert.equal(await pill(page), "Watch Intro");
        assert.equal(await text(page, ".player-skip-caption"), "Intro skipped");
        assert.equal(await page.locator(".player-skip").getAttribute("aria-label"), "Intro skipped. Watch Intro");
        assert.equal(await focused(page), "skip");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 20"]);
        await show(page, { ...playing(TRACKS), positionSeconds: 21 });
        assert.equal(await pill(page), null);
        await show(page, { ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 21 });
        await remote(page, BACK);
        assert.equal(await pill(page), null, "Back dismisses the undo without seeking");
        assert.deepEqual(await commands(page), ["seekToSeconds 20"]);
    } finally { await page.close(); }
});

test("the Intro skipped caption sits outside the pill, so the focused pill's scale leaves it alone", async () => {
    const { page } = await open();
    try {
        await page.addStyleTag({ content: ".player-skip, .player-skip-caption { transition: none !important; }" });
        await show(page, { ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 });
        assert.equal(await page.locator(".player-skip .player-skip-caption").count(), 0);
        const gap = (): Promise<{ gap: number; right: number; scale: string }> => page.evaluate(() => {
            const pillNode = document.querySelector<HTMLElement>(".player-skip")!;
            const captionNode = document.querySelector<HTMLElement>(".player-skip-caption")!;
            const caption = captionNode.getBoundingClientRect();
            return { gap: pillNode.offsetTop - caption.bottom, right: 1920 - caption.right, scale: getComputedStyle(captionNode).transform };
        });
        // Apple: VStack spacing 10 above the pill, trailing padding 24 inside the 80 px safe-area margin (104 px).
        assert.deepEqual(await gap(), { gap: 10, right: 104, scale: "none" });
        await page.clock.runFor(11000);
        await show(page, { ...playing(TRACKS), positionSeconds: 62, undoSkipSeconds: 21 });
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-lit")), true);
        assert.deepEqual(await gap(), { gap: 10, right: 104, scale: "none" });
        await remote(page, BACK);
        assert.equal(await pill(page), null);
        assert.equal(await page.locator(".player-skip-caption").isVisible(), false, "the caption goes with the pill");
    } finally { await page.close(); }
});

test("the Watch Intro pill draws the creeping fill and restarts it from empty for each undo window", async () => {
    const { page } = await open();
    try {
        const elapsed = (): Promise<number> => page.locator(".player-skip-fill").evaluate(node => Number(node.getAnimations()[0]?.currentTime ?? -1));
        await show(page, { ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 });
        assert.equal(await page.locator(".player-skip-track").isVisible(), true, "Apple draws PlayerPillProgress for the undo pill too");
        await page.locator(".player-skip-fill").evaluate(node => { node.getAnimations()[0]!.currentTime = 3000; });
        assert.ok(await elapsed() >= 3000, "the fill is running");
        await show(page, { ...playing(TRACKS), positionSeconds: 62, undoSkipSeconds: 20 });
        assert.ok(await elapsed() >= 3000, "a redraw inside the same window does not restart the fill");
        await show(page, { ...playing(TRACKS), positionSeconds: 70 });
        await show(page, { ...playing(TRACKS), positionSeconds: 71, undoSkipSeconds: 21 });
        assert.ok(await elapsed() < 1000, "a new window starts from empty");
    } finally { await page.close(); }
});

test("the Watch Intro pill runs Skip Intro's timer: ten seconds, frozen by a pause, a short stall rides out", async () => {
    const { page } = await open();
    try {
        const undo = (seconds: number, extra: Partial<Extract<PlaybackView, { phase: "playing" | "paused" }>> = {}): Extract<PlaybackView, { phase: "playing" | "paused" }> => ({ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: seconds, ...extra });
        // The fill's own progress, which counts the negative delay the restart seeds it with.
        const elapsed = (): Promise<number> => page.locator(".player-skip-fill").evaluate(node => (node.getAnimations()[0]?.effect?.getComputedTiming().progress ?? -1) * 10000);
        await show(page, undo(20));
        await page.clock.runFor(3000);
        await show(page, { ...undo(20), phase: "paused" });
        await page.clock.runFor(20000);
        assert.equal(await pill(page), "Watch Intro", "a pause freezes the window");
        assert.equal(await page.locator(".player-skip-fill").evaluate(node => node.getAnimations()[0]?.playState), "paused", "and the fill with it");
        const frozen = await elapsed();
        assert.ok(frozen >= 2900 && frozen <= 3100, `the fill stops where the timer stopped, was ${frozen}`);
        await show(page, undo(20));
        await page.clock.runFor(6900);
        assert.equal(await pill(page), "Watch Intro");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null, "seven seconds were left");
        await remote(page, DOWN);
        assert.equal(await pill(page), null, "Watch Intro never returns untimed after expiry");
        await show(page, { ...undo(20), positionSeconds: 62 });
        assert.equal(await pill(page), null, "the controller still holds the offer, but the window is over");
        await show(page, undo(21));
        await page.clock.runFor(1000);
        await show(page, undo(21, { buffering: true }));
        await page.clock.runFor(1000);
        await show(page, undo(21));
        await page.clock.runFor(7900);
        assert.equal(await pill(page), "Watch Intro", "a stall shorter than 1.5 s leaves the deadline where it was");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null);
        await show(page, undo(22));
        await page.clock.runFor(1000);
        await show(page, undo(22, { buffering: true }));
        await page.clock.runFor(8000);
        assert.equal(await pill(page), "Watch Intro", "a longer stall freezes the window at what it had left");
    } finally { await page.close(); }
});

test("a Watch Intro window that ran out or was dismissed does not return after a loading view", async () => {
    const { page } = await open();
    try {
        const undo = (seconds: number): PlaybackView => ({ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: seconds });
        await show(page, undo(20));
        await page.clock.runFor(10000);
        assert.equal(await pill(page), null);
        // A re-anchoring seek or a replan shows loading without detail; the controller still holds the offer afterwards.
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, undo(20));
        assert.equal(await pill(page), null, "the timed-out window stays decided");
        await show(page, undo(21));
        await remote(page, BACK);
        assert.equal(await pill(page), null);
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, undo(21));
        assert.equal(await pill(page), null, "so does a dismissed one");
    } finally { await page.close(); }
});

test("the next part of a Shuffle pick offers Skip Intro again at the same offset after the last part's was dismissed", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await pill(page), "Skip Intro");
        await remote(page, BACK);
        assert.equal(await pill(page), null);
        await show(page, { phase: "loading", title: "The Movie", nextPart: true });
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, inMarker(INTRO, 25));
        assert.equal(await pill(page), "Skip Intro");
    } finally { await page.close(); }
});

test("a loading view freezes the Skip Intro and Watch Intro timers instead of running them down", async () => {
    const { page } = await open();
    try {
        for (const [view, label] of [[inMarker(INTRO, 25), "Skip Intro"], [{ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 } as PlaybackView, "Watch Intro"]] as const) {
            await show(page, view);
            await page.clock.runFor(1000);
            await show(page, { phase: "loading", title: "The Movie" });
            await page.clock.runFor(20000);
            await show(page, view);
            assert.equal(await pill(page), label, "a long reconnect does not use up the offer");
            await page.clock.runFor(8900);
            assert.equal(await pill(page), label);
            await page.clock.runFor(100);
            assert.equal(await pill(page), null, "the nine seconds it had left");
            await show(page, playing(TRACKS));
        }
    } finally { await page.close(); }
});

test("a loading view shorter than the grace leaves the Skip Intro fill and expiry where the timer stands", async () => {
    const { page } = await open();
    try {
        const progress = (): Promise<number> => page.locator(".player-skip-fill").evaluate(node => node.getAnimations()[0]?.effect?.getComputedTiming().progress ?? -1);
        for (const [view, label] of [[inMarker(INTRO, 25), "Skip Intro"], [{ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 } as PlaybackView, "Watch Intro"]] as const) {
            await show(page, view);
            await page.clock.runFor(3000);
            await show(page, { phase: "loading", title: "The Movie" });
            await page.clock.runFor(1000);
            await show(page, view);
            assert.equal(await pill(page), label);
            const drawn = await progress();
            assert.ok(drawn >= 0.35 && drawn <= 0.5, `the fill shows the four elapsed seconds of ten, not a restart (${drawn})`);
            // CSS animations run on real time, so the fill's start offset is what pins it to the fake-clock timer: 4 s in, 6 s to go.
            assert.equal(await page.locator(".player-skip-fill").evaluate(node => (node as HTMLElement).style.animationDelay), "-4000ms");
            await page.clock.runFor(5900);
            assert.equal(await pill(page), label, "still up at 9.9 s");
            await page.clock.runFor(100);
            assert.equal(await pill(page), null, "gone at 10 s in total");
            await show(page, playing(TRACKS));
        }
    } finally { await page.close(); }
});

test("Apple keeps Skip Intro, Skip Recap, Skip Credits and Watch Intro hidden and disabled while a menu owns focus", async () => {
    const { page } = await open();
    try {
        await page.addStyleTag({ content: ".player-skip, .player-skip-caption { transition: none !important; }" });
        const undo: PlaybackView = { ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 };
        for (const [view, label] of [[inMarker(INTRO, 25), "Skip Intro"], [inMarker(RECAP, 5), "Skip Recap"], [inMarker(CREDITS, 7010), "Skip Credits"], [undo, "Watch Intro"]] as const) {
            await show(page, view);
            assert.equal(await page.locator(".player-skip").isDisabled(), false, `${label} is an ordinary button with the transport up`);
            await openTransport(page, "playback");
            assert.equal(await page.locator(".player-hud").isVisible(), true);
            assert.equal(await pill(page), null, label);
            assert.equal(await page.locator(".player-skip-caption").isVisible(), false);
            assert.equal(await page.locator(".player-skip").isDisabled(), true);
            assert.equal(await page.evaluate(() => window.player.skipPillShown), false);
            for (const key of [UP, DOWN, LEFT, RIGHT]) {
                await remote(page, key);
                assert.notEqual(await focused(page), "skip", "the panel keeps the D-pad");
                assert.equal(await page.evaluate(() => document.activeElement !== document.body && document.querySelector(".player-hud")!.contains(document.activeElement)), true, "focus stays in the panel");
            }
            await remote(page, BACK);
            assert.equal(await page.locator(".player-hud").isVisible(), false);
            assert.equal(await pill(page), label);
            assert.equal(await page.locator(".player-skip").isDisabled(), false);
            assert.equal((await metrics(page)).bottom, 138);
            await show(page, playing(TRACKS));
        }
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("an invisible Skip change cannot cancel Select on a menu row", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await openTransport(page, "audio");
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:audio:1");
        await keyEvent(page, "keydown", ENTER);
        await show(page, playing(TRACKS));
        assert.equal(await focused(page), "file:42:audio:1");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), ["selectAudio file:42:audio:1"]);
        assert.equal(await focused(page), "audio");
    } finally { await page.close(); }
});

test("the Skip Intro timer keeps running while the options panel is open, then returns untimed with controls", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await openTransport(page, "playback");
        await page.clock.runFor(9900);
        assert.equal(await pill(page), null);
        await remote(page, BACK);
        assert.equal(await pill(page), "Skip Intro", "still timed after 9.9 seconds in the menu");
        assert.equal(await page.locator(".player-skip-track").isVisible(), true);
        await remote(page, ENTER);
        await page.clock.runFor(100);
        await remote(page, BACK);
        assert.equal(await pill(page), "Skip Intro", "after 10 s the menu closes to open controls, so the untimed pill returns");
        assert.equal(await page.locator(".player-skip-track").isVisible(), false, "no countdown fill once expired");
        assert.equal(await focused(page), "playback", "untimed pill leaves focus on the menu opener");
        await remote(page, BACK);
        assert.equal(await pill(page), null, "untimed pill hides with controls");
    } finally { await page.close(); }
});

test("pills stay drawn and enabled during a seek preview, and Up reaches them while Select on the scrubber still seeks", async () => {
    const { page } = await open();
    try {
        for (const [view, label, skipTarget] of [[inMarker(INTRO, 25), "Skip Intro", 60], [inMarker(RECAP, 5), "Skip Recap", 15], [{ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 }, "Watch Intro", 20]] as const) {
            await show(page, { ...view, previewKey: "ready" });
            await page.clock.runFor(350);
            await remote(page, DOWN);
            await remote(page, UP);
            assert.equal(await focused(page), "position");
            await remote(page, RIGHT);
            await remote(page, RIGHT);
            assert.equal(await pill(page), label, "still drawn during the preview");
            assert.equal(await page.locator(".player-skip").isDisabled(), false, "and enabled: Apple only disables them in a timeline scrub");
            await remote(page, ENTER);
            const sent = await commands(page);
            assert.equal(sent.length, 2, "Select commits the second skip");
            assert.notEqual(sent[1], `seekToSeconds ${skipTarget}`, "and does not press the pill");
            await page.evaluate(() => { window.player.commands.length = 0; });
            await show(page, playing(TRACKS));
        }
    } finally { await page.close(); }
});

test("Select on Skip Intro reached from a seek preview skips and drops the preview's pending seek", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await remote(page, DOWN);
        await remote(page, UP);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        await remote(page, ENTER);
        await page.clock.runFor(5000);
        assert.deepEqual(await commands(page), ["seekToSeconds 35", "seekToSeconds 60"], "the debounced preview seek never lands after the skip");
    } finally { await page.close(); }
});

test("a skip pressed while an earlier seek is still pending shows the skip's position, not the stale target", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        await remote(page, DOWN);
        await remote(page, UP);
        await remote(page, RIGHT);
        await page.clock.runFor(300);
        assert.equal((await commands(page)).length, 1, "the tapped seek is in flight; the view has not caught up");
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        await remote(page, ENTER);
        assert.equal((await commands(page)).at(-1), "seekToSeconds 60");
        assert.equal(await page.locator(".player-time-elapsed").innerText(), "1:00");
    } finally { await page.close(); }
});

test("clicking a covered skip button cannot seek or take focus from the panel", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(RECAP, 5));
        await openTransport(page, "playback");
        const inPanel = (): Promise<boolean> => page.evaluate(() => document.querySelector(".player-hud")!.contains(document.activeElement));
        assert.equal(await inPanel(), true);
        await page.locator(".player-skip").evaluate(button => (button as HTMLButtonElement).click());
        assert.deepEqual(await commands(page), []);
        assert.equal(await inPanel(), true, "the next Select operates the panel, not the pill again");
        assert.equal(await page.locator(".player-hud").isVisible(), true);
    } finally { await page.close(); }
});

test("pills are disabled, and focus never lands on them, during a timeline scrub", async () => {
    const { page } = await open();
    try {
        for (const [view, label] of [[inMarker(INTRO, 25), "Skip Intro"], [inMarker(RECAP, 5), "Skip Recap"], [{ ...playing(TRACKS), positionSeconds: 61, undoSkipSeconds: 20 } as PlaybackView, "Watch Intro"]] as const) {
            await show(page, view);
            await remote(page, DOWN);
            await remote(page, UP);
            assert.equal(await focused(page), "position");
            await remote(page, ENTER);
            assert.equal(await pill(page), label, "still drawn during the scrub");
            assert.equal(await page.locator(".player-skip").isDisabled(), true);
            await remote(page, UP);
            assert.equal(await focused(page), "position", "an upward drift cannot land on the disabled pill");
            await remote(page, BACK);
            assert.equal(await page.locator(".player-skip").isDisabled(), false, "the scrub ending hands the pill back");
            await page.evaluate(() => { window.player.commands.length = 0; });
            await show(page, playing(TRACKS));
        }
    } finally { await page.close(); }
});

test("exiting the player while Skip Intro shows leaves no timer to render the removed screen", async () => {
    const { page, logs } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await pill(page), "Skip Intro");
        await page.evaluate(() => {
            const calls: number[] = [];
            (window as unknown as { focusCalls: number[] }).focusCalls = calls;
            const original = HTMLElement.prototype.focus;
            HTMLElement.prototype.focus = function (this: HTMLElement, ...args: Parameters<typeof original>) { calls.push(1); original.apply(this, args); };
            window.player.destroy();
        });
        await page.clock.runFor(10000);
        assert.equal(await page.evaluate(() => (window as unknown as { focusCalls: number[] }).focusCalls.length), 0, "no render after destroy");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Back dismisses timed Skip Recap and Skip Credits, while Back on an untimed pill hides controls", async () => {
    const { page } = await open();
    try {
        for (const [marker, label, position] of [[RECAP, "Skip Recap", 5], [CREDITS, "Skip Credits", 7010]] as const) {
            await page.evaluate(() => { window.player.commands.length = 0; });
            if (await page.locator(".player-overlay-hidden").count() > 0) await remote(page, DOWN);
            await show(page, inMarker(marker, position));
            assert.equal(await focused(page), "skip");
            // While timed, Back takes the pill down without hiding controls or leaving.
            await remote(page, BACK);
            assert.equal(await pill(page), null);
            assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
            assert.deepEqual(await commands(page), []);
            await show(page, inMarker(marker, position + 1));
            assert.equal(await pill(page), null, "Back decided the marker");
            await remote(page, BACK);
            assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
            await remote(page, BACK);
            assert.deepEqual(await commands(page), ["back"]);
            // Re-entering a new marker occurrence and letting its 10s timer run out: untimed pill does NOT claim Back.
            await show(page, playing(TRACKS));
            const nextOccurrence = { ...marker, startSeconds: marker.startSeconds + 1 };
            await show(page, inMarker(nextOccurrence, position + 1));
            await page.clock.runFor(10000);
            assert.equal(await pill(page), null);
            await remote(page, DOWN);
            assert.equal(await pill(page), label, "untimed pill returned with controls");
            await remote(page, BACK);
            assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "Back on untimed pill hides controls");
            assert.equal(await pill(page), null);
            await show(page, playing(TRACKS));
        }
    } finally { await page.close(); }
});

test("the skip pills sit where Apple TV draws them: unified 72 px dark capsule at trailing 80, bottom 138 open and hidden", async () => {
    const { page } = await open();
    try {
        // Measure where the pill settles, not mid-slide.
        await page.addStyleTag({ content: ".player-skip { transition: none !important; }" });
        await page.evaluate(() => document.fonts.ready);
        for (const [marker, pos] of [[INTRO, 25], [RECAP, 5], [CREDITS, 7010]] as const) {
            await show(page, inMarker(marker, pos));
            const { width: _labelWidth, ...openMetrics } = await metrics(page);
            assert.deepEqual(openMetrics, { height: 72, right: 80, bottom: 138, background: "rgba(0, 0, 0, 0.65)", font: `${capped(28)}/600` }, `${marker.kind} open`);
            await show(page, playing(TRACKS));
        }
        // With the controls hidden, pills stay in the same 80 / 138 corner and are drawn lit as the Select target.
        await page.clock.runFor(6000);
        await show(page, inMarker(RECAP, 6));
        assert.equal(await page.locator(".player-overlay").evaluate(node => node.classList.contains("player-overlay-hidden")), true);
        const { width: _recapHiddenWidth, ...recapHidden } = await metrics(page);
        assert.deepEqual(recapHidden, { height: 72, right: 80, bottom: 138, background: "rgba(0, 0, 0, 0.65)", font: `${capped(28)}/600` });
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-lit")), true, "lit as the Select target");
        await show(page, playing(TRACKS));
        await show(page, inMarker(INTRO, 25));
        assert.equal(await page.locator(".player-overlay").evaluate(node => node.classList.contains("player-overlay-hidden")), true);
        assert.equal((await metrics(page)).bottom, 138);
        assert.equal((await metrics(page)).right, 80);
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-lit")), true, "drawn lit as the Select target while the controls are hidden");
    } finally { await page.close(); }
});

test("skip pills fade with Apple's 0.2 s ease-out transition and drop immediately on Back (#777)", async () => {
    const { page } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        const shownStyle = await page.locator(".player-skip").evaluate(node => {
            for (const animation of node.getAnimations()) animation.finish();
            const style = getComputedStyle(node);
            return { display: style.display, opacity: style.opacity, visibility: style.visibility, transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration, transitionTimingFunction: style.transitionTimingFunction };
        });
        assert.equal(shownStyle.display, "flex");
        assert.equal(shownStyle.opacity, "1");
        assert.equal(shownStyle.visibility, "visible");
        assert.ok(shownStyle.transitionProperty.split(", ")[0] === "opacity", shownStyle.transitionProperty);
        assert.equal(shownStyle.transitionDuration.split(", ")[0], "0.2s");
        assert.equal(shownStyle.transitionTimingFunction.split(", ")[0], "ease-out");
        // When hidden by timer expiry (controls already hid at 5 s), the pill stays in flex layout and fades its opacity from 1 to 0 over 0.2 s.
        await page.clock.runFor(10000);
        const midFade = await page.locator(".player-skip").evaluate(node => {
            const style = getComputedStyle(node);
            return { hidden: (node as HTMLElement).hidden, display: style.display, visibility: style.visibility, transitionProperty: style.transitionProperty, transitionDelay: style.transitionDelay };
        });
        assert.equal(midFade.hidden, true);
        assert.equal(midFade.display, "flex");
        assert.ok(midFade.transitionProperty.startsWith("opacity"), midFade.transitionProperty);
        assert.equal(midFade.transitionDelay.split(", ")[1], "0.2s", "visibility waits for the 0.2 s opacity fade");
        const settledFade = await page.locator(".player-skip").evaluate(node => {
            for (const animation of node.getAnimations()) animation.finish();
            const style = getComputedStyle(node);
            return { opacity: style.opacity, visibility: style.visibility };
        });
        assert.equal(settledFade.opacity, "0");
        assert.equal(settledFade.visibility, "hidden");
        // Re-enter intro and dismiss with Back: instant dismissal drops the transition, and the next intro clears it before showing.
        await show(page, playing(TRACKS));
        await show(page, inMarker(INTRO, 25));
        await remote(page, BACK);
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-instant")), true);
        assert.equal(await page.locator(".player-skip").evaluate(node => getComputedStyle(node).visibility), "hidden");
        await show(page, playing(TRACKS));
        await show(page, inMarker({ kind: "intro", startSeconds: 120, endSeconds: 160 }, 125));
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-instant")), false);
        assert.ok((await page.locator(".player-skip").evaluate(node => getComputedStyle(node).transitionProperty)).startsWith("opacity"));
        // Selecting a recap pill keeps instant-hide across an intervening redraw until the seek removes the marker.
        await show(page, inMarker(RECAP, 6));
        await remote(page, ENTER);
        await show(page, inMarker(RECAP, 7));
        await show(page, playing(TRACKS));
        assert.equal(await page.locator(".player-skip").evaluate(node => node.classList.contains("player-skip-instant")), true);
        // Undo caption stays populated while hidden so its opacity fade animates the text out cleanly.
        await show(page, { ...playing(TRACKS), undoSkipSeconds: 20 });
        assert.equal(await page.locator(".player-skip-caption").evaluate(node => (node as HTMLElement).hidden), false);
        await page.clock.runFor(10000);
        const captionFade = await page.locator(".player-skip-caption").evaluate(node => {
            const hidden = (node as HTMLElement).hidden;
            const text = node.textContent;
            for (const animation of node.getAnimations()) animation.finish();
            const style = getComputedStyle(node);
            return { hidden, text, opacity: style.opacity, visibility: style.visibility };
        });
        assert.equal(captionFade.hidden, true);
        assert.equal(captionFade.text, "Intro skipped");
        assert.equal(captionFade.opacity, "0");
        assert.equal(captionFade.visibility, "hidden");
    } finally { await page.close(); }
});

test("Select activates a late Skip prompt while controls are hidden, and Recap keeps controls hidden", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.clock.runFor(6000);
        await show(page, inMarker(INTRO, 25));
        assert.equal(await focused(page), "player");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 60"]);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0, "Skip Intro reveals controls");
        await show(page, playing(TRACKS));
        await page.clock.runFor(6000);
        await show(page, inMarker(RECAP, 5));
        assert.equal(await focused(page), "player");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 60", "seekToSeconds 15"]);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1, "Skip Recap leaves hidden controls hidden");
    } finally { await page.close(); }
});

test("Skip Intro takes focus on arrival, Down moves to Pause, Play toggles playback, and Left/Right hold launches HoldSeek", async () => {
    const { page, logs } = await open();
    try {
        await show(page, inMarker(INTRO, 25));
        assert.equal(await focused(page), "skip");
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        await remote(page, UP);
        assert.equal(await focused(page), "skip");
        // Dedicated Play key toggles/resumes playback instead of activating Skip (PlayerView.swift:510).
        await remote(page, 415);
        assert.deepEqual(await commands(page), ["setPaused false"]);
        // Left/Right tap while Skip has focus skips without moving focus to the scrubber, and keeps controls open.
        await page.clock.runFor(400);
        await remote(page, RIGHT);
        assert.deepEqual(await commands(page), ["setPaused false", "seekToSeconds 35"]);
        assert.equal(await focused(page), "skip");
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        // Left/Right hold (300 ms) while Skip has focus launches HoldSeekIndicator (concealing controls, not timeline auto-seek).
        await keyEvent(page, "keydown", RIGHT);
        await page.clock.runFor(300);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), true);
        assert.equal(await page.locator(".player-bar-preview").count(), 0);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await keyEvent(page, "keyup", RIGHT);
        await remote(page, BACK);
        assert.equal(await page.locator(".player-hold-seek").isVisible(), false);
        await show(page, playing(TRACKS));
        assert.equal(await focused(page), "player");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("overlapping skip markers show Intro > Recap > Credits in order, each with a full ten-second timer", async () => {
    const { page } = await open();
    try {
        const overlapping: PlaybackView = {
            ...playing(TRACKS),
            positionSeconds: 25,
            skipMarker: INTRO,
            skipMarkers: [INTRO, { kind: "recap", startSeconds: 10, endSeconds: 40 }, { kind: "credits", startSeconds: 20, endSeconds: 50 }],
        };
        await show(page, overlapping);
        assert.equal(await pill(page), "Skip Intro");
        await page.clock.runFor(6000);
        assert.equal(await pill(page), "Skip Intro");
        await remote(page, BACK);
        assert.equal(await pill(page), "Skip Recap", "Recap takes over once Intro is dismissed");
        await page.clock.runFor(9900);
        assert.equal(await pill(page), "Skip Recap", "Recap received a full ten-second timer while held behind Intro");
        await remote(page, BACK);
        assert.equal(await pill(page), "Skip Credits", "Credits takes over once Recap is dismissed");
        await page.clock.runFor(9900);
        assert.equal(await pill(page), "Skip Credits", "Credits received a full ten-second timer while held");
        await page.clock.runFor(100);
        assert.equal(await pill(page), null);
    } finally { await page.close(); }
});

test("opening controls over an already-visible timed Skip leaves focus on Pause", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await page.clock.runFor(6000);
        await show(page, inMarker(INTRO, 25));
        assert.equal(await pill(page), "Skip Intro");
        assert.equal(await focused(page), "player");
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause", "opening controls over an already-visible pill keeps Pause focused");
        // Right past the last transport button reaches the corner skip pill too.
        for (let i = 0; i < 6 && await focused(page) !== "skip"; i++) await remote(page, RIGHT);
        assert.equal(await focused(page), "skip");
    } finally { await page.close(); }
});

test("Skip pill and Subtitle Appearance close button draw Apple's pressed scale and fill (P49)", async () => {
    const { page } = await open();
    try {
        await page.addStyleTag({ content: ".player-skip, .player-appearance-close { transition: none !important; }" });
        await show(page, inMarker(INTRO, 25));
        assert.equal(await focused(page), "skip");
        await keyEvent(page, "keydown", ENTER);
        const skipPressed = await page.locator(".player-skip").evaluate(node => {
            const fill = node.querySelector<HTMLElement>(".player-skip-fill")!;
            return {
                pressed: node.hasAttribute("data-pressed"),
                scale: Number(new DOMMatrix(getComputedStyle(node).transform).a.toFixed(2)),
                fillBackground: getComputedStyle(fill).backgroundColor,
            };
        });
        assert.deepEqual(skipPressed, { pressed: true, scale: 0.97, fillBackground: "rgba(255, 255, 255, 0.6)" });
        await keyEvent(page, "keydown", DOWN);
        await keyEvent(page, "keyup", ENTER);

        const viewWithAppearance: PlaybackView = {
            ...playing({
                ...TRACKS,
                subtitleTools: {
                    search: CLOSED_SEARCH,
                    display: { delay: false, styling: true, deviceScope: false, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
                    overlay: true,
                },
            }),
        };
        await show(page, viewWithAppearance);
        await openTransport(page, "subtitles");
        await stepTo(page, DOWN, "subtitle-appearance");
        await remote(page, ENTER);
        await page.locator('[data-focus="subtitle-appearance-close"]').focus();
        await keyEvent(page, "keydown", ENTER);
        const closePressed = await page.locator(".player-appearance-close").evaluate(node => ({
            pressed: node.hasAttribute("data-pressed"),
            scale: Number(new DOMMatrix(getComputedStyle(node).transform).a.toFixed(2)),
        }));
        assert.deepEqual(closePressed, { pressed: true, scale: 0.96 });
        await keyEvent(page, "keyup", ENTER);
    } finally { await page.close(); }
});

test("saved 15/45 drives repeated preview, dedicated keys and clamping", async () => {
    const { page, logs } = await open();
    const view = { ...playing(TRACKS), positionSeconds: 100, durationSeconds: 200, seekIntervals: { backward: 15, forward: 45 } };
    try {
        await show(page, view);
        await remote(page, UP);
        assert.equal(await page.getByRole("button", { name: "Back 15 seconds", exact: true }).count(), 0);
        assert.equal(await page.getByRole("button", { name: "Forward 45 seconds", exact: true }).count(), 0);
        const position = () => page.getByRole("slider").getAttribute("aria-valuenow");
        await remote(page, LEFT);
        assert.equal(await position(), "85");
        await remote(page, RIGHT);
        assert.equal(await position(), "130");
        await remote(page, BACK);
        assert.equal(await position(), "85");
        assert.deepEqual(await commands(page), ["seekToSeconds 85"]);
        await show(page, { ...view, previewKey: "landed" });
        assert.equal(await position(), "100");
        await remote(page, RIGHT);
        assert.equal(await position(), "145");
        await remote(page, ENTER);
        await remote(page, 412);
        await remote(page, 417);
        assert.deepEqual(await commands(page), ["seekToSeconds 85", "seekToSeconds 145", "seekBy -15", "seekBy 45"]);
        await remote(page, UP);
        await remote(page, LEFT);
        assert.equal(await position(), "85");
        await remote(page, BACK);
        await remote(page, RIGHT);
        assert.equal(await position(), "145");
        await remote(page, BACK);
        await show(page, { ...view, positionSeconds: 5 });
        await remote(page, LEFT);
        assert.equal(await position(), "0");
        await remote(page, BACK);
        await show(page, { ...view, positionSeconds: 190 });
        await remote(page, RIGHT);
        assert.equal(await position(), "200");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("settings read failure exposes Retry with remote focus and Back dismissal", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { phase: "error", title: "Synthetic film", error: { kind: "settings" } });
        assert.equal(await focused(page), "settings-retry");
        assert.match(await page.getByRole("alert").innerText(), /seek intervals/);
        await remote(page, DOWN);
        assert.equal(await focused(page), "back");
        await remote(page, UP);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["retrySettings"]);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["retrySettings", "dismissError"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("dedicated media buttons set playback state and still work over the track menu", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        for (const key of [415, 415, 19, 19]) await remote(page, key);
        await openTransport(page, "playback");
        await page.evaluate(() => {
            for (const key of ["MediaPlay", "MediaPause"]) document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        });
        await remote(page, 412);
        await remote(page, 417);
        await remote(page, 413);
        assert.deepEqual(await commands(page), ["setPaused false", "setPaused false", "setPaused true", "setPaused true", "setPaused false", "setPaused true", "seekBy -10", "seekBy 10", "back"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

for (const [code, command] of [[415, "setPaused false"], [19, "setPaused true"], [10252, "togglePause"], [412, "seekBy -10"], [417, "seekBy 10"]] as const) test(`media key ${code} cancels a seek preview and restores playback focus`, async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "position");
        await remote(page, code);
        // Old focus was "player". Cancelling a preview stays on the scrubber.
        assert.equal(await focused(page), "position", "discarding the preview restores the playback surface");
        assert.deepEqual(await commands(page), ["seekToSeconds 764", command], "only the first tap seeks");
        await show(page, playing(TRACKS));
        await page.clock.fastForward(5000);
        await show(page, { ...playing(TRACKS), positionSeconds: 760 });
        assert.equal(await page.locator(".player-overlay").getAttribute("class"), "player-overlay player-overlay-hidden");
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        await remote(page, BACK);
        assert.equal(await focused(page), "player");
        await remote(page, DOWN);
        await remote(page, code);
        assert.equal(await focused(page), "pause", "a media key without an active preview retains an explicitly focused control");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

const press = (page: Page, keyCode: number): Promise<void> => page.evaluate((code) => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { keyCode: code, bubbles: true, cancelable: true }));
}, keyCode);

test("skip taps accumulate while the previous seek callback is pending", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "ready" });
        await remote(page, UP);
        await press(page, RIGHT);
        await page.clock.fastForward(349);
        await press(page, RIGHT);
        await page.clock.fastForward(349);
        assert.deepEqual(await commands(page), ["seekToSeconds 764"]);
        await page.clock.fastForward(1);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774"]);
        await show(page, { ...playing(TRACKS), positionSeconds: 774, previewKey: "ready" });
        await press(page, RIGHT);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774", "seekToSeconds 784"]);
    } finally { await page.close(); }
});

for (const held of [100, 300] as const) test(`an arrow down for ${held} ms as an earlier skip is sent ${held < 300 ? "adds one skip" : "starts one scan"}`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "ready" });
        await remote(page, UP);
        await press(page, RIGHT);
        await press(page, RIGHT);
        await page.clock.runFor(340);
        await holdKey(page, RIGHT);
        await page.clock.runFor(10);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774"]);
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await page.clock.runFor(held - 10);
        await keyEvent(page, "keyup", RIGHT);
        await page.clock.runFor(400);
        assert.deepEqual((await commands(page)).slice(2), held < 300 ? ["seekToSeconds 784"] : []);
        assert.equal(await page.locator(".player-rate").isVisible(), held >= 300);
    } finally { await page.close(); }
});

for (const change of ["title", "stream", "blur", "back"] as const) test(`an arrow down through a ${change} does not skip on release`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "ready" });
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.runFor(100);
        if (change === "title") await show(page, { ...playing(TRACKS), title: "Another Movie", previewKey: "other" });
        else if (change === "stream") await show(page, { ...playing(TRACKS), previewKey: undefined });
        else if (change === "blur") await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        else await remote(page, BACK);
        await keyEvent(page, "keyup", RIGHT);
        await page.clock.runFor(400);
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a stream change after a sent skip drops the next skip still being chosen", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "ready" });
        await remote(page, UP);
        await press(page, RIGHT);
        await press(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774");
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await page.clock.runFor(400);
        assert.deepEqual(await commands(page), ["seekToSeconds 764"]);
    } finally { await page.close(); }
});

for (const landing of ["same-plan", "replacement-plan"] as const) test(`a scrub opened during a skip survives only a ${landing} landing`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "same-plan" });
        await remote(page, UP);
        await press(page, RIGHT);
        await page.clock.fastForward(200);
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await press(page, ENTER);
        await show(page, { ...playing(TRACKS), phase: "paused", previewKey: undefined, resumePending: false });
        await press(page, RIGHT);
        await press(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774");
        await show(page, { ...playing(TRACKS), phase: "paused", positionSeconds: 764, previewKey: landing, resumePending: false });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), landing === "same-plan" ? "774" : "764");
        assert.equal(await page.locator(".player-bar-preview").count(), landing === "same-plan" ? 1 : 0);
        await press(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "setPaused true", ...(landing === "same-plan" ? ["seekToSeconds 774", "setPaused false"] : [])]);
    } finally { await page.close(); }
});

for (const landing of ["same-plan", "replacement-plan"] as const) test(`a debounced skip survives only a ${landing} landing`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), positionSeconds: 22.5, previewKey: "same-plan" });
        await show(page, { ...playing(TRACKS), positionSeconds: 22.5, previewKey: undefined });
        await remote(page, UP);
        await press(page, RIGHT);
        await press(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "42.5");
        await show(page, { ...playing(TRACKS), positionSeconds: 22.5, previewKey: landing });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), landing === "same-plan" ? "42.5" : "22.5");
        await page.clock.fastForward(350);
        assert.deepEqual(await commands(page), landing === "same-plan" ? ["seekToSeconds 32.5", "seekToSeconds 42.5"] : ["seekToSeconds 32.5"]);
    } finally { await page.close(); }
});

test("reduced motion disables scrolling animation in the active track pane", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        assert.equal(await page.locator(".player-menu-list").evaluate(el => getComputedStyle(el).scrollBehavior), "auto");
    } finally { await page.close(); }
});
const holdKey = (page: Page, keyCode: number): Promise<void> => page.evaluate((code) => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
}, keyCode);

test("external playback resume drops a timeline preview and follows the playhead", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await press(page, ENTER);
        await show(page, { ...playing(TRACKS), phase: "paused" });
        await holdKey(page, RIGHT);
        await page.clock.fastForward(400);
        await show(page, { ...playing(TRACKS), positionSeconds: 200 });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "200");
        assert.equal(await page.locator(".player-bar-preview").count(), 0);
        await page.clock.fastForward(500);
        await show(page, { ...playing(TRACKS), positionSeconds: 201 });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "201");
        assert.deepEqual(await commands(page), ["setPaused true"]);
        await page.clock.fastForward(5000);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
    } finally { await page.close(); }
});

for (const landing of ["same-plan", "replacement-plan"] as const) test(`a running hold survives only a ${landing} landing`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), previewKey: "same-plan" });
        await remote(page, UP);
        await press(page, RIGHT);
        await page.clock.fastForward(200);
        await show(page, { ...playing(TRACKS), previewKey: undefined });
        await holdKey(page, RIGHT);
        await page.clock.fastForward(400);
        const held = await page.getByRole("slider").getAttribute("aria-valuenow");
        assert.notEqual(held, "754");
        await show(page, { ...playing(TRACKS), previewKey: landing });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), landing === "same-plan" ? held : "754");
        assert.equal(await page.locator(".player-bar-preview").count(), landing === "same-plan" ? 1 : 0);
        await press(page, ENTER);
        const committed = landing === "same-plan" ? ["seekToSeconds 764", `seekToSeconds ${held}`, "setPaused false"] : ["seekToSeconds 764", "setPaused true"];
        assert.deepEqual(await commands(page), committed);
    } finally { await page.close(); }
});

test("a Left or Right hold keeps active playback running", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.fastForward(400);
        assert.deepEqual(await commands(page), []);
        await show(page, { ...playing(TRACKS), positionSeconds: 760 });
        assert.equal(await page.locator(".player-bar-preview").count(), 1, "playing ticks retain a hold preview");
        await press(page, BACK);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "760");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("Select holds a pending resume and returns it on an unmoved commit", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: true, transportCommandCount: 1 });
        await remote(page, UP);
        await press(page, ENTER);
        assert.deepEqual(await commands(page), ["setPaused true"]);
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: false, transportCommandCount: 2 });
        await press(page, ENTER);
        assert.deepEqual(await commands(page), ["setPaused true", "setPaused false"]);
    } finally { await page.close(); }
});

for (const newerPause of [false, true]) test(`a hold returns a pending resume only without a newer Pause (${newerPause})`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: true, transportCommandCount: 1 });
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.fastForward(400);
        assert.deepEqual(await commands(page), ["setPaused true"]);
        await show(page, { ...playing(TRACKS), phase: "paused", previewKey: "landed-seek", resumePending: false, transportCommandCount: newerPause ? 3 : 2 });
        await press(page, BACK);
        assert.deepEqual(await commands(page), newerPause ? ["setPaused true"] : ["setPaused true", "setPaused false"]);
    } finally { await page.close(); }
});

for (const newerPause of [false, true]) test(`a committed scrub does not send another resume when the controller lands (${newerPause})`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: true, transportCommandCount: 1 });
        await remote(page, UP);
        await press(page, ENTER);
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: false, transportCommandCount: 2 });
        await press(page, RIGHT);
        await press(page, ENTER);
        const committed = ["setPaused true", "seekToSeconds 764", "setPaused false"];
        assert.deepEqual(await commands(page), committed, "the controller owns the committed target and intent");
        await show(page, { ...playing(TRACKS), phase: "paused", previewKey: "landed", resumePending: false, transportCommandCount: newerPause ? 3 : 2 });
        assert.deepEqual(await commands(page), committed);
    } finally { await page.close(); }
});

test("a committed automatic hold retains its exact target while the first seek lands", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: true, transportCommandCount: 1 });
        await remote(page, UP);
        await holdKey(page, RIGHT);
        await page.clock.fastForward(400);
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: false, transportCommandCount: 2 });
        const target = await page.getByRole("slider").getAttribute("aria-valuenow");
        await press(page, ENTER);
        await page.clock.fastForward(500);
        const committed = ["setPaused true", `seekToSeconds ${target}`, "setPaused false"];
        assert.deepEqual(await commands(page), committed);
        assert.equal(await page.locator(".player-rate:not([hidden])").count(), 0);
        await press(page, RIGHT);
        const skipped = [...committed, `seekToSeconds ${Number(target) + 10}`];
        assert.deepEqual(await commands(page), skipped);
        await show(page, { ...playing(TRACKS), phase: "paused", previewKey: "landed", transportCommandCount: 2 });
        assert.deepEqual(await commands(page), skipped);
    } finally { await page.close(); }
});

for (const ending of ["back", "loading", "destroy"] as const) test(`a committed scrub sends no later input after ${ending}`, async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: true, transportCommandCount: 1 });
        await remote(page, UP);
        await press(page, ENTER);
        await show(page, { ...playing(TRACKS), phase: "paused", resumePending: false, transportCommandCount: 2 });
        await press(page, RIGHT);
        await press(page, ENTER);
        if (ending === "back") {
            await press(page, BACK);
            assert.equal(await focused(page), "player");
            await press(page, BACK);
        }
        else if (ending === "loading") await show(page, { phase: "loading", title: "Replacement" });
        else await page.evaluate(() => window.player.destroy());
        await show(page, { ...playing(TRACKS), phase: "paused", previewKey: "landed", transportCommandCount: 2 });
        assert.deepEqual(await commands(page), ["setPaused true", "seekToSeconds 764", "setPaused false", ...(ending === "back" ? ["back"] : [])]);
    } finally { await page.close(); }
});

test("one Right in scrub mode steps the profile forward interval once", async () => {
    const { page } = await open();
    try {
        // 8:41. tvOS and the contract default the forward interval to 30, and one click steps once.
        await show(page, { ...playing(TRACKS), positionSeconds: 521, seekIntervals: { backward: 10, forward: 30 } });
        await remote(page, UP);
        await remote(page, ENTER);
        await remote(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "551");
        await remote(page, BACK);
        await show(page, { ...playing(TRACKS), positionSeconds: 521, seekIntervals: { backward: 10, forward: 60 } });
        await remote(page, ENTER);
        await remote(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "581");
    } finally { await page.close(); }
});

test("the remote still steps 30 seconds without a skip button", async () => {
    const { page } = await open();
    try {
        await show(page, { ...playing(TRACKS), seekIntervals: { backward: 30, forward: 30 } });
        assert.equal(await page.locator("[data-focus='forward'], [data-focus='backward']").count(), 0);
        await remote(page, UP);
        await remote(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "784");
    } finally { await page.close(); }
});

test("the scrubber steps, scrubs and seeks like the Apple TV remote", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await press(page, RIGHT);
        assert.equal(await page.getByRole("slider", { name: "Scrubber" }).getAttribute("aria-valuenow"), "764");
        assert.deepEqual(await commands(page), ["seekToSeconds 764"]);
        await show(page, { ...playing(TRACKS), positionSeconds: 764 });

        await press(page, ENTER);
        assert.equal(await page.locator(".player-bar").getAttribute("class"), "player-bar player-bar-preview");
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "setPaused true"]);
        await press(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774");
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "setPaused true"], "timeline scrub waits for Select");
        await press(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "setPaused true", "seekToSeconds 774", "setPaused false"]);

        await show(page, { ...playing(TRACKS), positionSeconds: 774 });
        await press(page, ENTER);
        await press(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "setPaused true", "seekToSeconds 774", "setPaused false", "setPaused true", "setPaused false"], "Select with no movement resumes in place");

        await press(page, ENTER);
        await press(page, LEFT);
        await press(page, BACK);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774");
        assert.deepEqual((await commands(page)).slice(-1), ["setPaused true"], "Menu cancels a timeline scrub");

        await holdKey(page, RIGHT);
        await page.clock.fastForward(300);
        assert.match(await page.locator(".player-rate").innerText(), /1x/);
        await page.clock.fastForward(100);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "778");
        await press(page, ENTER);
        assert.deepEqual((await commands(page)).slice(-2), ["seekToSeconds 778", "setPaused false"]);

        await show(page, playing(TRACKS));
        await press(page, DOWN);
        assert.equal(await focused(page), "pause");
        assert.equal(await menuShown(page), false);
        await press(page, UP);
        assert.equal(await focused(page), "position");
        await press(page, DOWN);
        await press(page, RIGHT);
        assert.equal(await focused(page), "subtitles");
        await press(page, RIGHT);
        assert.equal(await focused(page), "audio");
        await press(page, RIGHT);
        assert.equal(await focused(page), "playback");
        assert.equal(await page.getByRole("button", { name: "Playback", exact: true }).count(), 1);
        await press(page, ENTER);
        assert.equal(await menuShown(page), true);
        assert.equal(await focused(page), "playback-info");
        await press(page, ENTER);
        assert.match(await page.locator(".player-menu-info").innerText(), /The Movie/);
        assert.match(await page.locator(".player-menu-info").innerText(), /\b2h\b/);
        await press(page, BACK);
        await press(page, BACK);
        assert.equal(await focused(page), "playback");
        await press(page, RIGHT);
        assert.equal(await focused(page), "playback");
        assert.equal(await page.getByRole("button", { name: "Close player", exact: true }).count(), 0);
        assert.equal(await page.locator(".player-button-symbol").first().locator("svg").count(), 1);
        assert.equal(await page.locator("[data-focus='pause']").innerText(), "Pause");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("the first skip seeks immediately, Select commits later taps and Back cancels a preview", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, UP);
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        assert.deepEqual(await commands(page), ["seekToSeconds 764"], "the second tap waits");
        // Old accessible name was "Playback position". Apple's scrubber label is "Scrubber".
        assert.equal(await page.getByRole("slider", { name: "Scrubber" }).getAttribute("aria-valuenow"), "774");
        await show(page, { ...playing(TRACKS), positionSeconds: 760 });
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774", "live progress must not move the preview");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774"]);
        await remote(page, LEFT);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774"], "cancelling does not seek or leave playback");
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "774", "cancelling a newer preview retains the seek already sent");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774"], "with the controls up while playing, Back takes them down");
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["seekToSeconds 764", "seekToSeconds 774", "back"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("visible transport controls are reachable by remote and keep focus across progress", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        // Old Up from the scrubber focused Pause. Down does that now.
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await show(page, { ...playing(TRACKS), positionSeconds: 755 });
        assert.equal(await focused(page), "pause");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["togglePause"]);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitles");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "audio");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), true);
        await remote(page, BACK);
        await remote(page, UP);
        await remote(page, LEFT);
        assert.equal(await focused(page), "position");
        assert.deepEqual(await commands(page), ["togglePause", "seekToSeconds 745"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("seek previews clamp to the source bounds and disappear when playback leaves", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { ...playing(TRACKS), positionSeconds: 5, durationSeconds: 20 });
        await remote(page, UP);
        await remote(page, LEFT);
        await remote(page, LEFT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "0");
        for (let i = 0; i < 5; i++) await remote(page, RIGHT);
        assert.equal(await page.getByRole("slider").getAttribute("aria-valuenow"), "20");
        assert.deepEqual(await commands(page), ["seekToSeconds 0"]);
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, { ...playing(TRACKS), positionSeconds: 10 });
        await remote(page, UP);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 0", "setPaused true"], "loading clears the abandoned preview");
        await remote(page, DOWN);
        const bounds = await page.locator(".player-transport").evaluate(node => {
            const parent = node.getBoundingClientRect();
            return Array.from(node.querySelectorAll("button:not([hidden])")).every(child => { const r = child.getBoundingClientRect(); return r.top >= parent.top && r.bottom <= 1080 && r.left >= 0 && r.right <= 1920; });
        });
        assert.equal(bounds, true);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("the Samsung play-pause button operates playback without changing a track selection", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, 10252);
        assert.deepEqual(await commands(page), ["togglePause"]);
        await openTransport(page, "playback");
        await remote(page, 10252);
        assert.deepEqual(await commands(page), ["togglePause", "togglePause"]);
        assert.equal(await page.locator(".player-menu").isVisible(), true);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

/** Saves a capture outside the repository when PLAYER_CAPTURE_DIR is set, for manual review. */
async function capture(page: Page, name: string): Promise<void> {
    const dir = process.env.PLAYER_CAPTURE_DIR;
    if (dir !== undefined) {
        // Let focus colour transitions finish so the capture shows the settled state.
        await page.waitForTimeout(300);
        // Desktop Chromium has no AVPlay plane; black stands in for a dark video frame behind the translucent glass.
        await page.evaluate(() => { document.documentElement.style.background = "#000"; });
        await page.screenshot({ path: `${dir}/${name}.png` });
        await page.evaluate(() => { document.documentElement.style.background = ""; });
    }
}

/** AVPlay draws behind the page, so a full-screen non-transparent layer hides the picture. */
const planeCoveredBy = (page: Page): Promise<string[]> => page.evaluate(() => {
    const video = document.querySelector("object.player-video");
    if (!(video instanceof HTMLElement)) return ["missing object"];
    const videoBox = video.getBoundingClientRect();
    const opaque = (style: CSSStyleDeclaration): boolean => {
        const image = style.backgroundImage;
        if (image !== "none") return !/rgba?\([^)]*,\s*0(?:\.0+)?\s*\)|transparent/.test(image);
        const match = style.backgroundColor.match(/rgba?\(([^)]+)\)/);
        const channels = match?.[1];
        if (channels === undefined) return style.backgroundColor !== "transparent";
        const parts = channels.split(",").map((part) => part.trim());
        const alpha = parts[3];
        return alpha === undefined || Number(alpha) > 0;
    };
    const paints = (element: Element): boolean => {
        if (!(element instanceof HTMLElement) || element.hidden) return false;
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
        return opaque(style) && Number(style.opacity) > 0;
    };
    const covers = (element: Element): boolean => {
        const box = element.getBoundingClientRect();
        return box.left <= videoBox.left + 0.5 && box.top <= videoBox.top + 0.5 && box.right >= videoBox.right - 0.5 && box.bottom >= videoBox.bottom - 0.5;
    };
    const name = (element: Element): string => `${element.tagName.toLowerCase()}${element.id === "" ? "" : `#${element.id}`}${element.className === "" ? "" : `.${String(element.className).trim().replace(/\s+/g, ".")}`}`;
    const offenders: string[] = [];
    for (let node = video.parentElement; node !== null; node = node.parentElement) {
        if (paints(node)) offenders.push(`ancestor ${name(node)}`);
    }
    for (const element of document.querySelectorAll("body *")) {
        if (element === video || video.contains(element) || element.contains(video)) continue;
        if (paints(element) && covers(element)) offenders.push(`full-screen ${name(element)}`);
    }
    return offenders;
});

test("the video plane stays clear once a frame can show, including replan, reconnect and restore", async () => {
    const { page, logs } = await open();
    try {
        const assertClear = async (state: string): Promise<void> => {
            assert.deepEqual(await planeCoveredBy(page), [], state);
        };
        const backdrop = page.locator(".player-backdrop");
        assert.equal(await backdrop.isVisible(), true, "the opening load is still black");
        assert.equal(await backdrop.evaluate((node) => getComputedStyle(node).backgroundColor), "rgb(0, 0, 0)");
        await show(page, playing(NO_TRACKS));
        await assertClear("left loading");
        assert.equal(await backdrop.isVisible(), false, "the backdrop leaves with the loading phase");
        await show(page, { ...playing(NO_TRACKS), phase: "paused" });
        await assertClear("paused");
        await show(page, playing(NO_TRACKS));
        await page.locator(".player-bar").focus();
        await remote(page, ENTER);
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-bar").evaluate((node) => node.className), "player-bar player-bar-preview");
        await assertClear("seeking");
        await remote(page, BACK);
        await show(page, playing(TRACKS));
        await openTransport(page, "playback");
        assert.equal(await page.locator(".player-menu").isVisible(), true);
        await assertClear("panel");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" } });
        await assertClear("error");
        await show(page, { phase: "loading", title: "The Movie" });
        await assertClear("replan");
        assert.equal(await backdrop.isVisible(), false, "a later load must not cover a picture that already showed");
        await show(page, { phase: "loading", title: "The Movie", detail: "reconnecting" });
        await assertClear("reconnect");
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await page.locator(".player-alert-notice .player-alert-title").innerText(), "Reconnecting…");
        assert.equal(await page.locator(".player-alert-notice .player-alert-detail").innerText(), "The connection to the server was lost. Playback will continue where you left off.");
        await show(page, { phase: "loading", title: "The Movie", detail: "restoring" });
        await assertClear("restore");
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await page.locator(".player-alert-notice .player-alert-title").innerText(), "Reconnecting…");
        assert.equal(await page.locator(".player-alert-notice .player-alert-detail").innerText(), "The connection to the server was lost. Playback will continue where you left off.");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("loading, playing and paused are readable; the remote cancels a seek preview and goes back with focus kept", async () => {
    const { page, logs } = await open();
    try {
        await page.clock.runFor(500);
        assert.equal(await page.locator(".player-spinner:not([hidden])").isVisible(), true);
        assert.equal(await page.locator(".player-spinner").getAttribute("aria-label"), "Loading");
        assert.equal(await page.locator(".player-overlay .player-title").isVisible(), false);
        assert.equal(await page.locator(".player-bar").isVisible(), false);
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await focused(page), "player");

        await show(page, { phase: "playing", title: "The Movie", positionSeconds: 754, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: NO_TRACKS });
        // Old value was "12:34 / 2:00:00" (elapsed slash duration). Apple's time row is elapsed and a minus remaining.
        assert.equal(await page.locator(".player-time-elapsed").innerText(), "12:34");
        assert.equal(await page.locator(".player-time-remaining").innerText(), "−1:47:26");
        assert.match(await page.locator(".player-ends").innerText(), /^Ends \d{1,2}:\d{2}\s?[AP]M$/);
        assert.equal(await page.locator(".player-overlay").getAttribute("class"), "player-overlay", "shown when playback starts");
        await page.clock.fastForward(5000);
        await show(page, { phase: "playing", title: "The Movie", positionSeconds: 759, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: NO_TRACKS });
        assert.equal(await page.locator(".player-overlay").getAttribute("class"), "player-overlay player-overlay-hidden");

        await remote(page, ENTER);
        assert.deepEqual(await commands(page), [], "Select only reveals the controls");
        await remote(page, UP);
        await remote(page, ENTER);
        await remote(page, LEFT);
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-overlay").getAttribute("class"), "player-overlay", "a key brings the overlay back");
        await show(page, { phase: "paused", title: "The Movie", positionSeconds: 759, durationSeconds: undefined, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: NO_TRACKS });
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await text(page, ".player-time"), "12:39");
        await capture(page, "player-paused");
        await remote(page, BACK);
        assert.equal(await focused(page), "position");
        await remote(page, BACK);
        assert.equal(await focused(page), "player");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["setPaused true", "back"]);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("an error is shown in words with Back focused; Back or Enter dismisses it, other keys do nothing", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" } });
        assert.equal(await text(page, ".player-error-text"), CONNECTION_LOST);
        assert.equal(await page.locator(".player-overlay").isVisible(), false);
        assert.equal(await focused(page), "back");
        await capture(page, "player-error");
        await remote(page, LEFT);
        await remote(page, ENTER);
        await show(page, { phase: "error", title: "The Movie", error: { kind: "terminal", reason: "source_unreadable", message: "This file is damaged.", retryable: false } });
        assert.equal(await text(page, ".player-error-text"), "This file is damaged.");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["dismissError", "dismissError"]);
        assert.equal(await focused(page), "back");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

// Apple shows the start failure's own description (silo-apple main 449ba476, PlayerViewModel.swift:6866-6877, APIv2Client.swift:66-70) (#760).
// Auger words it from the problem type's catalog line, else Apple's HTTP status line, never the server's free text (#887).
test("a start failure shows its problem type's line, or Apple's HTTP status line, in place of a fixed sentence", async () => {
    const { page } = await open();
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 404, problemId: "not_found" } }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "That couldn’t be found. It may have been removed.");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 409, problemId: "not_a_problem_we_know" } }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "The server returned HTTP 409.");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { status: 503 } }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "The server returned HTTP 503.");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server", reason: { update: true } }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "Update Auger to keep using this server.");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network", noResponse: true }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "The server didn't respond in time.");
    } finally {
        await page.close();
    }
});

// TVPlayerErrorCard.swift (silo-apple b4da090b): the message gives way past the height the screen leaves, so Retry and Go Back stay on screen (#760).
test("a long server message keeps Retry and Back on screen", async () => {
    const { page } = await open();
    try {
        const detail = "The server could not prepare this file because its source is unavailable. ".repeat(80).trim();
        // A terminal refusal is the server's own sentence, so it is the long message the wall can still receive.
        await show(page, { phase: "error", title: "The Movie", error: { kind: "terminal", reason: "source_unreadable", message: detail, retryable: true }, retryable: true });
        const box = (selector: string) => page.locator(selector).evaluate(node => { const rect = node.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; });
        const message = await box(".player-error-text");
        for (const selector of ['[data-focus="settings-retry"]', '[data-focus="back"]']) {
            const button = await box(selector);
            assert.ok(button.top >= message.bottom && button.bottom <= 1080, `${selector} at ${button.top}-${button.bottom}, message ends at ${message.bottom}`);
        }
        const card = await box(".player-error-card");
        assert.ok(card.top >= 0 && card.bottom <= 1080, `card at ${card.top}-${card.bottom}`);
        assert.equal(await page.locator(".player-error-text").evaluate(node => node.scrollHeight > node.clientHeight), true, "the message gives way");
        assert.equal(await focused(page), "settings-retry");
        // SwiftUI's Text breaks a word wider than the card rather than letting it run past the glass.
        await show(page, { phase: "error", title: "The Movie", error: { kind: "terminal", reason: "source_unreadable", message: `Missing ${"a".repeat(120)}.mkv`, retryable: false } });
        const inside = await page.evaluate(() => {
            const card = document.querySelector(".player-error-card")!.getBoundingClientRect();
            const text = document.querySelector(".player-error-text")!.getBoundingClientRect();
            return text.left >= card.left + 64 && text.right <= card.right - 64;
        });
        assert.equal(inside, true, "a long unbroken word wraps inside the card's padding");
    } finally {
        await page.close();
    }
});

test("a retryable start failure focuses Retry, moves to Back, and only Retry starts again", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), "Auger couldn’t start this video. Try again, or go back and choose it again.");
        assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).isVisible(), true);
        assert.equal(await page.getByRole("button", { name: "Go Back", exact: true }).isVisible(), true);
        assert.equal(await focused(page), "settings-retry");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await remote(page, LEFT);
        assert.equal(await focused(page), "settings-retry");
        await remote(page, ENTER);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["retryCompletion", "dismissError"]);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

// TVPlayerErrorCard.swift:29-80 (silo-apple b4da090b).
test("a playback error is tvOS's centred card: warning triangle, heading, message, and secondary pills", async () => {
    const { page, logs } = await open();
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
        await page.addStyleTag({ content: ".player-error-card *, .player-error-card *::before { transition: none !important; }" });
        const measured = await page.evaluate(() => {
            const card = document.querySelector<HTMLElement>(".player-error-card");
            const mark = document.querySelector<HTMLElement>(".player-error-mark");
            const heading = document.querySelector<HTMLElement>(".player-error-wall .player-title");
            const copy = document.querySelector<HTMLElement>(".player-error-text");
            const actions = document.querySelector<HTMLElement>(".player-error-actions");
            const retry = document.querySelector<HTMLElement>('[data-focus="settings-retry"]');
            const back = document.querySelector<HTMLElement>('[data-focus="back"]');
            if (card === null || mark === null || heading === null || copy === null || actions === null || retry === null || back === null) return undefined;
            const box = (node: Element) => node.getBoundingClientRect();
            const style = (node: Element) => getComputedStyle(node);
            const pill = (node: HTMLElement) => ({
                height: node.offsetHeight,
                size: style(node).fontSize,
                weight: style(node).fontWeight,
                background: style(node).backgroundColor,
                color: style(node).color,
                radius: style(node).borderRadius,
                padding: style(node).paddingLeft,
                minWidth: style(node).minWidth,
                transform: style(node).transform,
                shadow: style(node).boxShadow,
                symbol: node.querySelector(".player-button-symbol svg") !== null,
                label: node.textContent,
            });
            const cardBox = box(card);
            return {
                card: {
                    width: cardBox.width,
                    centreX: (cardBox.left + cardBox.right) / 2,
                    centreY: Math.round((cardBox.top + cardBox.bottom) / 2),
                    radius: style(card).borderRadius,
                    padding: [style(card).paddingTop, style(card).paddingLeft],
                    background: style(card).backgroundColor,
                    blur: style(card).backdropFilter,
                    shadow: style(card).boxShadow,
                },
                mark: { width: box(mark).width, height: box(mark).height, color: style(mark).color, top: box(mark).top - cardBox.top },
                heading: { text: heading.textContent, size: style(heading).fontSize, weight: style(heading).fontWeight, color: style(heading).color, gap: box(heading).top - box(mark).bottom },
                copy: { size: style(copy).fontSize, weight: style(copy).fontWeight, color: style(copy).color, align: style(copy).textAlign, gap: box(copy).top - box(heading).bottom },
                actions: { gap: style(actions).gap, direction: style(actions).flexDirection, above: box(actions).top - box(copy).bottom, below: cardBox.bottom - box(actions).bottom },
                rowGap: back.offsetLeft - (retry.offsetLeft + retry.offsetWidth),
                retry: pill(retry),
                back: pill(back),
            };
        });
        assert.deepEqual(measured, {
            card: {
                width: 960,
                centreX: 960,
                centreY: 540,
                radius: "28px",
                padding: ["52px", "64px"],
                background: "rgba(32, 32, 32, 0.37)",
                blur: "blur(30px)",
                shadow: "rgba(255, 255, 255, 0.18) 0px 0px 0px 1px inset, rgba(0, 0, 0, 0.6) 0px 14px 26px 0px",
            },
            mark: { width: 52, height: 52, color: "rgb(255, 193, 7)", top: 52 },
            heading: { text: "Can’t play this title", size: capped(34), weight: "600", color: "rgb(255, 255, 255)", gap: 18 },
            copy: { size: capped(26), weight: "400", color: "rgba(255, 255, 255, 0.65)", align: "center", gap: 18 },
            actions: { gap: "24px", direction: "row", above: 36, below: 52 },
            rowGap: 24,
            retry: {
                height: 76,
                size: capped(26),
                weight: "600",
                background: "rgb(255, 255, 255)",
                color: "rgb(0, 0, 0)",
                radius: "38px",
                padding: "40px",
                minWidth: "200px",
                transform: "matrix(1.06, 0, 0, 1.06, 0, 0)",
                shadow: "rgba(0, 0, 0, 0.36) 0px 10px 20px 0px",
                symbol: true,
                label: "Retry",
            },
            back: {
                height: 76,
                size: capped(26),
                weight: "600",
                background: "rgba(0, 0, 0, 0.52)",
                color: "rgb(255, 255, 255)",
                radius: "38px",
                padding: "40px",
                minWidth: "200px",
                transform: "none",
                shadow: "rgba(0, 0, 0, 0.18) 0px 2px 4px 0px",
                symbol: true,
                label: "Go Back",
            },
        });
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

// TVPlayerErrorCard.onAppear seeds focus each time the card mounts, so a Retry that fails again lands on Retry, not on a pill held before.
test("the error card seeds its focus on every appearance: Retry when offered, else Go Back", async () => {
    const { page } = await open();
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
        assert.equal(await focused(page), "settings-retry");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network", noResponse: true }, retryable: true });
        assert.equal(await focused(page), "back", "a held pill keeps focus while the card stays up");
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
        assert.equal(await focused(page), "settings-retry", "a Retry that fails again lands on Retry");
        await show(page, { phase: "loading", title: "The Movie" });
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: false });
        assert.equal(await page.locator('[data-focus="settings-retry"]').isVisible(), false);
        assert.equal(await focused(page), "back", "with no Retry, Go Back takes focus");
        // Up Next's Exit Playback is the same button as Go Back: holding it when playback fails is not a choice made on the card.
        await show(page, { ...playing(TRACKS), upNext: { next: { contentId: "next", fileId: "43", title: "Next", startSeconds: 0, episode: true }, deck: [], countdown: 30, status: "Up Next" } });
        await page.locator('[data-focus="back"]').focus();
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        assert.equal(await focused(page), "settings-retry", "the card seeds Retry over a pill Up Next left focused");
    } finally {
        await page.close();
    }
});

// TVPlayerErrorCard's scenePhase handler: a Watch Party player stays open through TV sleep, which drops focus.
test("the error card refocuses its initial pill after the TV wakes with nothing focused, and leaves a held pill alone", async () => {
    const { page } = await open();
    const visibility = (hidden: boolean): Promise<void> => page.evaluate((hidden) => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    try {
        await show(page, { phase: "error", title: "The Movie", error: { kind: "server" }, retryable: true });
        await visibility(true);
        await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
        assert.equal(await focused(page), null);
        await visibility(false);
        assert.equal(await focused(page), "settings-retry");
        await remote(page, RIGHT);
        await visibility(true);
        await visibility(false);
        assert.equal(await focused(page), "back");
        assert.deepEqual(await commands(page), ["restore", "restore"]);
    } finally {
        await page.close();
    }
});

test("the AVPlay object stays hidden so its browser placeholder cannot cover native video", async () => {
    const { page } = await open();
    try {
        const surface = page.locator("object.player-video");
        assert.equal(await surface.count(), 1, "AVPlay retains its object");
        assert.equal(await surface.evaluate((node) => getComputedStyle(node).visibility), "hidden");
        await show(page, { phase: "playing", title: "The Movie", positionSeconds: 60, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: NO_TRACKS });
        assert.equal(await surface.evaluate((node) => getComputedStyle(node).visibility), "hidden");
        assert.equal(await page.locator(".player-overlay").isVisible(), true);
    } finally {
        await page.close();
    }
});

test("teardown removes only the player's own node and stops listening for keys", async () => {
    const { page } = await open();
    try {
        await page.evaluate(() => window.player.destroy());
        assert.equal(await page.locator("[data-screen=player]").count(), 0);
        assert.equal(await page.locator("#sibling").count(), 1);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), []);
    } finally {
        await page.close();
    }
});

const menuShown = (page: Page): Promise<boolean> => page.locator(".player-menu").isVisible();
/** innerText puts a blank line after paragraphs; compare lines only. */
const lines = async (page: Page, selector: string): Promise<string> => (await text(page, selector)).replace(/\n+/g, "\n");

test("transport offers direct Audio, Subtitles and Playback buttons, keeps the timeline visible, and restores opener focus", async () => {
    const { page } = await open();
    const hud = { chapters: [{ title: "Opening", seconds: 0 }], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud });
        const buttons = page.locator(".player-transport .player-transport-label:not([hidden])");
        assert.deepEqual(await buttons.allTextContents(), ["Pause", "Subtitles", "Audio", "Playback"]);
        assert.equal(await page.getByRole("button", { name: "Playback Menu", exact: true }).count(), 0);

        await page.getByRole("button", { name: "Audio", exact: true }).click();
        assert.equal(await menuShown(page), true);
        assert.equal(await page.locator(".player-bar").isVisible(), true);
        assert.equal(await page.locator(".player-time").isVisible(), true);
        assert.equal(await page.locator(".player-transport").isVisible(), true);
        const audio = page.locator('.player-transport [data-focus="audio"]');
        assert.equal(await audio.getAttribute("aria-expanded"), "true");
        assert.equal(await audio.evaluate(button => getComputedStyle(button).backgroundColor), "rgba(255, 255, 255, 0.26)");
        await page.locator('[data-focus="pause"]').focus();
        assert.equal(await focused(page), "file:42:audio:0");
        await remote(page, BACK);
        assert.equal(await focused(page), "audio");
        assert.equal(await audio.getAttribute("aria-expanded"), "false");

        await page.getByRole("button", { name: "Subtitles", exact: true }).click();
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitles");

        await page.getByRole("button", { name: "Playback", exact: true }).click();
        assert.equal(await focused(page), "playback-chapters");
        assert.equal(await page.locator('[data-focus="playback-info"]').count(), 1);
        assert.equal(await page.locator('[data-focus="playback-stats"]').count(), 1);
    } finally {
        await page.close();
    }
});

test("a changing audio list keeps the focused track or falls back to the selection, then Play/Pause", async () => {
    const { page } = await open();
    try {
        const choices = ["a", "b", "c"].map(id => ({ id, label: id.toUpperCase() }));
        const audio = (items: typeof choices) => playing({ ...TRACKS, audio: { state: "ready", choices: items }, selectedAudioId: "b" });
        await show(page, audio(choices));
        await openTransport(page, "audio");
        assert.equal(await focused(page), "b");
        await remote(page, DOWN);
        await show(page, audio([...choices].reverse()));
        assert.equal(await focused(page), "c");
        await show(page, audio(choices.slice(0, 2)));
        assert.equal(await focused(page), "b");
        await page.clock.runFor(6000);
        await show(page, audio(choices.slice(1, 2)));
        assert.equal(await menuShown(page), false);
        assert.equal(await page.locator('[data-focus="audio"]').isVisible(), false);
        assert.equal(await page.locator(".player-overlay-hidden").count(), 0);
        assert.equal(await focused(page), "pause");
        await remote(page, DOWN);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitles");
        await show(page, playing(NO_TRACKS));
        assert.equal(await focused(page), "pause", "a focused transport button can disappear too");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a trackless AI menu remains available until its last source disappears", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...aiTracks(), subtitles: [] }));
        await openTransport(page, "subtitles");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "ai-menu");
        await show(page, playing(NO_TRACKS));
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await page.locator(".player-transport-label:not([hidden])").allTextContents(), ["Pause", "Playback"]);
    } finally { await page.close(); }
});

test("when Chapters disappears its detail returns to Info in Playback", async () => {
    const { page } = await open();
    try {
        const hud = { chapters: [{ title: "Opening", seconds: 0 }], chapterState: "ready" as const, stats: STATS, speeds: [], aspects: [], speed: undefined, aspect: undefined, busy: false };
        await show(page, { ...playing(TRACKS), hud });
        await openDetail(page, "chapters");
        assert.equal(await focused(page), "chapter:0");
        await show(page, { ...playing(TRACKS), hud: { ...hud, chapters: [] } });
        assert.equal(await focused(page), "playback-info");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback");
    } finally { await page.close(); }
});

test("Info sizes to its content at 1100 wide and the clock is elapsed and remaining", async () => {
    const { page } = await open();
    try {
        const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "1080p-medium", label: "1080p Medium (6 Mbps)" }], selectedId: "auto" };
        await show(page, playing({ ...TRACKS, quality }));
        const elapsed = page.locator(".player-time-elapsed");
        const remaining = page.locator(".player-time-remaining");
        assert.equal(await elapsed.innerText(), "12:34");
        assert.equal(await remaining.innerText(), "−1:47:26");
        assert.match(await page.locator(".player-ends").innerText(), /^Ends \d{1,2}:\d{2}\s?[AP]M$/);
        await page.locator(".player-bar").focus();
        const puck = await page.locator(".player-puck").evaluate((node) => {
            const style = getComputedStyle(node);
            const box = node.getBoundingClientRect();
            return { width: box.width, height: box.height, color: style.backgroundColor, shown: style.display !== "none" };
        });
        assert.equal(puck.shown, true);
        assert.equal(puck.width, 30);
        assert.equal(puck.height, 30);
        assert.equal(puck.color, "rgb(255, 255, 255)");
        await openDetail(page, "info");
        const panel = await page.locator(".player-menu").evaluate((node) => {
            const style = getComputedStyle(node);
            const box = node.getBoundingClientRect();
            const glass = getComputedStyle(node, "::before");
            return { width: box.width, height: box.height, radius: style.borderTopLeftRadius, shadow: glass.boxShadow };
        });
        assert.equal(panel.width, 1100);
        assert.equal(Math.round(panel.height), 166);
        assert.equal(panel.radius, "28px");
        // Apple's 14% stroke is an overlay, so it is drawn as an inset ring rather than a layout border.
        assert.match(panel.shadow, /rgba\(255, 255, 255, 0\.14\) 0px 0px 0px 1px inset/);
        assert.match(panel.shadow, /rgba\(0, 0, 0, 0\.5\)/);
        assert.equal(await page.getByRole("tablist").count(), 0);
        for (const selector of [".player-overlay .player-title", ".player-bar", ".player-time", ".player-transport"]) {
            assert.equal(await page.locator(selector).isVisible(), false, selector);
        }
        await remote(page, BACK);
        assert.equal(await focused(page), "playback-info");
        assert.equal(await page.locator(".player-transport").isVisible(), true);
    } finally {
        await page.close();
    }
});

test("audio and quality stay disabled while a subtitle report is pending", async () => {
    const { page } = await open();
    try {
        const tracks: TrackView = {
            ...TRACKS,
            reporting: true,
            quality: { choices: [{ id: "auto", label: "Auto" }, { id: "1080p", label: "1080p" }], selectedId: "auto" },
        };
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        assert.equal(await page.locator('[data-focus="subtitles-off"]').getAttribute("aria-disabled"), "false");
        await remote(page, BACK);
        await remote(page, BACK);
        await openTransport(page, "playback");
        assert.equal(await page.locator('[data-focus="video-quality"]').getAttribute("aria-disabled"), "true");
        await remote(page, BACK);
        await openTransport(page, "audio");
        assert.equal(await page.locator('[data-focus="file:42:audio:1"]').getAttribute("aria-disabled"), "true");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), [], "a disabled audio row does not select");
        // A press made while the row is disabled stays inert when the report ends before its release.
        const row = await focused(page);
        await keyEvent(page, "keydown", ENTER);
        await show(page, playing({ ...tracks, reporting: false }));
        assert.equal(await focused(page), row);
        assert.equal(await page.locator(`[data-focus="${row}"]`).getAttribute("aria-disabled"), "false");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "the release of a press made while disabled selects nothing");
        await remote(page, ENTER);
        assert.equal((await commands(page)).length, 1, "a fresh press on the enabled row selects it");
    } finally { await page.close(); }
});

test("a Select held on an audio row that a repaint disables is cancelled, even if the row enables again before release", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        await remote(page, DOWN);
        const row = await focused(page);
        assert.equal(await page.locator(`[data-focus="${row}"]`).getAttribute("aria-disabled"), "false");
        await keyEvent(page, "keydown", ENTER);
        await show(page, playing({ ...TRACKS, reporting: true }));
        assert.equal(await page.locator(`[data-focus="${row}"]`).getAttribute("aria-disabled"), "true");
        await show(page, playing({ ...TRACKS, reporting: false }));
        assert.equal(await focused(page), row);
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "the press ended when its row was disabled");
    } finally { await page.close(); }
});

test("a Select held through a silent disabled menu replacement stays cancelled after the row enables", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        await remote(page, DOWN);
        const row = await focused(page);
        const original = await page.locator(`[data-focus="${row}"]`).elementHandle();
        assert.ok(original);
        // Model an engine that removes the focused row without firing focusout.
        await page.evaluate(() => window.addEventListener("focusout", event => event.stopImmediatePropagation(), true));
        await keyEvent(page, "keydown", ENTER);
        await show(page, playing({ ...TRACKS, reporting: true }));
        assert.equal(await original.evaluate(node => node.isConnected), false, "the held row was replaced");
        assert.equal(await focused(page), row);
        assert.equal(await page.locator(`[data-focus="${row}"]`).getAttribute("aria-disabled"), "true");
        await show(page, playing({ ...TRACKS, reporting: false }));
        assert.equal(await focused(page), row);
        assert.equal(await page.locator(`[data-focus="${row}"]`).getAttribute("aria-disabled"), "false");
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), [], "the disabled replacement ended the held press");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), [`selectAudio ${row}`], "a fresh press still selects the enabled row");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Audio and subtitle pickers focus the current track and close on a choice", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        assert.equal(await page.locator(".player-hint").count(), 0);
        assert.equal(await page.getByRole("button", { name: "Audio", exact: true }).count(), 1);
        assert.equal(await menuShown(page), false);
        await page.getByRole("button", { name: "Audio", exact: true }).click();
        assert.equal(await menuShown(page), true);
        await remote(page, BACK);
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "audio");
        await openTransport(page, "audio");
        assert.equal(await menuShown(page), true);
        assert.equal(await focused(page), "file:42:audio:0");
        assert.equal(await text(page, ".player-menu-audio"), "AUDIO\nEnglish · 5.1 · EAC3\nJapanese · Stereo · AAC");
        assert.equal(await page.locator('[data-focus="file:42:audio:0"]').getAttribute("aria-pressed"), "true");
        await capture(page, "player-tracks-menu");

        await remote(page, UP);
        assert.equal(await focused(page), "file:42:audio:0");
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:audio:1");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "file:42:audio:1", "Right stays in the Audio list");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "audio");
        await remote(page, LEFT);
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles-off");
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:subtitle:1");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles");
        assert.equal(await menuShown(page), false);
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:1" }));
        await remote(page, ENTER);
        await remote(page, ENTER);
        assert.equal(await focused(page), "file:42:subtitle:1");
        await remote(page, UP);
        await remote(page, UP);
        assert.equal(await focused(page), "subtitles-off");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "subtitles");
        await remote(page, RIGHT);
        await remote(page, ENTER);
        assert.equal(await focused(page), "file:42:audio:0");
        await remote(page, BACK);
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "audio");
        await remote(page, UP);
        assert.equal(await focused(page), "position");
        assert.deepEqual(await commands(page), ["selectAudio file:42:audio:1", "selectSubtitle file:42:subtitle:1", "selectSubtitle off"]);

        await remote(page, ENTER);
        await remote(page, BACK);
        await remote(page, BACK);
        await remote(page, BACK);
        // Old commands were togglePause then one Back that left playback. Select now pauses into timeline scrub, so the first Back cancels that scrub.
        // The harness view stays playing, so the second Back takes the controls down and the third leaves.
        assert.deepEqual((await commands(page)).slice(3), ["setPaused true", "back"], "closed again, the keys drive playback");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("Apple closes the HUD after an Audio choice and after a primary subtitle choice", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "audio");
        assert.deepEqual(await commands(page), ["selectAudio file:42:audio:1"]);

        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        assert.equal(await text(page, ".player-status"), "Changing track");
        await show(page, playing({ ...TRACKS, change: { state: "refused", message: "Track unavailable" } }));
        assert.match(await text(page, ".player-status"), /Track unavailable/);
        assert.equal(await focused(page), "audio");
        await show(page, playing(TRACKS));
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles-off");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "subtitles");
        assert.deepEqual(await commands(page), ["selectAudio file:42:audio:1", "selectSubtitle file:42:subtitle:0"]);
    } finally { await page.close(); }
});

test("a slow track change and its refusal remain visible after the controls hide", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        await remote(page, DOWN);
        await remote(page, ENTER);
        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-status"), "Changing track");
        await remote(page, BACK);
        assert.equal(await focused(page), "audio");
        await page.clock.runFor(6000);
        assert.equal(await page.locator(".player-status").isVisible(), true, "a pending change outlasts the transport");
        await show(page, playing({ ...TRACKS, change: { state: "refused", message: "Track unavailable" } }));
        assert.match(await text(page, ".player-status"), /Track unavailable/);
        assert.equal(await page.locator(".player-status").isVisible(), true, "the refusal shows over hidden controls");
        await page.clock.runFor(5000);
        assert.equal(await page.locator(".player-status").isVisible(), false);
    } finally { await page.close(); }
});

test("choosing the audio track already in use does not show an old refusal again", async () => {
    const { page } = await open();
    const refused = { ...TRACKS, change: { state: "refused" as const, message: "Track unavailable" } };
    try {
        await show(page, playing(refused));
        await openTransport(page, "audio");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), false);
        await show(page, playing(refused));
        assert.equal(await page.locator(".player-status").isVisible(), false, "no request was sent, so there is no result");
        assert.equal(await focused(page), "audio");
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, ENTER);
        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        await show(page, playing(refused));
        assert.match(await text(page, ".player-status"), /Track unavailable/, "the same refusal of a new choice still shows");
        assert.equal(await page.locator(".player-status").isVisible(), true);
    } finally { await page.close(); }
});

test("the transport skips Audio while its choices are loading (#780)", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...TRACKS, audio: { state: "loading" } }));
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, BACK);
        await remote(page, LEFT);
        assert.equal(await focused(page), "pause");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitles");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "playback");
        await remote(page, ENTER);
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-aspect");
    } finally { await page.close(); }
});

test("the menu hides Audio until tracks exist and shows track changes, refusals and notices (#780)", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing({ ...TRACKS, audio: { state: "loading" } }));
        await openTransport(page, "playback");
        const controls = () => page.locator(".player-transport-label:not([hidden])").allTextContents();
        assert.deepEqual(await controls(), ["Pause", "Subtitles", "Playback"], "Audio is hidden while loading");
        assert.equal(await focused(page), "playback-info");

        await show(page, playing({ ...TRACKS, audio: { state: "failed" } }));
        assert.deepEqual(await controls(), ["Pause", "Subtitles", "Playback"], "Audio stays hidden on load failure");
        await remote(page, BACK);
        await openTransport(page, "playback");
        assert.deepEqual(await commands(page), ["retryTrackInfo"], "reopening Playback retries a failed inventory read");

        await show(page, playing(TRACKS));
        assert.deepEqual(await controls(), ["Pause", "Subtitles", "Audio", "Playback"]);
        assert.equal(await focused(page), "playback-info");

        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        assert.equal(await text(page, ".player-menu-status"), "Changing track");
        assert.equal(await page.locator('[data-focus="playback-info"]').getAttribute("aria-disabled"), "false", "Info stays available during a track change");
        await remote(page, ENTER);
        assert.equal(await focused(page), "info");
        await remote(page, BACK);
        // Above the panel the status sits over video, so it carries Apple's non-sampling HUD fill to stay readable on bright frames.
        const plate = await page.locator(".player-menu-status").evaluate((node) => {
            const style = getComputedStyle(node);
            const box = node.getBoundingClientRect();
            const panel = document.querySelector(".player-menu")!.getBoundingClientRect();
            return { fill: style.backgroundColor, top: box.top, bottom: box.bottom, panelTop: panel.top, width: box.width };
        });
        assert.equal(plate.fill, "rgba(26, 26, 26, 0.88)");
        assert.ok(plate.top > 0 && plate.bottom <= plate.panelTop && plate.width < 1044, "a plate above the panel, sized to its text");
        // Three lines of notices show in full: the remote cannot scroll the plate while focus stays on the menu.
        await show(page, playing({ ...TRACKS, notices: ["Subtitles are burned into the video while this version plays, so their style and timing follow the server's render. ".repeat(3).trim()] }));
        const fit = await page.locator(".player-menu-status").evaluate((node) => ({ scroll: node.scrollHeight, client: node.clientHeight, rows: Math.round((node.clientHeight - 12) / parseFloat(getComputedStyle(node).lineHeight)) }));
        assert.ok(fit.scroll <= fit.client, `three lines fit without clipping (${fit.scroll} > ${fit.client})`);
        assert.equal(fit.rows, 3);
        await show(page, playing({ ...TRACKS, change: { state: "refused", message: "The selected subtitle source cannot be burned in by the installed transport." } }));
        assert.equal(await text(page, ".player-menu-status"), "Not available: The selected subtitle source cannot be burned in by the installed transport.");
        await show(page, playing({ ...TRACKS, change: { state: "failed" } }));
        assert.equal(await text(page, ".player-menu-status"), "Couldn't change the track. Try again.");
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:2", subtitleMode: "burn_in", notices: ["Subtitles are burned into the video."] }));
        assert.equal(await text(page, ".player-menu-status"), "Subtitles are burned into the video.");
        await capture(page, "player-tracks-burned-in");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("long track lists scroll within the panel and keep the focused choice and status visible", async () => {
    const { page } = await open();
    try {
        const subtitles = Array.from({ length: 12 }, (_, n) => ({ id: `file:42:subtitle:${n}`, label: `Subtitle ${n + 1}` }));
        await show(page, playing({ ...TRACKS, subtitles, change: { state: "failed" } }));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        for (let i = 0; i < subtitles.length; i += 1) {
            await remote(page, DOWN);
        }
        assert.equal(await focused(page), "file:42:subtitle:11");
        await page.clock.resume();
        await page.waitForFunction(() => {
            const list = document.querySelector(".player-menu-subtitles");
            const focus = document.activeElement;
            if (list === null || focus === null) {
                return false;
            }
            const bounds = list.getBoundingClientRect();
            const item = focus.getBoundingClientRect();
            return item.top >= bounds.top && item.bottom <= bounds.bottom;
        });
        const geometry = await page.evaluate(() => {
            const player = document.querySelector(".player");
            const list = document.querySelector(".player-menu-subtitles");
            const status = document.querySelector(".player-menu-status");
            const focus = document.activeElement;
            if (!(player instanceof HTMLElement) || !(list instanceof HTMLElement) || status === null || focus === null) {
                throw new Error("Missing track menu");
            }
            return { playerScroll: player.scrollTop, listScroll: list.scrollTop, list: list.getBoundingClientRect().toJSON(), status: status.getBoundingClientRect().toJSON(), focus: focus.getBoundingClientRect().toJSON() };
        });
        assert.equal(geometry.playerScroll, 0, "the player surface must not scroll");
        assert.ok(geometry.listScroll > 0, "only the track list scrolls");
        assert.ok(geometry.focus.top >= geometry.list.top && geometry.focus.bottom <= geometry.list.bottom, "focused choice stays inside the list");
        assert.ok(geometry.status.bottom <= geometry.list.top && geometry.status.top >= 0, "status remains above the list and on screen");
        await capture(page, "player-tracks-overflow");
    } finally {
        await page.close();
    }
});

test("an update keeps focus on the same track; leaving playback closes the menu", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:subtitle:2");
        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        assert.equal(await focused(page), "file:42:subtitle:2");
        await show(page, playing({ ...TRACKS, subtitles: TRACKS.subtitles.slice(0, 2) }));
        assert.equal(await focused(page), "subtitles-off", "a track that disappears hands focus to the current choice");
        await show(page, { phase: "loading", title: "The Movie" });
        assert.equal(await menuShown(page), false);
        assert.equal(await focused(page), "player");
        await show(page, playing(TRACKS));
        assert.equal(await menuShown(page), false, "the menu stays closed until asked for again");
    } finally {
        await page.close();
    }
});

test("hiding suspends playback and showing restores it, without a restart notice", async () => {
    const videoDir = process.env.PLAYER_VIDEO_DIR;
    const { page, logs } = await open(false, videoDir);
    const hold = async (): Promise<void> => {
        if (videoDir !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, 700));
        }
    };
    try {
        await show(page, { phase: "playing", title: "The Movie", positionSeconds: 30, durationSeconds: 7200, buffering: false, seekIntervals: { backward: 10, forward: 10 }, tracks: NO_TRACKS });
        await hold();
        await capture(page, "player-before-hide");
        await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        assert.deepEqual(await commands(page), ["suspend"]);
        assert.equal(await page.locator(".player-error").isVisible(), false);
        await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        assert.deepEqual(await commands(page), ["suspend", "restore"]);
        // Suspension put the controls away.
        assert.equal(await focused(page), "player");
        await show(page, { phase: "loading", title: "The Movie", detail: "restoring" });
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await text(page, ".player-alert-notice .player-alert-title"), "Reconnecting…");
        assert.equal(await text(page, ".player-alert-notice .player-alert-detail"), "The connection to the server was lost. Playback will continue where you left off.");
        await hold();
        await capture(page, "player-restoring");
        await show(page, { phase: "loading", title: "The Movie", detail: "reconnecting" });
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await text(page, ".player-alert-notice .player-alert-title"), "Reconnecting…");
        assert.equal(await text(page, ".player-alert-notice .player-alert-detail"), "The connection to the server was lost. Playback will continue where you left off.");
        await hold();
        await capture(page, "player-reconnecting");
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        assert.equal(await text(page, ".player-error-text"), CONNECTION_LOST);
        assert.equal(await page.getByRole("button", { name: "Try again", exact: true }).isVisible(), true);
        await hold();
        await capture(page, "player-connection-lost");
        await page.evaluate(() => {
            window.player.destroy();
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        assert.deepEqual(await commands(page), ["suspend", "restore"], "retired screen ignores visibility");
        assert.deepEqual(logs, []);
    } finally {
        const video = page.video();
        await page.close();
        if (video !== null && videoDir !== undefined) {
            await video.saveAs(`${videoDir}/player-recovery.webm`);
        }
    }
});

test("a screen mounted while hidden suspends its loading attempt and restores when shown", async () => {
    const { page, logs } = await open(true);
    try {
        assert.deepEqual(await commands(page), ["suspend"]);
        await page.clock.runFor(500);
        assert.equal(await page.locator(".player-spinner:not([hidden])").isVisible(), true);
        assert.equal(await page.locator(".player-status").isVisible(), false);
        assert.equal(await page.locator(".player-error").isVisible(), false);
        await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        assert.deepEqual(await commands(page), ["suspend", "restore"]);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("quality is server-gated, remote reachable and reports pending/refused state without stealing focus", async () => {
    const { page, logs } = await open();
    const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "future-rung", label: "Server Quality" }], selectedId: "auto" };
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "playback");
        await remote(page, DOWN);
        assert.equal(await page.locator('[data-focus="video-empty"]').count(), 0);
        assert.equal(await page.getByText("No video controls available for this stream.").count(), 0);
        assert.equal(await focused(page), "video-aspect", "Video opens on Aspect when quality has no choice");
        assert.equal(await page.locator('[data-focus="video-aspect"]').getAttribute("aria-disabled"), "true");
        assert.equal(await page.locator('[data-focus="video-speed"]').getAttribute("aria-disabled"), "true");
        assert.equal(await page.locator('[data-focus="auto-next"]').count(), 0, "no switch without automatic prompts");
        await show(page, playing({ ...TRACKS, quality }));
        assert.equal(await focused(page), "video-aspect", "Aspect keeps focus when Quality arrives above it");
        await remote(page, UP);
        assert.equal(await focused(page), "video-quality");
        assert.equal(await text(page, '[data-focus="video-quality"]'), "Quality\nAuto");
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-quality .player-menu-picker-title"), "Quality");
        assert.equal(await focused(page), "subtitle-picker:auto");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-picker:future-rung");
        assert.equal(await page.locator(".player-menu-picker .player-choice").last().innerText(), "Server Quality");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["selectQuality future-rung"]);
        assert.equal(await focused(page), "playback");
        assert.equal(await menuShown(page), false);
        await show(page, playing({ ...TRACKS, quality, change: { state: "changing", kind: "quality" } }));
        assert.equal(await text(page, ".player-status"), "Changing quality");
        await remote(page, ENTER);
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-quality");
        await remote(page, ENTER);
        assert.equal(await focused(page), "video-quality", "a running switch cannot open another picker");
        assert.equal(await text(page, '[data-focus="video-quality"]'), "Quality\nSwitching...");
        assert.equal(await text(page, ".player-menu-status"), "Changing quality");
        await show(page, playing({ ...TRACKS, quality, change: { state: "refused", message: "This quality is unavailable." } }));
        assert.equal(await text(page, ".player-quality-error"), "This quality is unavailable.");
        assert.equal(await focused(page), "video-quality");
        assert.equal(await text(page, '[data-focus="video-quality"]'), "Quality\nAuto");
        await capture(page, "player-quality-after");
        await show(page, playing({ ...TRACKS, quality: { choices: [], selectedId: undefined } }));
        assert.equal(await focused(page), "video-aspect", "disappearing quality hands focus to Aspect");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("long server quality lists scroll within the menu with focus and status kept on screen", async () => {
    const { page, logs } = await open();
    const quality = { choices: [{ id: "auto", label: "Auto" }, ...Array.from({ length: 16 }, (_, index) => ({ id: `rung-${index}`, label: `Server quality ${index + 1} with a longer label` }))], selectedId: "auto" };
    try {
        await show(page, playing({ ...TRACKS, quality }));
        await openTransport(page, "playback");
        await remote(page, DOWN);
        await remote(page, ENTER);
        for (let index = 0; index < 16; index++) await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-picker:rung-15");
        await page.clock.resume();
        await page.waitForFunction(() => {
            const options = document.querySelector(".player-menu-picker-options");
            const focus = document.activeElement;
            if (options === null || focus === null) return false;
            const bounds = options.getBoundingClientRect();
            const item = focus.getBoundingClientRect();
            return item.top >= bounds.top && item.bottom <= bounds.bottom;
        });
        const geometry = await page.evaluate(() => {
            const panel = document.querySelector(".player-menu");
            const picker = document.querySelector(".player-menu-picker");
            const options = document.querySelector(".player-menu-picker-options");
            assertElement(panel);
            assertElement(picker);
            assertElement(options);
            return { panel: panel.getBoundingClientRect().toJSON(), picker: picker.getBoundingClientRect().toJSON(), scroll: options.scrollTop };
            function assertElement(value: Element | null): asserts value is HTMLElement {
                if (!(value instanceof HTMLElement)) throw new Error("missing element");
            }
        });
        assert.ok(geometry.scroll > 0, "only the picker's options scroll");
        assert.ok(geometry.picker.top >= geometry.panel.top && geometry.picker.bottom <= geometry.panel.bottom, "the picker stays inside the panel");
        await show(page, playing({ ...TRACKS, quality, change: { state: "changing", kind: "quality" } }));
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), [], "busy choices remain focusable but cannot send a second intent");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitle-picker:rung-15", "Right does not leave an open picker");
        await page.locator('[data-focus="subtitle-picker:rung-1"]').dispatchEvent("click");
        assert.deepEqual(await commands(page), []);
        await show(page, { phase: "loading", title: "The Movie" });
        assert.equal(await focused(page), "player");
        assert.equal(await menuShown(page), false);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("an empty audio list does not trap remote movement between Info and Subtitles", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing({ ...TRACKS, audio: { state: "ready", choices: [] }, selectedAudioId: undefined }));
        await openDetail(page, "info");
        assert.equal(await focused(page), "info");
        await remote(page, BACK);
        await stepTo(page, DOWN, "playback-stats");
        await remote(page, ENTER);
        assert.equal(await focused(page), "stats");
        await remote(page, BACK);
        await stepTo(page, UP, "video-aspect");
        assert.equal(await page.locator('[data-focus="audio"]').isVisible(), false);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), []);
        await remote(page, BACK);
        await remote(page, LEFT);
        assert.equal(await focused(page), "subtitles");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, BACK);
        await remote(page, LEFT);
        assert.equal(await focused(page), "pause");
        await remote(page, RIGHT);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "playback");
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

test("backing out of subtitle results restores the chosen language", async () => {
    const { page } = await open();
    const search = {
        offered: true, unavailableReason: "", phase: "results" as const,
        suggested: [{ code: "ja", label: "Japanese" }],
        other: [{ code: "en", label: "English" }],
        language: "ja", status: "", message: "", warnings: [], canRetry: false,
        results: [{ key: "opensubtitles:1", id: "1", provider: "opensubtitles", language: "ja", releaseName: "Example", format: "srt", score: 80, downloads: 1, hearingImpaired: false }],
        downloadingKey: undefined,
    };
    const tracks: TrackView = { ...TRACKS, subtitleTools: { search, overlay: false } };
    try {
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"search-back"}']);
        await show(page, playing({ ...tracks, subtitleTools: { search: { ...search, phase: "languages", results: [] }, overlay: false } }));
        assert.equal(await focused(page), "subtitle-language:ja");
        assert.equal(await page.locator('[data-focus="subtitle-language:ja"]').getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator('[data-focus="subtitle-language:en"]').getAttribute("aria-pressed"), "false");
    } finally { await page.close(); }
});

const CLOSED_SEARCH = { offered: true, unavailableReason: "", phase: "closed" as const, suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined };

test("subtitle search remains remote reachable without existing subtitle tracks", async () => {
    const { page } = await open();
    const tracks: TrackView = { ...TRACKS, subtitles: [], subtitleTools: {
        search: CLOSED_SEARCH,
        overlay: false,
    } };
    try {
        await show(page, playing(tracks));
        assert.equal(await page.getByRole("button", { name: "Subtitles", exact: true }).isVisible(), true);
        await openTransport(page, "subtitles");
        assert.equal(await page.locator(".player-menu-column-tracks").count(), 0);
        assert.equal(await focused(page), "subtitle-search");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"search-open"}']);
    } finally { await page.close(); }
});

test("subtitle search stays reachable under a long track list and after a preference failure", async () => {
    const { page } = await open();
    const subtitles = Array.from({ length: 12 }, (_, index) => ({ id: `file:42:subtitle:${index}`, label: `Subtitle ${index + 1}` }));
    const failed = "Could not load subtitle preferences. Reopen playback to retry.";
    const tracks: TrackView = {
        ...TRACKS,
        subtitles,
        subtitleTools: {
            search: CLOSED_SEARCH,
            display: { delay: false, styling: false, deviceScope: false, textOpacity: false, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: failed },
            overlay: true,
        },
    };
    try {
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        assert.match(await text(page, ".player-menu-status"), /Could not load subtitle preferences/);
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles-off");
        for (let index = 0; index < subtitles.length; index += 1) await remote(page, DOWN);
        assert.equal(await focused(page), `file:42:subtitle:${subtitles.length - 1}`);
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-search", "Down continues into OPTIONS");
        assert.equal(await page.locator('[data-focus="subtitle-search"]').getAttribute("aria-disabled"), "false");
        await page.clock.resume();
        await page.waitForFunction(() => {
            const list = document.querySelector(".player-menu-subtitles");
            const focus = document.activeElement;
            if (list === null || focus === null) return false;
            const bounds = list.getBoundingClientRect();
            const item = focus.getBoundingClientRect();
            return item.top >= bounds.top && item.bottom <= bounds.bottom;
        });
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"search-open"}']);
    } finally { await page.close(); }
});

test("the player lists the active HDR level first and removes Brightness when AVPlay takes over", async () => {
    const { page } = await open();
    const display = { delay: false, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" };
    const tools = {
        search: { offered: false, unavailableReason: "", phase: "closed" as const, suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
        display, overlay: true,
    };
    try {
        await show(page, playing({ ...TRACKS, subtitleTools: tools }));
        await openTransport(page, "subtitles");
        const button = page.locator('[data-focus="subtitle-brightness"]');
        assert.equal(await button.count(), 0, "no setting on this Server");
        const brightness = { range: "hdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
        await show(page, playing({ ...TRACKS, subtitleTools: { ...tools, display: { ...display, brightness } } }));
        assert.equal(await button.locator(".player-choice-detail").textContent(), "HDR · 40%");
        await show(page, playing({ ...TRACKS, subtitleTools: { ...tools, display: { ...display, styling: false, brightness } } }));
        assert.equal(await page.locator('[data-focus="subtitle-device"]').getAttribute("aria-pressed"), "false", "Brightness alone still offers the TV switch");
        await show(page, playing({ ...TRACKS, subtitleTools: { ...tools, display: { ...display, brightness } } }));
        await button.focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-brightness:hdr");
        assert.equal(await page.locator('.player-appearance-dialog [data-focus="subtitle-device"]').getAttribute("aria-pressed"), "false");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitle-brightness:hdr", "Right does not leave Brightness");
        await page.locator('[data-focus="subtitle-brightness-close"]').focus();
        await remote(page, ENTER);
        await page.locator('[data-focus="subtitle-device"]').focus();
        await remote(page, ENTER);
        const toggled = ['subtitleTool {"kind":"device","enabled":true}'];
        assert.deepEqual(await commands(page), toggled);
        assert.equal(await focused(page), "subtitle-device", "focus stays on the unified switch after toggling it");
        await show(page, playing({ ...TRACKS, subtitleTools: { ...tools, display: { ...display, deviceOverride: true, brightness: { ...brightness, deviceOverride: true } } } }));
        assert.equal(await focused(page), "subtitle-device", "a refreshed on state keeps focus on the unified switch");
        assert.equal(await page.locator('[data-focus="subtitle-device"]').getAttribute("aria-pressed"), "true");
        await remote(page, ENTER);
        toggled.push('subtitleTool {"kind":"device","enabled":false}');
        assert.deepEqual(await commands(page), toggled);
        assert.equal(await focused(page), "subtitle-device");
        await page.locator('[data-focus="subtitle-brightness"]').focus();
        await remote(page, ENTER);
        await page.locator('[data-focus="subtitle-brightness:hdr"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-picker:40");
        await show(page, playing({ ...TRACKS, subtitleTools: { ...tools, overlay: false } }));
        assert.equal(await button.count(), 0);
        assert.equal(await page.locator(".player-menu-picker, .player-appearance-dialog").count(), 0);
        const landed = await focused(page);
        assert.equal(landed, "subtitle-primary");
        assert.equal(await page.locator(`.player-menu [data-focus="${landed}"]:visible`).count(), 1, `focus stays in the panel, on ${landed}`);
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles-off");
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:subtitle:0", "the remote still moves");
        assert.deepEqual(await commands(page), toggled);
    } finally { await page.close(); }
});

test("an open picker keeps focus until Back closes it onto its row", async () => {
    const { page } = await open();
    const tracks: TrackView = { ...TRACKS, subtitleTools: {
        search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
        display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
        overlay: true,
    } };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        await page.locator('[data-focus="subtitle-delay"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-picker:0");
        const offset = await page.locator(".player-menu-picker-options").evaluate(node => {
            const pane = node.getBoundingClientRect();
            const option = document.activeElement!.getBoundingClientRect();
            return option.y + option.height / 2 - (pane.y + pane.height / 2);
        });
        assert.ok(Math.abs(offset) <= 1, `the current delay opens centered, offset ${offset}`);
        assert.equal(await page.locator('[data-focus="subtitle-picker-back"]').count(), 0, "Apple's picker has no Back row");
        for (const key of [LEFT, RIGHT, UP, UP, UP, UP, UP]) await remote(page, key);
        assert.match(await focused(page) ?? "", /^subtitle-picker:/, "the transport and the hidden pane are out of reach");
        assert.equal(await page.locator(".player-menu-behind").evaluate(node => (node as HTMLElement).inert), true);
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-delay");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

for (const field of ["fontSize", "position"] as const) for (const ending of ["select", "remote-back"] as const) {
    test(`subtitle appearance ${field} picker restores its originating row after ${ending}`, async () => {
        const { page } = await open();
        const tracks: TrackView = { ...TRACKS, subtitleTools: {
            search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        } };
        try {
            await show(page, playing(tracks));
            await openTransport(page, "subtitles");
            await page.locator('[data-focus="subtitle-appearance"]').focus();
            await remote(page, ENTER);
            const trigger = `subtitle-appearance:${field}`;
            await page.locator(`[data-focus="${trigger}"]`).focus();
            await remote(page, ENTER);
            assert.equal(await focused(page), field === "fontSize" ? "subtitle-picker:large" : "subtitle-picker:bottom");
            assert.equal(await text(page, ".player-menu-subtitles .player-menu-picker-title"), field === "fontSize" ? "Subtitle Size" : "Subtitle Position");
            if (ending === "select") await remote(page, ENTER);
            else await remote(page, BACK);
            assert.equal(await focused(page), trigger);
            assert.equal(await page.locator('[data-focus="subtitle-appearance-close"]').count(), 1);
            assert.equal((await commands(page)).length, ending === "select" ? 1 : 0);
            await remote(page, BACK);
            assert.equal(await focused(page), "subtitle-appearance");
        } finally { await page.close(); }
    });
}

test("Appearance recognizes an uppercase stored color in the row and picker", async () => {
    const { page } = await open();
    try {
        const display = { ...ALL_TOOLS.display!, appearance: { ...DEFAULT_APPEARANCE, fontColor: "#FACC15" } };
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: { ...ALL_TOOLS, display } });
        await stepTo(page, DOWN, "subtitle-appearance");
        await remote(page, ENTER);
        await stepTo(page, DOWN, "subtitle-appearance:fontColor");
        const color = await text(page, '[data-focus="subtitle-appearance:fontColor"] .player-setting-value');
        await remote(page, ENTER);
        assert.deepEqual([color, await focused(page)], ["Yellow", "subtitle-picker:#facc15"]);
        assert.equal(await page.locator('[data-focus="subtitle-picker:#facc15"]').getAttribute("aria-pressed"), "true");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-appearance:fontColor");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("Appearance opens as a 720px floating dialog defaulting to Style with Apple row order, toggles, swatches, and dashes (#780)", async () => {
    const { page } = await open();
    const tracks: TrackView = {
        ...TRACKS,
        subtitleTools: {
            search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: { ...DEFAULT_APPEARANCE, backgroundStyle: "shadow", textOutline: false, backgroundOpacity: 75 }, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        },
    };
    try {
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        await page.locator('[data-focus="subtitle-appearance"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-appearance:backgroundStyle", "default focus lands on Style");
        const dialogGeometry = await page.evaluate(() => {
            const dialog = document.querySelector(".player-appearance-dialog")!.getBoundingClientRect();
            const menu = document.querySelector(".player-menu")!.getBoundingClientRect();
            const rowsEl = document.querySelector(".player-appearance-rows")!;
            return {
                width: dialog.width,
                height: dialog.height,
                top: dialog.top,
                bottom: dialog.bottom,
                menuTop: menu.top,
                menuBottom: menu.bottom,
                scrolls: rowsEl.scrollHeight > rowsEl.clientHeight,
                maxRowsHeight: getComputedStyle(rowsEl).maxHeight,
            };
        });
        assert.equal(dialogGeometry.width, 720);
        assert.ok(dialogGeometry.height <= 705, `dialog fits above the timeline: ${JSON.stringify(dialogGeometry)}`);
        assert.ok(dialogGeometry.top >= dialogGeometry.menuTop && dialogGeometry.bottom <= dialogGeometry.menuBottom, `dialog sits inside the HUD panel: ${JSON.stringify(dialogGeometry)}`);
        assert.equal(dialogGeometry.maxRowsHeight, "560px");
        assert.equal(dialogGeometry.scrolls, false, "10 appearance rows fit at the standard size");
        assert.equal(await page.locator(".player-appearance-eyebrow").textContent(), "SUBTITLE APPEARANCE");
        assert.equal(await page.locator(".player-appearance-title").textContent(), "Style and colors");
        assert.equal(await page.locator(".player-appearance-close").evaluate(node => node.getBoundingClientRect().width), 46);
        assert.equal(await page.locator('[data-focus="subtitle-appearance-back"]').count(), 0, "no Back row");
        assert.equal(await page.locator(".player-menu-behind").evaluate(node => (node as HTMLElement).inert), true, "the pane is inert while Appearance is open");
        const dialogSwatchBox = await page.locator(".player-appearance-dialog .player-color-swatch").first().boundingBox();
        assert.ok(dialogSwatchBox !== null && Math.abs(dialogSwatchBox.width - 18) < 0.5 && Math.abs(dialogSwatchBox.height - 18) < 0.5, `dialog swatch must render 18x18: ${JSON.stringify(dialogSwatchBox)}`);
        assert.equal(await page.locator(".player-appearance-dialog .player-setting-value-swatch").first().evaluate(node => getComputedStyle(node).display), "flex");
        const rows = await page.locator('.player-appearance-rows [data-focus]').evaluateAll(nodes => nodes.map(node => ({
            id: node.getAttribute("data-focus"),
            label: node.querySelector(".player-setting-label")?.textContent,
            value: node.querySelector(".player-setting-value")?.textContent,
            swatch: node.querySelector(".player-color-swatch") !== null,
            chevron: node.querySelector(".player-setting-chevron") !== null,
        })));
        assert.deepEqual(rows, [
            { id: "subtitle-appearance:backgroundStyle", label: "Style", value: "Drop Shadow", swatch: false, chevron: true },
            { id: "subtitle-appearance:fontFamily", label: "Font", value: "Sans-serif", swatch: false, chevron: true },
            { id: "subtitle-appearance:fontSize", label: "Size", value: "Large", swatch: false, chevron: true },
            { id: "subtitle-appearance:fontColor", label: "Text", value: "White", swatch: true, chevron: true },
            { id: "subtitle-appearance:textOpacity", label: "Text Opacity", value: "100%", swatch: false, chevron: true },
            { id: "subtitle-appearance:textOutline", label: "Text outline", value: "Off", swatch: false, chevron: false },
            { id: "subtitle-appearance:textOutlineColor", label: "Outline", value: "—", swatch: false, chevron: true },
            { id: "subtitle-appearance:backgroundColor", label: "Background", value: "—", swatch: false, chevron: true },
            { id: "subtitle-appearance:backgroundOpacity", label: "Opacity", value: "Off", swatch: false, chevron: true },
            { id: "subtitle-appearance:position", label: "Position", value: "Bottom", swatch: false, chevron: true },
        ]);
        // Text outline toggles directly without opening a picker.
        await page.locator('[data-focus="subtitle-appearance:textOutline"]').focus();
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-menu-picker").count(), 0);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"appearance","member":"textOutline","value":true}']);
        // Color picker renders 18px circular swatches.
        await page.locator('[data-focus="subtitle-appearance:fontColor"]').focus();
        await remote(page, ENTER);
        const swatchBox = await page.locator(".player-menu-picker .player-color-swatch").first().boundingBox();
        assert.ok(swatchBox !== null && Math.abs(swatchBox.width - 18) < 0.5 && Math.abs(swatchBox.height - 18) < 0.5, JSON.stringify(swatchBox));
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-appearance:fontColor");
        // Closing Appearance restores its row.
        await page.locator('[data-focus="subtitle-appearance-close"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-appearance");
        assert.equal(await page.locator(".player-menu-behind").count(), 0);
    } finally { await page.close(); }
});

test("subtitle search, the delay and the appearance rows are remote-operable", async () => {
    const { page, logs } = await open();
    const tracks: TrackView = {
        ...TRACKS,
        subtitleTools: {
            search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        },
    };
    try {
        await show(page, playing(tracks));
        await openTransport(page, "subtitles");
        assert.equal(await page.locator('[data-focus="subtitle-search"] .player-setting-label').textContent(), "Search Subtitles…");
        assert.match(await text(page, ".player-menu-subtitles"), /Delay[\s\S]*0 ms/);
        assert.equal(await text(page, '[data-focus="subtitle-appearance"] .player-choice-copy'), "Appearance\nLarge · Box · Bottom", "the summary is the row's second line, size first");
        assert.equal(await page.locator('[data-focus="subtitle-size"], [data-focus="subtitle-position"]').count(), 0, "Size and Position live in the Appearance pane");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-search");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-delay");
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-subtitles .player-menu-picker-title"), "Subtitle Delay");
        assert.equal(await focused(page), "subtitle-picker:0");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-picker:100");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"delay","milliseconds":100}']);
        assert.equal(await focused(page), "subtitles");
        assert.equal(await menuShown(page), false);
        assert.deepEqual(logs, []);
    } finally {
        await page.close();
    }
});

const ALL_TOOLS: NonNullable<TrackView["subtitleTools"]> = {
    search: CLOSED_SEARCH,
    display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
    overlay: true,
};

// Only the menu roots add the transport's 80/60 safe area to playerMenuPosition.
async function checkMenu(page: Page, name: string, width: number, maxHeight: number): Promise<void> {
    const { panel, timeline, transport } = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().toJSON();
        return { panel: box(".player-menu"), timeline: box(".player-bar"), transport: box(".player-transport") };
    });
    assert.equal(panel.width, width, name);
    assert.ok(panel.height > 0 && panel.height <= maxHeight && panel.top >= 0, JSON.stringify(panel));
    if (name === "info") {
        assert.deepEqual([panel.left, panel.top], [410, 60]);
        assert.deepEqual([timeline.height, transport.height], [0, 0]);
    } else {
        assert.deepEqual([panel.right, panel.bottom], [1840, 754], name);
        assert.ok(transport.height > 0 && panel.bottom < transport.top, JSON.stringify({ panel, transport }));
        assert.ok(timeline.height > 0 && panel.bottom < timeline.top, JSON.stringify({ panel, timeline }));
    }
    if (name === "info" || name === "stats") {
        const inset = await page.locator(`.player-${name}`).evaluate(node => getComputedStyle(node).paddingInlineEnd);
        assert.equal(inset, "8px", "HUDScrollablePane leaves room for its scroll indicator");
    }
    if (process.env.PLAYER_CAPTURE_DIR) console.log(name, panel.x, panel.y, panel.width, panel.height);
    await capture(page, `player-menu-${name}`);
}

// Exercise focus scrolling with the remote, including every option beyond the first screen.
async function walkRows(page: Page, selector: string, direction = DOWN): Promise<void> {
    const rows = page.locator(`${selector} [data-focus]`);
    const count = await rows.count();
    assert.ok(count > 0);
    for (let index = 0; index < count; index++) {
        if (index) await remote(page, direction);
        const row = rows.nth(index);
        assert.equal(await focused(page), await row.getAttribute("data-focus"));
        assert.ok(await row.evaluate(node => {
            const item = node.getBoundingClientRect();
            const view = node.closest(".player-menu-picker-options, .player-appearance-rows, .player-menu-list")!.getBoundingClientRect();
            return item.top >= view.top - 0.5 && item.bottom <= view.bottom + 0.5 && item.left >= view.left && item.right <= view.right;
        }), `${selector} row ${index} is fully visible`);
    }
}

const captionBoxes = (page: Page) => page.locator(".player-captions, .player-captions-secondary").evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
}));

test("menu clearance keeps the spinner and both captions beside the menu", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const captions = { text: "Untertitel", secondaryText: "Subtitle", appearance: { ...DEFAULT_APPEARANCE, position: "lower-third" as const } };
        await show(page, { ...playing(TRACKS), title: "Ein sehr langer Titel ".repeat(10), captions, buffering: true });
        await page.clock.runFor(500);
        const before = await captionBoxes(page);
        assert.equal(before.length, 2);
        for (const box of before) assert.ok(box.width > 1600 && box.height > 0 && Math.abs(box.x + box.width / 2 - 960) < 1);
        for (const [name, clearance] of [["audio", 650], ["subtitles", 800], ["playback", 1120]] as const) {
            await page.locator(`[data-focus="${name}"]`).click();
            const boxes = await page.evaluate(() => {
                const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
                const spinner = rect(".player-spinner-mark");
                const others = [".player-captions", ".player-captions-secondary", ".player-spinner-mark"];
                return { center: spinner.x + spinner.width / 2, left: rect(".player-menu").left, right: Math.max(...others.map(s => rect(s).right)) };
            });
            assert.equal(boxes.center, (1920 - clearance) / 2);
            assert.ok(boxes.right < boxes.left, JSON.stringify(boxes));
            const beside = await captionBoxes(page);
            assert.equal(beside.length, 2);
            assert.equal(await page.locator(".player-footer").isVisible(), false);
            for (const [i, box] of beside.entries()) {
                assert.equal(box.y, before[i]!.y, name);
                assert.equal(box.height, before[i]!.height, name);
                assert.ok(Math.abs(box.x + box.width / 2 - (1920 - clearance - 80) / 2) < 1);
            }
            await remote(page, BACK);
        }
    } finally { await page.close(); }
});

for (const [detail, position] of [["info", "top"], ["chapters", "bottom"], ["stats", "bottom"]] as const) {
    test(`captions at the ${position} stay clear of ${detail}`, async () => {
        const { page } = await open();
        try {
            await page.emulateMedia({ reducedMotion: "reduce" });
            const hud = { chapters: [{ title: "Opening", seconds: 0 }], chapterState: "ready" as const, stats: STATS, speeds: [], aspects: [], speed: undefined, aspect: undefined, busy: false };
            await show(page, { ...playing(TRACKS), hud, captions: { text: "Dialogue", appearance: { ...DEFAULT_APPEARANCE, position } } });
            const before = await captionBoxes(page);
            assert.ok(before[0] && before[0].height > 0);
            await openDetail(page, detail);
            const box = (await captionBoxes(page))[0]!;
            const panel = (await page.locator(".player-menu").boundingBox())!;
            if (detail === "info") {
                assert.equal(before[0].y, 240);
                assert.ok(Math.abs(box.y - 1080 * .08) < .02, "Info hides the header and restores the saved inset");
                assert.deepEqual({ ...box, y: before[0].y }, before[0]);
            } else if (detail === "chapters") assert.ok(box.y + box.height < panel.y, JSON.stringify({ box, panel }));
            else assert.ok(box.x + box.width < panel.x, JSON.stringify({ box, panel }));
            await remote(page, BACK);
            await remote(page, BACK);
            assert.deepEqual(await captionBoxes(page), before);
        } finally { await page.close(); }
    });
}

test("compact player menus and their covers use Apple TV insets at 1920x1080", async () => {
    const { page } = await open();
    const quality = { choices: Array.from({ length: 16 }, (_, i) => ({ id: String(i), label: i ? `Quality ${i}` : "Auto" })), selectedId: "0" };
    const brightness = { range: "hdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
    const tracks = { ...TRACKS, quality, selectedSubtitleId: "file:42:subtitle:0", secondary: SECONDARY, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness } } };
    const chapters = Array.from({ length: 12 }, (_, i) => ({ title: `Chapter ${i + 1}`, seconds: i * 120 }));
    const hud = { chapters, chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(tracks), hud, nextButton: "episode" });
        await page.evaluate(() => document.fonts.ready);
        await openTransport(page, "audio");
        await checkMenu(page, "audio", 570, 180);
        await walkRows(page, ".player-menu-audio");
        await remote(page, BACK);
        await page.locator('[data-focus="subtitles"]').click();
        await checkMenu(page, "subtitles", 570, 580);
        await walkRows(page, ".player-menu-column-tracks");
        for (const field of ["primary", "secondary"]) {
            await page.locator(`[data-focus="subtitle-${field}"]`).click();
            await checkMenu(page, field, 570, 580);
            await remote(page, BACK);
            assert.equal(await focused(page), `subtitle-${field}`);
        }
        await remote(page, DOWN);
        await page.locator('[data-focus="subtitle-search"]').focus();
        await walkRows(page, ".player-menu-column-options");
        for (const [field, width, height] of [["appearance", 720, 705], ["brightness", 720, 645], ["delay", 620, 640]] as const) {
            await page.locator(`[data-focus="subtitle-${field}"]`).click();
            await checkMenu(page, field, width, height);
            if (field !== "delay") {
                const origin = await focused(page);
                await remote(page, ENTER);
                await checkMenu(page, field + "-picker", 620, 640);
                await remote(page, BACK);
                assert.equal(await focused(page), origin);
                await walkRows(page, ".player-appearance-rows");
            }
            await remote(page, BACK);
            assert.equal(await focused(page), `subtitle-${field}`);
        }
        await remote(page, BACK);
        await page.locator('[data-focus="playback"]').click();
        await checkMenu(page, "playback", 570, 580);
        await walkRows(page, ".player-menu-playback-details");
        for (const [field, width, height] of [["chapters", 1760, 242], ["stats", 1040, 450], ["info", 1100, 380]] as const) {
            await page.locator(`[data-focus="playback-${field}"]`).click();
            await checkMenu(page, field, width, height);
            if (field === "chapters") {
                assert.equal(await focused(page), "chapter:6", "opens at the playing chapter");
                await stepTo(page, LEFT, "chapter:0");
                await walkRows(page, ".player-menu-chapters", RIGHT);
                await remote(page, LEFT);
                assert.equal(await focused(page), "chapter:10");
            }
            await remote(page, BACK);
            assert.equal(await focused(page), `playback-${field}`);
        }
        await remote(page, DOWN);
        await walkRows(page, ".player-menu-column-picture");
        await page.locator('[data-focus="video-speed"]').focus();
        await walkRows(page, ".player-menu-column-playback");
        for (const field of ["speed", "quality", "aspect", "sleep"]) {
            await page.locator(`[data-focus="video-${field}"]`).click();
            await checkMenu(page, field, 620, field === "speed" ? 230 : 640);
            await walkRows(page, ".player-menu-picker-options");
            await remote(page, BACK);
            assert.equal(await focused(page), `video-${field}`);
        }
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("Subtitles stacks TRACKS above the OPTIONS, TIMING and STYLE groups like Apple TV, with right-aligned values, chevrons and the Aa glyph", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS }));
        await page.evaluate(() => document.fonts.ready);
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "subtitle-primary");
        const layout = await page.evaluate(() => {
            const pane = document.querySelector(".player-menu-subtitles");
            const box = (selector: string): DOMRect => {
                const node = pane?.querySelector(selector);
                if (!(node instanceof HTMLElement)) throw new Error(`missing ${selector}`);
                return node.getBoundingClientRect();
            };
            const row = (id: string): { label: DOMRect; value: DOMRect | undefined; chevron: DOMRect | undefined; glyph: string | undefined; row: DOMRect } => {
                const button = pane?.querySelector(`[data-focus="${id}"]`);
                if (!(button instanceof HTMLElement)) throw new Error(`missing ${id}`);
                const part = (name: string): DOMRect | undefined => button.querySelector(name)?.getBoundingClientRect();
                return { label: part(".player-setting-label")!, value: part(".player-setting-value"), chevron: part(".player-setting-chevron"), glyph: button.querySelector(".player-setting-glyph")?.textContent ?? undefined, row: button.getBoundingClientRect() };
            };
            return {
                headings: Array.from(pane?.querySelectorAll(".player-menu-heading") ?? []).map(node => node.textContent),
                groups: Array.from(pane?.querySelectorAll(".player-menu-group") ?? []).map(node => { const heading = node.querySelector(".player-menu-heading")!.getBoundingClientRect(); const rows = node.querySelector(".player-menu-group-rows")!.getBoundingClientRect(); return { top: heading.top, headingBottom: heading.bottom, rowsTop: rows.top, bottom: rows.bottom }; }),
                tracks: box(".player-menu-column-tracks"),
                options: box(".player-menu-column-options"),
                panel: document.querySelector(".player-menu")!.getBoundingClientRect(),
                trackIds: Array.from(pane?.querySelectorAll(".player-menu-column-tracks [data-focus]") ?? []).map(node => node.getAttribute("data-focus")),
                optionIds: Array.from(pane?.querySelectorAll(".player-menu-column-options [data-focus]") ?? []).map(node => node.getAttribute("data-focus")),
                primary: row("subtitle-primary"), delay: row("subtitle-delay"), device: row("subtitle-device"), appearance: row("subtitle-appearance"),
                appearanceDetail: pane?.querySelector('[data-focus="subtitle-appearance"] .player-choice-detail')?.textContent,
            };
        });
        assert.deepEqual(layout.headings, ["TRACKS", "OPTIONS", "TIMING", "STYLE"]);
        assert.deepEqual(layout.trackIds, ["subtitle-primary"]);
        assert.deepEqual(layout.optionIds, ["subtitle-search", "subtitle-delay", "subtitle-appearance", "subtitle-device"]);
        assert.equal(layout.groups.length, 3);
        for (const group of layout.groups) assert.equal(group.rowsTop - group.headingBottom, 8);
        for (let index = 1; index < layout.groups.length; index += 1) assert.equal(Math.round(layout.groups[index]!.top - layout.groups[index - 1]!.bottom), 18, "18pt between groups");
        assert.equal(layout.tracks.width, 530);
        assert.equal(layout.options.width, 530);
        assert.equal(layout.options.left, layout.tracks.left);
        assert.equal(layout.tracks.left - layout.panel.left, 20);
        assert.equal(layout.options.top - layout.tracks.bottom, 18);
        assert.ok(layout.primary.chevron);
        assert.equal(layout.primary.row.right - layout.primary.chevron.right, 14, "Off keeps the track chevron at the trailing edge");
        assert.ok(layout.delay.value && layout.delay.chevron, "the Delay row shows a value and a chevron");
        assert.equal(Math.round(layout.delay.row.right - 14 - layout.delay.chevron.right), 0, "the chevron ends at the row's trailing padding");
        assert.equal(Math.round(layout.delay.chevron.left - layout.delay.value.right), 10, "the value sits 10px before the chevron");
        // The summary is Appearance's second line (HUDSettingRow detail), so the trailing value slot is empty.
        assert.ok(layout.appearance.chevron && layout.appearance.value === undefined, "Appearance keeps its chevron and has no trailing value");
        assert.equal(layout.appearanceDetail, "Large · Box · Bottom");
        assert.ok(layout.device.value && layout.device.chevron === undefined, "the device toggle has no chevron");
        assert.equal(Math.round(layout.device.row.right - 14 - layout.device.value.right), 0, "the toggle value is right-aligned");
        assert.equal(layout.appearance.glyph, "Aa");
        assert.equal(await text(page, '[data-focus="subtitle-delay"]'), "Delay\n0 ms");
    } finally { await page.close(); }
});

/** The headings of the open pane, in reading order. */
const paneHeadings = (page: Page): Promise<(string | null)[]> => page.evaluate(() => Array.from(document.querySelectorAll(".player-menu-list .player-menu-heading")).map(node => node.textContent));

test("Subtitles shows an OPTIONS, TIMING or STYLE group only when it has a row, and an empty column has no heading", async () => {
    const cases: readonly (readonly [string, TrackView["subtitleTools"], readonly string[]])[] = [
        ["no tools", undefined, ["TRACKS"]],
        ["search only", { search: CLOSED_SEARCH, overlay: true }, ["TRACKS", "OPTIONS"]],
        ["delay without styling", { search: { ...CLOSED_SEARCH, offered: false }, display: { ...ALL_TOOLS.display!, styling: false, deviceScope: false }, overlay: true }, ["TRACKS", "TIMING"]],
        ["styling without delay", { search: { ...CLOSED_SEARCH, offered: false }, display: { ...ALL_TOOLS.display!, delay: false }, overlay: true }, ["TRACKS", "STYLE"]],
        ["everything, on a stream the app cannot style", { ...ALL_TOOLS, overlay: false }, ["TRACKS", "OPTIONS"]],
        ["no search, on a stream the app cannot style: no empty OPTIONS heading", { search: { ...CLOSED_SEARCH, offered: false }, display: ALL_TOOLS.display!, overlay: false }, ["TRACKS"]],
        ["no search, subtitles Off: Delay and Appearance show, as on Apple TV", { search: { ...CLOSED_SEARCH, offered: false }, display: ALL_TOOLS.display!, overlay: true }, ["TRACKS", "TIMING", "STYLE"]],
        ["everything", ALL_TOOLS, ["TRACKS", "OPTIONS", "TIMING", "STYLE"]],
    ];
    for (const [name, subtitleTools, headings] of cases) {
        const { page } = await open();
        try {
            await show(page, playing({ ...TRACKS, ...(subtitleTools === undefined ? {} : { subtitleTools }) }));
            await openTransport(page, "subtitles");
            assert.deepEqual(await paneHeadings(page), headings, name);
        } finally { await page.close(); }
    }
});

test("the AI actions sit in OPTIONS ahead of Search, and the device switch follows Appearance in STYLE", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...aiTracks(), subtitleTools: ALL_TOOLS }));
        await openTransport(page, "subtitles");
        const groups = await page.evaluate(() => Array.from(document.querySelectorAll(".player-menu-list .player-menu-group")).map(group => [group.querySelector(".player-menu-heading")?.textContent, Array.from(group.querySelectorAll("[data-focus]")).map(row => row.getAttribute("data-focus"))]));
        assert.deepEqual(groups, [["OPTIONS", ["ai-menu", "subtitle-search"]], ["TIMING", ["subtitle-delay"]], ["STYLE", ["subtitle-appearance", "subtitle-device"]]]);
    } finally { await page.close(); }
});

test("Audio has its own heading and no options section", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await openTransport(page, "audio");
        assert.deepEqual(await paneHeadings(page), ["AUDIO"]);
        assert.equal(await page.locator(".player-menu-list .player-menu-column-options").count(), 0);
    } finally { await page.close(); }
});

test("Subtitles moves through stacked sections with Up and Down only", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS }));
        await openTransport(page, "subtitles");
        const rows = ["subtitle-primary", "subtitle-search", "subtitle-delay", "subtitle-appearance", "subtitle-device"];
        for (const row of rows) {
            assert.equal(await focused(page), row);
            await remote(page, RIGHT);
            assert.equal(await focused(page), row, "Right stays in the same row");
            await remote(page, DOWN);
        }
        for (const row of rows.reverse()) {
            assert.equal(await focused(page), row);
            await remote(page, LEFT);
            assert.equal(await focused(page), row, "Left stays in the same row");
            await remote(page, UP);
        }
        assert.equal(await focused(page), "subtitle-primary", "Up stops at the first row");
        assert.equal(await page.locator(".player-menu-subtitles").isVisible(), true);
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

for (const opener of ["audio", "subtitles", "playback"] as const) {
    test(`a stream switch restores ${opener} after changing, loading and playback`, async () => {
        const { page } = await open();
        const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "720p", label: "720p" }], selectedId: "auto" };
        const tracks = { ...TRACKS, quality };
        try {
            await show(page, playing(tracks));
            await openTransport(page, opener);
            if (opener === "playback") await remote(page, DOWN);
            if (opener !== "audio") await remote(page, ENTER);
            await remote(page, DOWN);
            await remote(page, ENTER);
            const expected = { audio: "selectAudio file:42:audio:1", subtitles: "selectSubtitle file:42:subtitle:0", playback: "selectQuality 720p" };
            assert.deepEqual(await commands(page), [expected[opener]]);
            assert.equal(await focused(page), opener);
            const kind = opener === "audio" ? undefined : opener === "playback" ? "quality" : "subtitle";
            await show(page, playing({ ...tracks, change: kind ? { state: "changing", kind } : { state: "changing" } }));
            assert.equal(await focused(page), opener);
            await show(page, { phase: "loading", title: "The Movie" });
            assert.equal(await focused(page), "player");
            if (opener !== "playback") {
                await show(page, playing(NO_TRACKS));
                assert.equal(await focused(page), "pause", "the track inventory has not arrived");
            }
            await show(page, playing(tracks));
            assert.equal(await focused(page), opener);
            await remote(page, LEFT);
            const moved = await focused(page);
            assert.notEqual(moved, opener);
            await show(page, playing(tracks));
            assert.equal(await focused(page), moved);
            await show(page, { phase: "loading", title: "The Movie" });
            await show(page, playing(tracks));
            assert.equal(await focused(page), "pause", "a subsequent load has no pending switch");
        } finally { await page.close(); }
    });
}

for (const reason of ["viewer moved", "viewer moved before loading", "one track", "next part"] as const) {
    test(`a stream switch gives up its pending Audio focus when ${reason}`, async () => {
        const { page } = await open();
        try {
            await show(page, playing(TRACKS));
            await openTransport(page, "audio");
            await remote(page, DOWN);
            await remote(page, ENTER);
            await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
            if (reason === "viewer moved before loading") {
                await remote(page, LEFT);
                assert.equal(await focused(page), "subtitles");
            }
            await show(page, { phase: "loading", title: "The Movie", ...(reason === "next part" ? { nextPart: true } : {}) });
            await show(page, playing(NO_TRACKS));
            if (reason === "viewer moved") await remote(page, UP);
            if (reason === "one track") await show(page, playing({ ...TRACKS, audio: { state: "ready", choices: [{ id: "one", label: "English" }] } }));
            await show(page, playing(TRACKS));
            assert.equal(await focused(page), reason === "viewer moved" ? "position" : "pause");
        } finally { await page.close(); }
    });
}

test("long track names truncate the values while both subtitle labels stay whole", async () => {
    const { page } = await open();
    const subtitles = TRACKS.subtitles.map(track => ({ ...track, summary: track.label.repeat(20) }));
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitles, selectedSubtitleId: "file:42:subtitle:0", secondary: { ...SECONDARY, selectedId: "file:42:subtitle:1" } });
        const widths = await page.locator(".player-menu-column-tracks .player-setting").evaluateAll(rows => rows.map(row => {
            const label = row.querySelector(".player-setting-label")!;
            const value = row.querySelector(".player-setting-value")!;
            return [label.scrollWidth <= label.clientWidth, value.clientWidth > 0 && value.clientWidth < value.scrollWidth, getComputedStyle(value).textOverflow];
        }));
        assert.deepEqual(widths, [[true, true, "ellipsis"], [true, true, "ellipsis"]]);
    } finally { await page.close(); }
});

for (const field of ["primary", "delay"] as const) {
    test(`the ${field} picker centers the selected row on entry only`, async () => {
        const { page } = await open();
        const subtitles = Array.from({ length: 40 }, (_, i) => ({ id: "track-" + i, label: "Track " + (i + 1) }));
        const subtitleTools = { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, delayMs: -1300 } };
        try {
            await show(page, playing({ ...TRACKS, subtitles, selectedSubtitleId: "track-6", subtitleTools }));
            await openTransport(page, "subtitles");
            await page.locator(`[data-focus="subtitle-${field}"]`).click();
            assert.equal(await focused(page), field === "primary" ? "track-6" : "subtitle-picker:-1300");
            const viewport = page.locator(field === "primary" ? ".player-menu-list" : ".player-menu-picker-options");
            const { offset, top } = await viewport.evaluate(node => {
                const view = node.getBoundingClientRect();
                const row = document.activeElement!.getBoundingClientRect();
                return { offset: row.top + row.height / 2 - (view.top + view.height / 2), top: node.scrollTop };
            });
            assert.ok(Math.abs(offset) < 1, `offset ${offset}`);
            await remote(page, DOWN);
            assert.equal(await viewport.evaluate(node => node.scrollTop), top);
            await remote(page, BACK);
            assert.equal(await focused(page), "subtitle-" + field);
        } finally { await page.close(); }
    });
}

for (const field of ["appearance", "brightness"] as const) {
    test(`the nested picker dims ${field} and keeps its buttons out of focus`, async () => {
        const { page } = await open();
        const brightness = { range: "hdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
        const subtitleTools = { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness } };
        try {
            await openSubtitleOptions(page, { ...TRACKS, subtitleTools });
            await page.locator(`[data-focus="subtitle-${field}"]`).click();
            const origin = await focused(page);
            const dialog = page.locator(".player-appearance-dialog");
            const before = await dialog.boundingBox();
            assert.ok(before);
            await remote(page, ENTER);
            const picker = await focused(page);
            assert.match(picker ?? "", /^subtitle-picker:/);
            assert.deepEqual(await dialog.boundingBox(), before);
            const cover = await page.locator(".player-menu-picker").evaluate(node => getComputedStyle(node).backgroundColor);
            assert.equal(cover, "rgba(28, 28, 28, 0.94)", "the dialog's words do not show through the choices");
            assert.equal(await page.locator(".player-menu-picker-options .player-choice").first().evaluate(node => node.getBoundingClientRect().height), 51);
            const parent = page.locator(".player-menu-list > .player-menu-behind");
            assert.equal(await parent.evaluate(node => getComputedStyle(node).opacity), "0.28");
            assert.equal(await parent.locator("[data-focus]").count(), 0);
            await dialog.locator("button").first().evaluate(node => (node as HTMLElement).focus());
            assert.equal(await focused(page), picker);
            await remote(page, BACK);
            assert.equal(await focused(page), origin);
            await remote(page, ENTER);
            await remote(page, DOWN);
            await remote(page, ENTER);
            assert.equal(await focused(page), origin);
            assert.equal((await commands(page)).length, 1);
        } finally { await page.close(); }
    });
}

test("Style offers Outline independently of the text outline toggle", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS });
        await page.locator('[data-focus="subtitle-appearance"]').click();
        await remote(page, ENTER);
        assert.deepEqual(await page.locator(".player-menu-picker .player-choice-label").allTextContents(), ["Box", "Drop Shadow", "Outline", "None"]);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-picker:outline");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"appearance","member":"backgroundStyle","value":"outline"}']);
        assert.equal(await focused(page), "subtitle-appearance:backgroundStyle");
    } finally { await page.close(); }
});

test("a saved Outline style shows its color and can be turned off in Appearance", async () => {
    const { page } = await open();
    const appearance = { ...DEFAULT_APPEARANCE, backgroundStyle: "outline" as const };
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, appearance } } });
        await page.locator('[data-focus="subtitle-appearance"]').click();
        const toggle = page.locator('[data-focus="subtitle-appearance:textOutline"]');
        assert.equal(await toggle.getAttribute("aria-pressed"), "true");
        assert.equal(await toggle.locator(".player-setting-value").textContent(), "On");
        assert.equal(await page.locator('[data-focus="subtitle-appearance:textOutlineColor"] .player-color-swatch').count(), 1);
        await toggle.click();
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"appearance","member":"textOutline","value":false}']);
        assert.equal(await focused(page), "subtitle-appearance:textOutline");
    } finally { await page.close(); }
});

test("a long subtitle picker opens at the current track without pushing options down the menu", async () => {
    const { page } = await open();
    const subtitles = Array.from({ length: 40 }, (_, i) => ({ id: "track-" + i, label: "Track " + (i + 1) }));
    const brightness = { range: "sdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
    const subtitleTools = { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness } };
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitles, selectedSubtitleId: "track-38", subtitleTools });
        assert.equal(await focused(page), "subtitle-primary");
        assert.equal(await text(page, '[data-focus="subtitle-primary"] .player-setting-value'), "Track 39");
        await remote(page, ENTER);
        assert.equal(await focused(page), "track-38");
        assert.equal(await page.locator('.player-choice-current').getAttribute("data-focus"), "track-38");
        assert.equal(await page.locator(".player-menu-list").evaluate(node => {
            const box = node.getBoundingClientRect();
            const selected = node.querySelector(".player-choice-current")!.getBoundingClientRect();
            return node.scrollTop > 0 && selected.top >= box.top && selected.bottom <= box.bottom;
        }), true);
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-primary");
        for (const row of ["subtitle-search", "subtitle-delay", "subtitle-appearance", "subtitle-device", "subtitle-brightness"]) {
            await remote(page, DOWN);
            assert.equal(await focused(page), row);
        }
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a long subtitle picker keeps its scroll position on updates and Back restores the summary", async () => {
    const { page } = await open();
    const subtitles = Array.from({ length: 30 }, (_, index) => ({ id: `file:42:subtitle:${index}`, label: `Subtitle ${index + 1}` }));
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing({ ...TRACKS, subtitles, subtitleTools: ALL_TOOLS }));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        for (let step = 0; step < subtitles.length; step += 1) await remote(page, DOWN);
        await remote(page, RIGHT);
        const rows = page.locator(".player-menu-subtitles");
        const before = await rows.evaluate(node => node.scrollTop);
        assert.ok(before > 0);
        await show(page, playing({ ...TRACKS, subtitles, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, delayMs: 100 } } }));
        assert.equal(await rows.evaluate(node => node.scrollTop), before, "the TRACKS column stays where it was");
        assert.equal(await focused(page), "file:42:subtitle:29");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-primary");
        assert.equal(await rows.evaluate(node => node.scrollTop), 0);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-delay");
        await remote(page, ENTER);
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-delay");
        await remote(page, LEFT);
        assert.equal(await focused(page), "subtitle-delay");
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-search");
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-primary");
    } finally { await page.close(); }
});

test("pickers replace the pane, track rows carry only a checkmark, and Search and AI rows carry Apple's symbols", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing({ ...aiTracks(), subtitleTools: ALL_TOOLS }));
        await page.evaluate(() => document.fonts.ready);
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        await remote(page, DOWN);
        const rows = await page.evaluate(() => {
            const off = document.querySelector('[data-focus="subtitles-off"]')!;
            return {
                offWash: getComputedStyle(off).backgroundColor,
                offMark: getComputedStyle(off, "::after").webkitMaskImage.startsWith("url("),
            };
        });
        assert.equal(rows.offWash, "rgba(0, 0, 0, 0)", "HUDTrackRow has no selected wash");
        assert.equal(rows.offMark, true, "the checkmark is a drawn symbol, not a font glyph");
        await remote(page, BACK);
        const glyphs = await page.evaluate(() => ["subtitle-search", "ai-menu"].map(id => document.querySelector('[data-focus="' + id + '"] .player-setting-glyph svg')?.getBoundingClientRect().width));
        assert.deepEqual(glyphs, [22, 22]);
        await capture(page, "player-subtitles-stack");
        await page.locator('[data-focus="subtitle-delay"]').focus();
        await remote(page, ENTER);
        await remote(page, DOWN);
        const dialog = await page.evaluate(() => {
            const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
            const style = (selector: string): CSSStyleDeclaration => getComputedStyle(document.querySelector(selector)!);
            return {
                panel: box(".player-menu"), picker: box(".player-menu-picker"),
                behind: style(".player-menu-subtitles .player-menu-behind").display,
                title: [style(".player-menu-picker-title").fontSize, style(".player-menu-picker-title").fontWeight],
                option: style('[data-focus="subtitle-picker:-100"]').fontSize,
                selectedWash: style('[data-focus="subtitle-picker:0"]').backgroundColor,
                columnsBehind: document.querySelectorAll(".player-menu-subtitles .player-menu-behind .player-menu-column").length,
            };
        });
        assert.equal(dialog.picker.width, 620);
        assert.deepEqual(dialog.picker, dialog.panel, "only the picker occupies the panel");
        assert.equal(dialog.behind, "none");
        assert.equal(dialog.columnsBehind, 2, "TRACKS and OPTIONS stay behind the picker");
        assert.deepEqual(dialog.title, [capped(30), "600"]);
        assert.equal(dialog.option, capped(24));
        assert.equal(dialog.selectedWash, "rgba(255, 255, 255, 0.14)");
        await capture(page, "player-subtitle-delay-picker");
    } finally { await page.close(); }
});

test("the S95C findings: checkmark, column height, setting rows and glass follow Apple's capture", async () => {
    const { page } = await open();
    // The tracks and options in Apple's capture (evidence/107-subtitle-hud/apple-subtitle-options.png).
    const rows: readonly (readonly [string, string])[] = [["Arabic", "SRT"], ["Chinese", "Traditional · SRT"], ["Czech", "SRT"], ["Danish", "SRT"], ["Dutch", "SRT"], ["English", "SRT"]];
    const subtitles = rows.map(([label, detail], index) => ({ id: `file:42:subtitle:${index}`, label, detail }));
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, playing({ ...TRACKS, subtitles, subtitleTools: { ...ALL_TOOLS, search: { ...CLOSED_SEARCH, offered: false } } }));
        await page.evaluate(() => document.fonts.ready);
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        const mark = await page.locator('[data-focus="subtitles-off"]').evaluate(off => {
            const style = getComputedStyle(off, "::after");
            return [style.width, style.height, style.webkitMaskImage.startsWith("url(")];
        });
        await remote(page, BACK);
        await remote(page, DOWN);
        const measured = await page.evaluate(() => {
            const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
            const delay = document.querySelector('[data-focus="subtitle-delay"]')!;
            const value = delay.querySelector(".player-setting-value") as HTMLElement;
            const appearance = document.querySelector('[data-focus="subtitle-appearance"]')!;
            const panel = getComputedStyle(document.querySelector(".player-menu")!, "::before");
            return {
                panel: box(".player-menu"), rows: box(".player-menu-list"), status: box(".player-menu-status"),
                label: delay.querySelector(".player-setting-label")!.getBoundingClientRect(),
                glyph: appearance.querySelector(".player-setting-glyph")!.getBoundingClientRect(),
                value: value.getBoundingClientRect(), chevron: delay.querySelector(".player-setting-chevron")!.getBoundingClientRect(),
                row: delay.getBoundingClientRect(),
                glass: [panel.backgroundColor, panel.backdropFilter],
            };
        });
        // HUDTrackRowLabel's 20pt semibold checkmark: Apple's ink is 17x17 in a 24pt frame at the row's trailing padding.
        assert.deepEqual(mark, ["24px", "24px", true]);
        assert.equal(Math.round(measured.rows.bottom), Math.round(measured.panel.bottom - 20));
        assert.ok(measured.status.height === 0 || measured.status.bottom <= measured.panel.top, "the status line sits above the panel");
        // HUDSettingRowLabel: 28pt textformat frame, 14pt gaps around Spacer(minLength: 18), 10pt to an 11pt chevron.
        assert.equal(Math.round(measured.glyph.width), 28);
        assert.ok(measured.value.left - measured.label.right >= 46 - 0.5, "label and value keep 14 + 18 + 14 apart");
        assert.equal(Math.round(measured.row.right - 14 - measured.chevron.right), 0);
        assert.equal(Math.round(measured.chevron.left - measured.value.right), 10);
        assert.equal(Math.round(measured.chevron.width), 11);
        // siloPlayerGlass over video: Apple's capture passes ~63% of the video and lifts black to 13.
        assert.deepEqual(measured.glass, ["rgba(32, 32, 32, 0.37)", "blur(30px)"]);
        await remote(page, UP);
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-primary");
        await capture(page, "player-subtitles-apple-state");
    } finally { await page.close(); }
});

test("a Video picker closes first on Back and leaves the Subtitles pane as it was", async () => {
    const { page } = await open();
    const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
    try {
        await show(page, { ...playing({ ...aiTracks(), subtitleTools: ALL_TOOLS }), hud });
        await openTransport(page, "subtitles");
        await page.locator('[data-focus="subtitle-appearance"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-appearance:backgroundStyle");
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-appearance-close", "Up stays inside Appearance");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-appearance");
        for (let step = 0; step < 10 && await focused(page) !== "ai-menu"; step += 1) await remote(page, UP);
        assert.equal(await focused(page), "ai-menu");
        await remote(page, ENTER);
        assert.equal(await focused(page), "ai-language:fr");
        await remote(page, UP);
        assert.equal(await focused(page), "ai-language:fr", "Up stays inside the AI dialog");
        await remote(page, BACK);
        assert.equal(await focused(page), "ai-menu", "Back dismisses the modal AI dialog back to AI Subtitles…");
        assert.equal(await page.locator(".player-hud.player-hud-covered").count(), 0);
        assert.deepEqual(await commands(page), ["subtitleAIAction open"], "only the menu's opening: Back and the pickers send nothing");
    } finally { await page.close(); }
});

test("Search Subtitles opens in the shared 1280x800 modal dialog with phase headers, footer hints, and download Back guard (#780)", async () => {
    const { page } = await open();
    type SearchState = NonNullable<TrackView["subtitleTools"]>["search"];
    const searchBase: SearchState = {
        offered: true, unavailableReason: "", phase: "languages",
        suggested: [{ code: "en", label: "English", hint: "subtitleSearch.preferred" }],
        other: [{ code: "fr", label: "French" }],
        language: "en", status: "", message: "", warnings: [], canRetry: false,
        results: [], downloadingKey: undefined,
    };
    const withSearch = (patch: Partial<SearchState>): TrackView => ({
        ...TRACKS,
        subtitleTools: {
            search: { ...searchBase, ...patch },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        },
    });
    try {
        await show(page, playing(withSearch({ phase: "closed" })));
        await openTransport(page, "subtitles");
        await show(page, playing(withSearch({ phase: "languages" })));
        const box = await page.locator(".player-subtitle-dialog.player-search-menu").boundingBox();
        assert.ok(box !== null && Math.abs(box.width - 1280) <= 1 && Math.abs(box.height - 800) <= 1, JSON.stringify(box));
        assert.equal(await page.locator(".player-hud").evaluate(node => node.classList.contains("player-hud-covered") && (node as HTMLElement).inert), true);
        assert.equal(await text(page, ".player-subtitle-dialog-title"), "Search Subtitles");
        assert.equal(await text(page, ".player-subtitle-dialog-subtitle"), "Choose a language to find subtitles for this video.");
        assert.equal(await text(page, ".player-subtitle-dialog-back-text"), "Back to Subtitles");
        assert.equal(await page.locator('[data-focus="subtitle-search-back"]').count(), 0, "no focusable Back row in language list");
        assert.equal(await focused(page), "subtitle-language:en");

        // Results state: result count subtitle, select hint in footer, no focusable Back row when results exist.
        const result = { key: "os:1", id: "1", provider: "opensubtitles", releaseName: "Movie.2026.1080p", format: "srt", language: "en", score: 85, downloads: 1200, hearingImpaired: false };
        await show(page, playing(withSearch({ phase: "results", results: [result] })));
        assert.equal(await text(page, ".player-subtitle-dialog-subtitle"), "English · 1 result");
        assert.equal(await text(page, ".player-subtitle-dialog-back-text"), "Back to languages");
        assert.equal(await text(page, ".player-subtitle-dialog-status"), "Select a subtitle to download and use it");
        assert.equal(await page.locator('[data-focus="subtitle-search-back"]').count(), 0);
        assert.equal(await focused(page), "subtitle-result:os:1");

        // Empty language list (before catalog loads) still moves focus into the modal dialog container.
        await show(page, playing(withSearch({ phase: "languages", suggested: [], other: [] })));
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("role")), "dialog");

        // While downloading: footer switches to wait-for-download + Adding subtitle…, and both Back and backdrop click are inert.
        await show(page, playing(withSearch({ phase: "results", results: [result], downloadingKey: "os:1" })));
        assert.equal(await text(page, ".player-subtitle-dialog-back-text"), "Please wait for the download to finish");
        assert.equal(await text(page, ".player-subtitle-dialog-status"), "Adding subtitle…");
        await remote(page, BACK);
        await page.locator(".player-subtitle-dialog-backdrop").click({ position: { x: 10, y: 10 } });
        assert.deepEqual(await commands(page), [], "Back and backdrop click are inert while a download is in flight");

        // Idle backdrop click closes Search Subtitles via search-close (matching SubtitleSearchMenu.swift:323).
        await show(page, playing(withSearch({ phase: "results", results: [result], downloadingKey: undefined })));
        await page.locator(".player-subtitle-dialog-backdrop").click({ position: { x: 10, y: 10 } });
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"search-close"}']);

        // Empty results state: offers Choose another language fallback row.
        await show(page, playing(withSearch({ phase: "results", results: [], downloadingKey: undefined, message: "No subtitles found for English." })));
        assert.equal(await focused(page), "subtitle-search-back");
        assert.equal(await text(page, '[data-focus="subtitle-search-back"]'), "Choose another language");

        // Closing restores HUD visibility and focus to subtitle-search.
        await show(page, playing(withSearch({ phase: "closed", results: [] })));
        assert.equal(await page.locator(".player-subtitle-dialog-host").evaluate(node => (node as HTMLElement).hidden), true);
        assert.equal(await page.locator(".player-hud.player-hud-covered").count(), 0);
        assert.equal(await focused(page), "subtitle-search");
    } finally { await page.close(); }
});

test("a completed subtitle download closes Search Subtitles, while a failed download keeps it open", async () => {
    const { page } = await open();
    const base: NonNullable<TrackView["subtitleTools"]>["search"] = {
        offered: true, unavailableReason: "", phase: "results",
        suggested: [{ code: "en", label: "English" }], other: [], language: "en",
        status: "", message: "", warnings: [], canRetry: true,
        results: [{ key: "opensubtitles:1", id: "1", provider: "opensubtitles", language: "en", releaseName: "Example", format: "srt", score: 80, downloads: 1, hearingImpaired: false }],
        downloadingKey: undefined,
    };
    const view = (patch: Partial<typeof base>): TrackView => ({ ...TRACKS, subtitleTools: { search: { ...base, ...patch }, overlay: false } });
    try {
        await show(page, playing(view({ phase: "closed", results: [] })));
        await openTransport(page, "subtitles");
        await page.locator('[data-focus="subtitle-search"]').focus();
        await remote(page, ENTER);
        await show(page, playing(view({})));
        assert.equal(await focused(page), "subtitle-result:opensubtitles:1");
        await remote(page, ENTER);
        await show(page, playing(view({ downloadingKey: "opensubtitles:1", status: "Adding subtitle…" })));
        await show(page, playing(view({ phase: "closed", results: [], downloadingKey: undefined })));
        assert.equal(await page.locator(".player-hud").isVisible(), false, "a completed download closes the HUD");
        assert.equal(await focused(page), "subtitles");

        await openTransport(page, "subtitles");
        await page.locator('[data-focus="subtitle-search"]').focus();
        await remote(page, ENTER);
        await show(page, playing(view({})));
        await remote(page, ENTER);
        await show(page, playing(view({ downloadingKey: "opensubtitles:1", status: "Adding subtitle…" })));
        await show(page, playing(view({ phase: "failed", message: "Subtitle download failed.", downloadingKey: undefined })));
        assert.equal(await focused(page), "subtitle-search-retry");
        assert.equal(await page.locator(".player-subtitle-dialog").isVisible(), true);
        assert.deepEqual((await commands(page)).filter(command => command.includes("search-download")), Array(2).fill('subtitleTool {"kind":"search-download","key":"opensubtitles:1"}'));
    } finally { await page.close(); }
});

test("Search Subtitles renders grouped languages, scored result rows, warnings, searching spinner, and failure panel (#780)", async () => {
    const { page } = await open();
    type SearchState = NonNullable<TrackView["subtitleTools"]>["search"];
    const searchBase: SearchState = {
        offered: true, unavailableReason: "", phase: "languages",
        suggested: [{ code: "en", label: "English", hint: "subtitleSearch.preferred" }],
        other: [{ code: "fr", label: "French" }],
        language: "en", status: "", message: "", warnings: [], canRetry: false,
        results: [], downloadingKey: undefined,
    };
    const withSearch = (patch: Partial<SearchState>): TrackView => ({
        ...TRACKS,
        subtitleTools: {
            search: { ...searchBase, ...patch },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        },
    });
    try {
        await show(page, playing(withSearch({ phase: "closed" })));
        await openTransport(page, "subtitles");

        // Languages: PREFERRED LANGUAGE + ALL LANGUAGES headers, star/globe glyphs, Preferred hint, chevron.
        await show(page, playing(withSearch({ phase: "languages" })));
        assert.deepEqual(
            await page.locator(".player-search-menu .player-menu-heading").allTextContents(),
            ["PREFERRED LANGUAGE", "ALL LANGUAGES"],
        );
        assert.equal(await text(page, '[data-focus="subtitle-language:en"] .player-choice-detail'), "Preferred");
        assert.equal(await page.locator('[data-focus="subtitle-language:en"] .player-setting-glyph svg').count(), 1);
        assert.equal(await page.locator('[data-focus="subtitle-language:en"] .player-setting-chevron svg').count(), 1);
        await show(page, playing(withSearch({ phase: "languages", suggested: [] })));
        assert.deepEqual(await page.locator(".player-search-menu .player-menu-heading").allTextContents(), ["LANGUAGE"]);

        // Searching: spinner + catalog title & note + Cancel.
        await show(page, playing(withSearch({ phase: "searching" })));
        assert.equal(await page.locator(".player-search-searching-spinner svg").count(), 1);
        assert.equal(await text(page, ".player-search-searching-title"), "Searching providers…");
        assert.equal(await text(page, ".player-search-searching-note"), "This can take up to half a minute.");
        assert.equal(await focused(page), "subtitle-search-cancel");

        // Results: amber warning + 3 score tiers + untitled fallback + detail bullets + 64px/150px columns.
        const results = [
            { key: "os:1", id: "1", provider: "opensubtitles", releaseName: "Movie.2026.1080p", format: "srt", language: "en", score: 85.4, downloads: 1200, hearingImpaired: true },
            { key: "sdl:2", id: "2", provider: "subdl", releaseName: "", format: "ass", language: "en", score: 52, downloads: 0, hearingImpaired: false },
            { key: "ss:3", id: "3", provider: "subsource", releaseName: "Low.Score", format: "vtt", language: "en", score: 20, downloads: 5, hearingImpaired: false },
        ];
        await show(page, playing(withSearch({ phase: "results", results, warnings: ["Subsource timed out."] })));
        assert.equal(await text(page, ".player-search-warning-text"), "Subsource timed out.");
        assert.equal(await page.locator(".player-search-warning-icon svg").count(), 1);
        assert.deepEqual(
            await page.locator(".player-search-score-badge").evaluateAll(nodes => nodes.map(n => [n.textContent, n.getAttribute("data-score-tier")])),
            [["85", "good"], ["52", "fair"], ["20", "poor"]],
        );
        assert.equal(await text(page, '[data-focus="subtitle-result:os:1"] .player-search-match-label'), "Match");
        assert.equal(await text(page, '[data-focus="subtitle-result:os:1"] .player-search-result-detail'), "English • 1200 downloads • HI");
        assert.equal(await text(page, '[data-focus="subtitle-result:os:1"] .player-search-provider-name'), "OpenSubtitles");
        assert.equal(await text(page, '[data-focus="subtitle-result:os:1"] .player-search-format-text'), "SRT");
        assert.equal(await text(page, '[data-focus="subtitle-result:sdl:2"] .player-search-result-title'), "Untitled release");
        const widths = await page.locator('[data-focus="subtitle-result:os:1"]').evaluate(row => ({
            score: Math.round(row.querySelector(".player-search-score-col")!.getBoundingClientRect().width),
            provider: Math.round(row.querySelector(".player-search-provider-col")!.getBoundingClientRect().width),
        }));
        assert.deepEqual(widths, { score: 64, provider: 150 });

        // Downloading: swaps provider column for spinner on active row and disables sibling rows.
        await show(page, playing(withSearch({ phase: "results", results, downloadingKey: "os:1" })));
        assert.equal(await page.locator('[data-focus="subtitle-result:os:1"] .player-search-result-spinner svg').count(), 1);
        assert.equal(await page.locator('[data-focus="subtitle-result:os:1"] .player-search-provider-col').count(), 0);
        assert.equal(await page.locator('[data-focus="subtitle-result:sdl:2"]').getAttribute("aria-disabled"), "true");

        // Failure: warning icon + message + Try Again + Back.
        await show(page, playing(withSearch({ phase: "failed", message: "Providers unavailable", canRetry: true, downloadingKey: undefined })));
        assert.equal(await page.locator(".player-search-failure-icon svg").count(), 1);
        assert.equal(await text(page, ".player-search-failure-text"), "Providers unavailable");
        assert.equal(await focused(page), "subtitle-search-retry");
        assert.equal(await text(page, '[data-focus="subtitle-search-retry"]'), "Try Again");
        assert.equal(await text(page, '[data-focus="subtitle-search-back"]'), "Back");
    } finally { await page.close(); }
});

// VideoPane (TVPlayerInfoHUD.swift:795-957, silo-apple e0337595): PICTURE holds Quality and Aspect, PLAYBACK holds Speed and
// Auto-play next; subtitle timing lives only in the Subtitles pane's TIMING group (#1178).
// HUDRowButtonStyle (TVPlayerInfoHUD.swift:450, 479, 482, silo-apple main 71a3beb9): a held panel row scales to 0.98, animated
// easeOut(SiloTheme.fastDuration) = 0.12 s; Reduce Motion keeps the look and drops the animation.
for (const reduced of [false, true]) {
    test(`a held panel row scales to 0.98 as Apple's HUD rows do, in ${reduced ? "reduced" : "normal"} motion`, async () => {
        const { page } = await open();
        const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "1080p", label: "1080p" }], selectedId: "auto" };
        const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
        const look = (key: string): Promise<{ scale: number; pressed: boolean; transitions: string[] }> => page.locator(`[data-focus="${key}"]`).evaluate(node => {
            const css = getComputedStyle(node);
            const transitions = node.getAnimations().filter((animation): animation is CSSTransition => animation instanceof CSSTransition && animation.transitionProperty === "scale")
                .map(animation => `${animation.effect?.getTiming().duration}ms ${animation.effect?.getTiming().easing}`);
            for (const animation of node.getAnimations()) animation.finish();
            return { scale: (css.scale === "none" ? 1 : Number.parseFloat(getComputedStyle(node).scale)) * new DOMMatrix(css.transform).a, pressed: node.hasAttribute("data-pressed"), transitions };
        });
        const hold = (): Promise<void> => page.evaluate(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { keyCode: 13, bubbles: true, cancelable: true })); });
        const release = (): Promise<void> => page.evaluate(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keyup", { keyCode: 13, bubbles: true, cancelable: true })); });
        try {
            await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
            await show(page, { ...playing({ ...TRACKS, quality, subtitleTools: ALL_TOOLS }), hud });
            await openTransport(page, "playback");
            await remote(page, DOWN);
            for (const key of ["video-quality", "video-speed"]) {
                await page.locator(`[data-focus="${key}"]`).focus();
                const focusedLook = await look(key);
                assert.equal(focusedLook.scale, 1, `${key}: a focused row does not scale`);
                await hold();
                const held = await look(key);
                assert.equal(held.pressed, true);
                assert.ok(Math.abs(held.scale - 0.98) < 1e-6, `${key}: held at 0.98, not ${held.scale}`);
                assert.deepEqual(held.transitions, reduced ? [] : ["120ms ease-out"], `${key}: easeOut 0.12 s, none in Reduce Motion`);
                await page.evaluate(() => { const node = document.activeElement as HTMLElement; node.blur(); node.focus(); });
                await release();
                assert.equal((await look(key)).scale, 1, `${key}: back to 1 once the press ends`);
            }
            // Select released on the row itself, with no blur first, also ends the press.
            await page.locator('[data-focus="video-speed"]').focus();
            const row = await page.locator('[data-focus="video-speed"]').elementHandle();
            assert.ok(row !== null);
            await hold();
            assert.equal(await row.evaluate(node => node.hasAttribute("data-pressed")), true);
            await release();
            // Release opens Speed's choices, which redraws the panel: the released row must not keep the press, nor the row now focused.
            assert.equal(await row.evaluate(node => node.hasAttribute("data-pressed")), false, "released Select ends the row's press");
            const live = await page.evaluate(() => { const node = document.activeElement; if (node === null) return null; for (const animation of node.getAnimations()) animation.finish(); const css = getComputedStyle(node); return { pressed: node.hasAttribute("data-pressed"), scale: (css.scale === "none" ? 1 : Number.parseFloat(css.scale)) * new DOMMatrix(css.transform).a }; });
            assert.deepEqual(live, { pressed: false, scale: 1 }, "the focused row after release is at rest");
            await remote(page, BACK);
            assert.equal(await focused(page), "video-speed", "Back returns from Speed's choices to its row");
            await remote(page, BACK);
            await openTransport(page, "audio");
            const track = await focused(page);
            assert.equal(track, "file:42:audio:0", "focus reaches the first Audio track, not a Speed choice");
            assert.ok(track !== null);
            await hold();
            assert.ok(Math.abs((await look(track)).scale - 0.98) < 1e-6, `the track row ${track} is a HUD row too`);
            await page.evaluate(() => { const node = document.activeElement as HTMLElement; node.blur(); node.focus(); });
            await release();
        } finally { await page.close(); }
    });
}

test("Video groups Quality and Aspect under PICTURE and Speed, Auto-play next and Sleep Timer under PLAYBACK, with no Subtitle delay", async () => {
    const { page } = await open();
    const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "1080p", label: "1080p" }], selectedId: "auto" };
    const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing({ ...TRACKS, quality, subtitleTools: ALL_TOOLS }), hud });
        await page.evaluate(() => document.fonts.ready);
        await openTransport(page, "playback");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-quality");
        assert.deepEqual(await page.locator(".player-menu-quality .player-menu-column > .player-menu-heading").allTextContents(), ["PICTURE", "PLAYBACK"]);
        const rows = (column: string): Promise<string[]> => page.locator(`.player-menu-column-${column} [data-focus]`).evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText.replace("\n", " = ")));
        assert.deepEqual(await rows("picture"), ["Quality = Auto", "Aspect = Fit"]);
        assert.deepEqual(await rows("playback"), ["Speed = 1×", "Auto-play next = On", "Sleep Timer = Off", "Stats"]);
        assert.equal(await page.locator(".player-menu-column-picture .player-setting-chevron").count(), 2);
        assert.equal(await page.locator(".player-menu-column-playback .player-setting-chevron").count(), 3, "the toggle has no chevron");
        assert.equal(await page.locator('.player-menu-quality [data-focus="subtitle-video-delay"]').count(), 0);
        await capture(page, "player-video-panes");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-aspect");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "video-aspect", "Right does not jump between stacked sections");
        await remote(page, DOWN);
        assert.equal(await focused(page), "video-speed");
        await remote(page, DOWN);
        assert.equal(await focused(page), "auto-next");
        await capture(page, "player-video-last-row");
        await remote(page, UP);
        assert.equal(await focused(page), "video-speed");
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-picker-title"), "Playback Speed");
        assert.deepEqual(await page.locator(".player-menu-picker [data-focus]").evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText)), ["1×", "2×"]);
        await remote(page, BACK);
        assert.equal(await focused(page), "video-speed");
        await remote(page, LEFT);
        assert.equal(await focused(page), "video-speed");
        await remote(page, UP);
        assert.equal(await focused(page), "video-aspect");
        await remote(page, UP);
        assert.equal(await focused(page), "video-quality");
        await remote(page, UP);
        assert.equal(await focused(page), "playback-info", "Up returns to the detail rows");
        await remote(page, BACK);
        await openTransport(page, "subtitles");
        assert.equal(await page.locator('.player-menu-subtitles [data-focus="subtitle-delay"]').count(), 1, "the delay stays in Subtitles' TIMING");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

for (const [row, opener, command] of [
    ["subtitle-delay", "subtitles", 'subtitleTool {"kind":"delay","milliseconds":100}'],
    ["video-aspect", "playback", "setVideo aspect Stretch"],
    ["video-speed", "playback", "setVideo speed 2"],
    ["video-sleep", "playback", "setSleepTimer 5"],
] as const) {
    test(`Apple closes top-level ${row} on a choice and restores the opener`, async () => {
        const { page } = await open();
        const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
        try {
            await show(page, { ...playing({ ...TRACKS, subtitleTools: ALL_TOOLS }), hud });
            await openTransport(page, opener);
            await stepTo(page, DOWN, row);
            await remote(page, ENTER);
            await remote(page, DOWN);
            await remote(page, ENTER);
            assert.equal(await menuShown(page), false);
            assert.equal(await focused(page), opener);
            assert.deepEqual(await commands(page), [command]);
            if (row === "subtitle-delay") {
                await show(page, playing({ ...TRACKS, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, message: "Could not save delay" } } }));
                assert.equal(await text(page, ".player-status"), "Could not save delay");
            } else {
                await show(page, { ...playing({ ...TRACKS, subtitleTools: ALL_TOOLS }), hud: { ...hud, busy: true, message: "Could not change this setting" } });
                await page.clock.runFor(6000);
                assert.equal(await page.locator(".player-status").isVisible(), true, "a pending change outlasts the transport");
                assert.equal(await text(page, ".player-status"), "Could not change this setting");
            }
        } finally { await page.close(); }
    });
}

test("Brightness explains the subtitle setting below the rows and the remote skips the note", async () => {
    const { page } = await open();
    const brightness = { range: "hdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness } } });
        await stepTo(page, DOWN, "subtitle-brightness");
        assert.equal(await page.locator('[data-focus="subtitle-brightness"] .player-setting-glyph svg').count(), 1);
        await remote(page, ENTER);
        const dialog = page.locator(".player-appearance-dialog");
        assert.equal(await dialog.locator(".player-appearance-eyebrow").innerText(), "BRIGHTNESS");
        assert.equal(await dialog.locator(".player-appearance-title").innerText(), "HDR Brightness");
        const note = dialog.getByText("Dims subtitles without making them transparent. Applies to text, ASS, and image-based subtitles.", { exact: true });
        assert.equal(await note.isVisible(), true);
        assert.equal(await focused(page), "subtitle-brightness:hdr");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-brightness:sdr");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-device");
        assert.equal(await text(page, '[data-focus="subtitle-device"] .player-setting-label'), "Only on this TV");
        const bounds = await note.boundingBox();
        const toggle = await dialog.locator('[data-focus="subtitle-device"]').boundingBox();
        assert.ok(bounds && toggle && bounds.y >= toggle.y + toggle.height);
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-device");
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-brightness:sdr");
    } finally { await page.close(); }
});

test("Brightness stays in the original order when the active range changes", async () => {
    const { page } = await open();
    const view = (range: "sdr" | "hdr"): TrackView => ({ ...TRACKS, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness: { range, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false } } } });
    try {
        await openSubtitleOptions(page, view("hdr"));
        await stepTo(page, DOWN, "subtitle-brightness");
        await remote(page, ENTER);
        await show(page, playing(view("sdr")));
        assert.equal(await focused(page), "subtitle-brightness:hdr");
        assert.equal(await text(page, ".player-appearance-title"), "SDR Brightness");
        assert.equal(await page.locator(".player-appearance-rows button").first().getAttribute("data-focus"), "subtitle-brightness:hdr");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-brightness:sdr");
    } finally { await page.close(); }
});

test("Brightness restores a range after selection and keeps the device toggle in the dialog", async () => {
    const { page } = await open();
    const brightness = { range: "sdr" as const, levels: { sdr: 80, hdr: 40, dolbyVision: 75 }, deviceScope: true, deviceOverride: false };
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: { ...ALL_TOOLS, display: { ...ALL_TOOLS.display!, brightness } } });
        await stepTo(page, DOWN, "subtitle-brightness");
        await remote(page, ENTER);
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await text(page, ".player-menu-picker-title"), "HDR Brightness");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-brightness:hdr");
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-device");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-device");
        assert.deepEqual(await commands(page), ['subtitleTool {"kind":"brightness","range":"hdr","percent":50}', 'subtitleTool {"kind":"device","enabled":true}']);
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-brightness");
    } finally { await page.close(); }
});

test("Auto-play next is hidden without Next Up and the sleep timer remains usable while switching tracks", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...TRACKS, change: { state: "changing" } }));
        await openTransport(page, "playback");
        await stepTo(page, DOWN, "video-sleep");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-picker:0");
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await focused(page), "playback");
        assert.deepEqual(await commands(page), ["setSleepTimer 5"]);
        await remote(page, ENTER);
        assert.equal(await page.locator('[data-focus="auto-next"]').count(), 0);
    } finally { await page.close(); }
});

test("Apple exposes primary controls only when tracks exist and focuses AI first otherwise", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...aiTracks(), subtitles: [], subtitleTools: ALL_TOOLS }));
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "ai-menu");
        assert.equal(await page.locator(".player-menu-column-tracks").count(), 0);
        await show(page, playing({ ...aiTracks(), subtitleTools: ALL_TOOLS }));
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, ENTER);
        await show(page, playing({ ...aiTracks(), subtitles: [], subtitleTools: ALL_TOOLS }));
        assert.equal(await focused(page), "ai-menu");
    } finally { await page.close(); }
});

test("Subtitles opens AI results when the file has no tracks of its own", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...aiTracks({ results: [{ id: "result-1", label: "AI-translated · French" }] }), subtitles: [], selectedSubtitleId: undefined }));
        await openTransport(page, "subtitles");
        assert.equal(await focused(page), "subtitle-primary");
        await remote(page, ENTER);
        assert.equal(await page.locator('[data-focus="ai-result:result-1"]').isVisible(), true);
        await stepTo(page, DOWN, "ai-result:result-1");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), false);
        assert.deepEqual((await commands(page)).slice(-1), ["selectAIResult result-1"]);
    } finally { await page.close(); }
});

test("a refused Quality choice returns to the Quality row with its error", async () => {
    const { page } = await open();
    const quality = { choices: [{ id: "auto", label: "Auto" }, { id: "1080p", label: "1080p" }], selectedId: "auto" };
    const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: true, busy: false };
    try {
        await show(page, { ...playing({ ...TRACKS, quality }), hud });
        await openTransport(page, "playback");
        await page.locator('[data-focus="video-quality"]').focus();
        await remote(page, ENTER);
        await page.locator('[data-focus="subtitle-picker:1080p"]').focus();
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-hud").isVisible(), false, "the choice closes the HUD while it runs");
        await show(page, { ...playing({ ...TRACKS, quality, change: { state: "changing", kind: "quality" } }), hud });
        assert.equal(await text(page, ".player-status"), "Changing quality");
        await show(page, { ...playing({ ...TRACKS, quality, change: { state: "refused", message: "This quality is unavailable." } }), hud });
        assert.equal(await page.locator(".player-hud").isVisible(), true, "a refusal reopens Playback");
        assert.equal(await focused(page), "video-quality");
        assert.equal(await page.locator('[data-focus="video-quality"]').getAttribute("aria-description"), "This quality is unavailable.");
        assert.equal(await text(page, ".player-quality-error"), "This quality is unavailable.");
        await remote(page, BACK);
        assert.equal(await focused(page), "playback");
        assert.equal(await menuShown(page), false);
        await remote(page, ENTER);
        await page.locator('[data-focus="video-quality"]').focus();
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitle-picker:auto");
        await remote(page, ENTER);
        assert.equal(await menuShown(page), false);
        await show(page, { ...playing({ ...TRACKS, quality, change: { state: "refused", message: "This quality is unavailable." } }), hud });
        assert.equal(await menuShown(page), false, "selecting the unchanged quality cannot reopen an old refusal");
        assert.equal(await focused(page), "playback");
        assert.equal(await page.locator(".player-status").isVisible(), false, "the old refusal is not the result of the unchanged choice");
    } finally { await page.close(); }
});

// InfoPane (TVPlayerInfoHUD.swift:600-739): TITLE then NOW PLAYING with Video, Audio, Subtitles, Playback and Chapter.
test("Info shows Apple's TITLE column and a NOW PLAYING column of one row per fact, focused as one scrollable pane", async () => {
    const { page } = await open();
    const item = (overrides: Partial<ItemDetail>): ItemDetail => ({ ...decodeItemDetail(JSON.parse(readFileSync(new URL("../../src/contracts/v2/fixtures/get_catalog_item_ok.json", import.meta.url), "utf8"))), ...overrides });
    const metadata = item({ type: "episode", title: "Pilot", year: 2019, contentRating: "PG", genres: ["Drama"], seriesTitle: "The Show" });
    const hud = { chapters: [{ title: "Opening", seconds: 0 }, { title: "Second", seconds: 700 }], chapterState: "ready" as const, metadata, overview: "An overview.", stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), title: "Pilot", seriesTitle: "The Show", seasonNumber: 1, episodeNumber: 2, hud });
        await page.evaluate(() => document.fonts.ready);
        await openDetail(page, "info");
        assert.equal(await focused(page), "info");
        assert.deepEqual(await page.locator(".player-menu-info .player-menu-heading").allTextContents(), ["TITLE", "NOW PLAYING"]);
        assert.deepEqual(await page.locator(".player-info-column:first-child > *:not(.player-menu-heading)").allInnerTexts(), ["THE SHOW", "Pilot", "S1 · E2", "2h", "An overview."]);
        assert.deepEqual(await page.locator(".player-info-column:last-child .player-info-row").evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText.replace(/\s+/, " = "))), ["Video = 1080p", "Audio = English · EAC3 5.1", "Subtitles = Off", "Playback = Direct play", "Chapter = Second"]);
        await capture(page, "player-info");
        await remote(page, DOWN);
        assert.equal(await focused(page), "info", "the pane is the one focus target");
        await remote(page, UP);
        assert.equal(await focused(page), "info");
        await show(page, { ...playing(TRACKS), hud: { ...hud, metadata: item({ type: "movie", year: 1995, seriesTitle: undefined }) } });
        assert.deepEqual(await page.locator(".player-info-column:first-child > *:not(.player-menu-heading)").allInnerTexts(), ["The Movie", "1995  ·  2h", "An overview."], "a film has no series or episode line, and its year leads the runtime");
    } finally { await page.close(); }
});

// StatsPane + PlaybackStatsPanel two-column layout (TVPlayerInfoHUD.swift:745-790, PlaybackStatsPanel.swift:33-38, :74-89):
// PLAYBACK on the left, a divider, STREAM over ENGINE on the right; an empty section has no heading.
// #729 review: a direct-play subtitle switch keeps the subtitle rows choosable, so a viewer can make the choice the controller holds for
// when the switch settles. Other rows, and every row during another change, stay locked.
test("during a direct-play subtitle switch the subtitle rows stay choosable and Enter sends the choice (#538)", async () => {
    const { page } = await open();
    try {
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:1", subtitleMode: "render", change: { state: "changing", kind: "subtitle" } }));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        assert.equal(await page.locator('[data-focus="file:42:subtitle:2"]').getAttribute("aria-disabled"), "false");
        assert.equal(await page.locator('[data-focus="subtitles-off"]').getAttribute("aria-disabled"), "false");
        await page.locator('[data-focus="file:42:subtitle:2"]').focus();
        const before = await commands(page);
        await remote(page, ENTER);
        assert.deepEqual((await commands(page)).slice(before.length), ["selectSubtitle file:42:subtitle:2"]);
        assert.equal(await focused(page), "subtitles");
        await remote(page, ENTER);
        await remote(page, ENTER);
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:1", subtitleMode: "render", change: { state: "changing" } }));
        assert.equal(await page.locator('[data-focus="file:42:subtitle:2"]').getAttribute("aria-disabled"), "true", "another change still locks them");
    } finally { await page.close(); }
});

test("Stats lays out PLAYBACK beside STREAM and ENGINE with one row per fact, focused as one scrollable pane", async () => {
    const { page } = await open();
    const hud = { chapters: [], chapterState: "ready" as const, stats: STATS, speeds: [1, 2], aspects: ["Fit", "Stretch"] as const, speed: 1, aspect: "Fit" as const, autoNext: false, busy: false };
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...playing(TRACKS), hud });
        await page.evaluate(() => document.fonts.ready);
        await openDetail(page, "stats");
        assert.equal(await focused(page), "stats");
        const sections = await page.locator(".player-stats-column").evaluateAll(columns => columns.map(column => Array.from(column.querySelectorAll(".player-stats-heading")).map(node => node.textContent)));
        assert.deepEqual(sections, [["Playback"], ["Stream", "Engine"]]);
        assert.equal(await page.locator(".player-stats-heading").first().evaluate(node => getComputedStyle(node).textTransform), "uppercase");
        assert.equal(await page.locator(".player-stats > .player-stats-divider").count(), 1);
        const rows = await page.locator(".player-stats-label").evaluateAll(nodes => nodes.map(node => `${node.textContent} = ${node.nextElementSibling?.textContent}`));
        assert.deepEqual(rows, [
            "Playback = Direct play · MP4", "Video = H.264 · 1920×1080 · 23.976 fps · 8.0 Mbps", "Dynamic range = SDR", "Audio = English · EAC3 5.1", "Subtitles = Off", "Diagnostics = Validated original playback", " = HDR was tone-mapped to SDR.",
            "Playback status = Playing", "Delivery = Original HTTP", "Source = media.example",
        ]);
        assert.equal(await page.locator(".player-menu-stats [data-focus]").count(), 1);
        await capture(page, "player-stats");
        await remote(page, DOWN);
        assert.equal(await focused(page), "stats");
        await capture(page, "player-stats-last-row");
        await remote(page, UP);
        assert.equal(await focused(page), "stats");
        await show(page, { ...playing(TRACKS), hud: { ...hud, stats: { ...STATS, stream: [] } } });
        assert.deepEqual(await page.locator(".player-stats-heading").allTextContents(), ["Playback", "Engine"], "a section with no rows has no heading");
    } finally { await page.close(); }
});

for (const [trigger, heading] of [["subtitle-delay", "Subtitle Delay"], ["subtitle-appearance:fontSize", "Subtitle Size"], ["subtitle-appearance:position", "Subtitle Position"], ["subtitle-appearance:fontColor", "Text Color"]] as const) {
    test(`the ${heading} picker keeps its heading in the panel while its options scroll`, async () => {
        const { page } = await open();
        const tracks: TrackView = { ...TRACKS, subtitleTools: {
            search: { offered: true, unavailableReason: "", phase: "closed", suggested: [], other: [], language: undefined, status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined },
            display: { delay: true, styling: true, deviceScope: true, textOpacity: true, delayMs: 0, appearance: DEFAULT_APPEARANCE, deviceOverride: false, busy: false, message: "" },
            overlay: true,
        } };
        try {
            await page.emulateMedia({ reducedMotion: "reduce" });
            await show(page, playing(tracks));
            await page.evaluate(() => document.fonts.ready);
            await openTransport(page, "subtitles");
            if (trigger.startsWith("subtitle-appearance:")) {
                await page.locator('[data-focus="subtitle-appearance"]').focus();
                await remote(page, ENTER);
            }
            await page.locator(`[data-focus="${trigger}"]`).focus();
            await remote(page, ENTER);
            const geometry = await page.evaluate(() => {
                const box = (node: Element | null): DOMRect | undefined => node?.getBoundingClientRect();
                const panel = box(document.querySelector(".player-menu"));
                const pane = document.querySelector(".player-menu-subtitles");
                const heading = box(pane?.querySelector(".player-menu-picker-title") ?? null);
                const focus = box(document.activeElement);
                const options = pane?.querySelector(".player-menu-picker-options");
                return { panel, heading, focus, headingText: pane?.querySelector(".player-menu-picker-title")?.textContent, paneScroll: pane?.scrollTop ?? -1, scrolled: (options?.scrollTop ?? 0) > 0, overflows: options !== null && options !== undefined && options.scrollHeight > options.clientHeight };
            });
            assert.equal(geometry.headingText, heading);
            assert.ok(geometry.panel && geometry.heading && geometry.focus);
            assert.equal(geometry.paneScroll, 0);
            assert.ok(geometry.heading.top >= geometry.panel.top && geometry.heading.bottom <= geometry.panel.bottom, "heading is inside the panel");
            assert.ok(geometry.focus.top >= geometry.heading.bottom && geometry.focus.bottom <= geometry.panel.bottom, "focused option sits below the heading, inside the panel");
            if (trigger === "subtitle-delay") {
                assert.equal(await focused(page), "subtitle-picker:0");
                assert.ok(geometry.overflows && geometry.scrolled, "the middle delay value scrolls the options, not the heading");
            }
        } finally { await page.close(); }
    });
}

test("Apple exposes primary tracks with unsupported formats disabled and skips them in both directions", async () => {
    const { page } = await open();
    try {
        const subtitles = [{ id: "file:42:subtitle:0", label: "English" }, { id: "file:42:subtitle:1", label: "Japanese", detail: "Unsupported format", unavailable: true }];
        await show(page, playing({ ...TRACKS, subtitles, selectedSubtitleId: "file:42:subtitle:1" }));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        assert.equal(await focused(page), "subtitles-off", "an unsupported selection falls back to Off");
        assert.equal(await page.locator('[data-focus="subtitles-off"]').getAttribute("aria-pressed"), "true");
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:subtitle:0");
        assert.equal(await page.locator('[data-focus="file:42:subtitle:1"]').getAttribute("aria-disabled"), "true");
        assert.equal(await page.locator('[data-focus="file:42:subtitle:0"]').getAttribute("aria-disabled"), "false");
        assert.match(await text(page, '[data-focus="file:42:subtitle:1"]'), /Unsupported format/);
        const before = await commands(page);
        await page.locator('[data-focus="file:42:subtitle:1"]').evaluate(node => (node as HTMLButtonElement).click());
        assert.deepEqual(await commands(page), before);
        await page.locator('[data-focus="file:42:subtitle:1"] .player-choice-detail').dispatchEvent("click");
        assert.deepEqual(await commands(page), before, "a click on the disabled reason cannot commit the previous row");
        assert.equal(await focused(page), "file:42:subtitle:0");
        await page.locator('[data-focus="file:42:subtitle:0"]').focus();
        await remote(page, ENTER);
        assert.deepEqual((await commands(page)).slice(before.length), ["selectSubtitle file:42:subtitle:0"]);
    } finally { await page.close(); }
});

test("Select on a finished AI result, and on Cancel, Try Again and Back in subtitle search, reaches the player", async () => {
    const { page } = await open();
    const ai = { ...AI_VIEW, available: { translate: false, transcribe: false }, languages: [], quota: undefined, results: [{ id: "opaque-result", label: "AI-translated · FR" }] };
    type SearchState = NonNullable<TrackView["subtitleTools"]>["search"];
    const searching = (patch: Partial<SearchState>): TrackView => ({ ...TRACKS, subtitleTools: { overlay: false, search: {
        offered: true, unavailableReason: "", phase: "languages", suggested: [], other: [{ code: "en", label: "English" }], language: "en",
        status: "", message: "", warnings: [], canRetry: false, results: [], downloadingKey: undefined, ...patch,
    } } });
    const choose = async (view: TrackView, id: string): Promise<string[]> => {
        await show(page, playing(view));
        await page.locator(`[data-focus="${id}"]`).focus();
        const before = (await commands(page)).length;
        await remote(page, ENTER);
        return (await commands(page)).slice(before);
    };
    try {
        await openSubtitleOptions(page, { ...TRACKS, ai });
        await remote(page, ENTER);
        assert.deepEqual(await choose({ ...TRACKS, ai }, "ai-result:opaque-result"), ["selectAIResult opaque-result"]);
        assert.equal(await focused(page), "subtitles");
        await remote(page, ENTER);
        assert.deepEqual(await choose(searching({ phase: "searching" }), "subtitle-search-cancel"), ['subtitleTool {"kind":"search-back"}']);
        const failed = searching({ phase: "failed", message: "Providers unavailable", canRetry: true });
        assert.deepEqual(await choose(failed, "subtitle-search-retry"), ['subtitleTool {"kind":"search-retry"}']);
        assert.deepEqual(await choose(failed, "subtitle-search-back"), ['subtitleTool {"kind":"search-back"}']);
    } finally { await page.close(); }
});

test("an unavailable AI result explains why it cannot be selected", async () => {
    const { page } = await open();
    const ai = { ...AI_VIEW, available: { translate: false, transcribe: false }, languages: [], quota: undefined, results: [{ id: "opaque-result", label: "AI-transcribed", unavailable: true }] };
    try {
        await show(page, playing({ ...TRACKS, ai }));
        await openTransport(page, "subtitles");
        await remote(page, ENTER);
        for (let index = 0; index < TRACKS.subtitles.length + 2; index++) await remote(page, DOWN);
        assert.equal(await focused(page), "file:42:subtitle:2");
        assert.equal(await page.locator('[data-focus="ai-result:opaque-result"]').getAttribute("aria-disabled"), "true");
        assert.match(await text(page, '[data-focus="ai-result:opaque-result"]'), /Unsupported format/);
        const before = await commands(page);
        await page.locator('[data-focus="ai-result:opaque-result"]').evaluate(node => (node as HTMLButtonElement).click());
        assert.deepEqual(await commands(page), before);
    } finally { await page.close(); }
});

// SubtitlesPane.timingRows (TVPlayerInfoHUD.swift, silo-apple main): Sync to Audio, the running job's progress, Reset Timing, then the note.
const SYNC_TIMING: NonNullable<TrackView["syncTiming"]> = { key: "stored-7", canSync: true, canReset: true, busy: false, inProgress: false, forbidden: undefined, progress: undefined, note: undefined };
const openSubtitleOptions = async (page: Page, view: TrackView): Promise<void> => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await show(page, playing(view));
    await openTransport(page, "subtitles");
};
const timingRows = (page: Page): Promise<(string | null)[][]> => page.evaluate(() => Array.from(document.querySelectorAll(".player-menu-list .player-menu-group")).filter(group => group.querySelector(".player-menu-heading")?.textContent === "TIMING").map(group => Array.from(group.querySelectorAll("[data-focus]")).map(row => row.getAttribute("data-focus"))));

test("TIMING lists Delay, Sync to Audio and Reset Timing in Apple's order, with the result under them", async () => {
    const { page } = await open();
    try {
        const note = { text: "Synced to the audio: −3.0 s", tone: "plain" as const };
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, note } });
        assert.deepEqual(await timingRows(page), [["subtitle-delay", "subtitle-sync", "subtitle-reset-timing"]]);
        assert.equal(await page.locator('[data-focus="subtitle-sync"] .player-setting-label').textContent(), "Sync to Audio");
        assert.equal(await page.locator('[data-focus="subtitle-reset-timing"] .player-setting-label').textContent(), "Reset Timing");
        for (const id of ["subtitle-sync", "subtitle-reset-timing"]) assert.equal(await page.locator(`[data-focus="${id}"] .player-setting-chevron`).count(), 0, `${id} opens nothing`);
        const order = await page.evaluate(() => Array.from(document.querySelectorAll(".player-menu-group:nth-child(2) > .player-menu-group-rows > *")).map(node => node.getAttribute("data-focus") ?? node.className));
        assert.deepEqual(order, ["subtitle-delay", "subtitle-sync", "subtitle-reset-timing", "player-sync-note player-sync-note-plain"]);
        assert.equal(await text(page, ".player-sync-note"), "Synced to the audio: −3.0 s");
        assert.equal(await page.locator(".player-sync-note").evaluate(node => getComputedStyle(node).color), "rgba(255, 255, 255, 0.55)");
        assert.deepEqual(await page.evaluate(() => ["subtitle-sync", "subtitle-reset-timing"].map(id => document.querySelector(`[data-focus="${id}"] .player-setting-glyph svg`)?.getBoundingClientRect().width)), [22, 22]);
    } finally { await page.close(); }
});

test("the note under TIMING takes Apple's colours: error, warning, result and the Sync to Audio hint", async () => {
    const { page } = await open();
    try {
        const cases = [["error", "rgb(255, 140, 140)"], ["warning", "rgba(255, 193, 7, 0.9)"], ["plain", "rgba(255, 255, 255, 0.55)"], ["hint", "rgba(255, 255, 255, 0.45)"]] as const;
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: SYNC_TIMING });
        for (const [tone, colour] of cases) {
            await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, note: { text: `A ${tone} note`, tone } } }));
            assert.equal(await text(page, ".player-sync-note"), `A ${tone} note`);
            assert.equal(await page.locator(".player-sync-note").evaluate(node => getComputedStyle(node).color), colour, tone);
        }
    } finally { await page.close(); }
});

test("Select on Sync to Audio and Reset Timing sends the selected track's key, and does nothing while a request or job runs", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: SYNC_TIMING });
        await page.locator('[data-focus="subtitle-sync"]').focus();
        await remote(page, ENTER);
        await page.locator('[data-focus="subtitle-reset-timing"]').focus();
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["syncSubtitle stored-7", "resetSubtitleTiming stored-7"]);
        for (const running of [{ busy: true }, { inProgress: true, progress: { percent: 40, phase: "Listening to the audio…" } }]) {
            await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, ...running } }));
            for (const id of ["subtitle-sync", "subtitle-reset-timing"]) {
                const row = page.locator(`[data-focus="${id}"]`);
                assert.equal(await row.getAttribute("aria-disabled"), "false", "a row never goes inert under focus");
                await row.focus();
                await remote(page, ENTER);
            }
        }
        assert.deepEqual(await commands(page), ["syncSubtitle stored-7", "resetSubtitleTiming stored-7"]);
    } finally { await page.close(); }
});

test("a running sync renames the row, shows the progress bar and phase, and neither takes focus", async () => {
    const { page } = await open();
    try {
        const syncTiming = { ...SYNC_TIMING, inProgress: true, progress: { percent: 40, phase: "Listening to the audio…" }, note: undefined };
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming });
        assert.equal(await page.locator('[data-focus="subtitle-sync"] .player-setting-label').textContent(), "Syncing…");
        assert.equal(await text(page, ".player-sync-percent"), "40%");
        assert.equal(await text(page, ".player-sync-phase"), "Listening to the audio…");
        assert.equal(await page.locator('.player-sync-progress[role="progressbar"]').getAttribute("aria-valuenow"), "40");
        assert.equal(await page.locator('.player-sync-progress[role="progressbar"]').getAttribute("aria-label"), "Subtitle sync progress");
        const filled = await page.locator(".player-sync-fill").evaluate(node => node.getBoundingClientRect().width / node.parentElement!.getBoundingClientRect().width);
        assert.ok(Math.abs(filled - 0.4) < 0.01, `the bar is 40% full, not ${filled}`);
        assert.equal(await page.locator(".player-sync-note").count(), 0, "no hint while it runs");
        assert.equal(await page.locator(".player-sync-progress [data-focus]").count(), 0);
        await page.locator('[data-focus="subtitle-sync"]').focus();
        await remote(page, DOWN);
        assert.equal(await focused(page), "subtitle-reset-timing", "Down passes the progress block");
        await remote(page, UP);
        assert.equal(await focused(page), "subtitle-sync");
    } finally { await page.close(); }
});

test("a refusal leaves one dimmed Sync to Audio row with the server's message, and nothing to focus", async () => {
    const { page } = await open();
    try {
        const forbidden = "This server doesn't allow changing subtitle timing.";
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, forbidden, canReset: true } });
        assert.deepEqual(await timingRows(page), [["subtitle-delay"]]);
        const row = page.locator(".player-menu-column-options .player-setting[disabled]");
        assert.equal(await row.count(), 1);
        assert.equal(await row.locator(".player-setting-label").textContent(), "Sync to Audio");
        assert.equal(await row.locator(".player-choice-detail").textContent(), forbidden);
        assert.equal(await row.evaluate(node => getComputedStyle(node).opacity), "0.35");
        assert.equal(await page.locator(".player-sync-note").count(), 0);
    } finally { await page.close(); }
});

test("TIMING holds the sync rows without Delay, and the Subtitles menu shows them without subtitle tools", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: { search: { ...CLOSED_SEARCH, offered: false }, overlay: false }, syncTiming: SYNC_TIMING });
        assert.deepEqual(await paneHeadings(page), ["TRACKS", "TIMING"]);
        assert.deepEqual(await timingRows(page), [["subtitle-sync", "subtitle-reset-timing"]]);
        await show(page, playing({ ...TRACKS, syncTiming: { ...SYNC_TIMING, canReset: false } }));
        assert.deepEqual(await timingRows(page), [["subtitle-sync"]]);
    } finally { await page.close(); }
});

test("focus moves to a neighbour only when its Sync or Reset row disappears", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: SYNC_TIMING });
        await page.locator('[data-focus="subtitle-reset-timing"]').focus();
        await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, note: { text: "Doesn't match", tone: "warning" } } }));
        assert.equal(await focused(page), "subtitle-reset-timing", "an update that keeps the row keeps focus");
        await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, canReset: false } }));
        assert.equal(await focused(page), "subtitle-sync", "Reset Timing goes: Sync to Audio takes focus");
        await show(page, playing({ ...TRACKS, subtitleTools: ALL_TOOLS, syncTiming: { ...SYNC_TIMING, canReset: false, forbidden: "This server doesn't allow changing subtitle timing." } }));
        assert.equal(await focused(page), "subtitle-delay", "a refusal hands focus to Delay");
        await show(page, playing({ ...TRACKS, subtitleTools: { search: { ...CLOSED_SEARCH, offered: false }, overlay: false }, syncTiming: SYNC_TIMING }));
        await page.locator('[data-focus="subtitle-sync"]').focus();
        await show(page, playing({ ...TRACKS, subtitleTools: { search: { ...CLOSED_SEARCH, offered: false }, overlay: false }, syncTiming: { ...SYNC_TIMING, forbidden: "x" } }));
        assert.equal(await focused(page), "subtitle-primary", "with no Delay, focus returns to the tracks");
    } finally { await page.close(); }
});

const SECONDARY: NonNullable<TrackView["secondary"]> = {
    choices: [
        { id: "file:42:subtitle:0", label: "English", unavailable: true },
        { id: "file:42:subtitle:1", label: "English (Signs) · Forced" },
        { id: "file:42:subtitle:4", label: "Spanish", detail: "SRT" },
    ],
    selectedId: undefined,
};

test("Apple exposes primary and secondary subtitle rows with separate track pickers", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: SECONDARY });
        assert.deepEqual(await page.locator('.player-menu-column-tracks [data-focus]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["subtitle-primary", "subtitle-secondary"]);
        assert.equal(await focused(page), "subtitle-primary");

        await remote(page, ENTER);
        assert.deepEqual(await paneHeadings(page), ["SUBTITLES"]);
        assert.deepEqual(await page.locator('.player-menu-column-tracks [data-focus]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["subtitles-off", ...TRACKS.subtitles.map(track => track.id)]);
        assert.equal(await focused(page), "file:42:subtitle:0");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-primary");

        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.deepEqual(await paneHeadings(page), ["SECONDARY SUBTITLES"]);
        assert.equal(await focused(page), "secondary-off");
        assert.equal(await page.locator('[data-focus="secondary:file:42:subtitle:0"]').count(), 0);
        await remote(page, DOWN);
        assert.equal(await focused(page), "secondary:file:42:subtitle:1");
        await remote(page, ENTER);
        assert.equal(await page.locator(".player-hud").isVisible(), false);
        assert.equal(await focused(page), "subtitles");
        assert.deepEqual(await commands(page), ["selectSecondarySubtitle file:42:subtitle:1"]);
    } finally { await page.close(); }
});

test("the secondary picker follows live inventory and falls back to the primary row when unavailable", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: SECONDARY });
        assert.equal(await text(page, '[data-focus="subtitle-primary"] .player-setting-value'), "English");
        assert.equal(await text(page, '[data-focus="subtitle-secondary"] .player-setting-value'), "Off");
        await remote(page, DOWN);
        await remote(page, ENTER);
        const column = await page.evaluate(() => Array.from(document.querySelectorAll(".player-menu-column-tracks [data-focus]")).map(node => [node.getAttribute("data-focus"), node.getAttribute("aria-disabled"), node.getAttribute("aria-pressed")]));
        assert.deepEqual(column, [["secondary-off", "false", "true"], ["secondary:file:42:subtitle:1", "false", "false"], ["secondary:file:42:subtitle:4", "false", "false"]]);
        assert.equal(await text(page, '[data-focus="secondary-off"]'), "Off");
        const style = await page.locator(".player-menu-column-tracks h2", { hasText: "SECONDARY" }).evaluate(node => { const css = getComputedStyle(node); return [css.fontSize, css.fontWeight, css.letterSpacing, css.paddingTop, css.marginTop]; });
        assert.deepEqual(style.slice(0, 3), [capped(14), "600", "1.6px"]);
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: { ...SECONDARY, selectedId: "file:42:subtitle:4" } }));
        assert.equal(await page.locator('[data-focus="secondary-off"]').getAttribute("aria-pressed"), "false");
        assert.equal(await page.locator('[data-focus="secondary:file:42:subtitle:4"]').getAttribute("aria-pressed"), "true");
        await remote(page, BACK);
        assert.equal(await focused(page), "subtitle-secondary");
        await remote(page, ENTER);
        assert.equal(await focused(page), "secondary:file:42:subtitle:4");
        await show(page, playing({ ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: { choices: SECONDARY.choices.slice(0, 1), selectedId: undefined } }));
        assert.equal(await page.locator('[data-focus="subtitle-secondary"]').count(), 0);
        assert.equal(await focused(page), "subtitle-primary");
    } finally { await page.close(); }
});

test("a secondary choice and Off each close the menu and return to Subtitles", async () => {
    const { page } = await open();
    try {
        await openSubtitleOptions(page, { ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: SECONDARY });
        for (const id of ["secondary:file:42:subtitle:4", "secondary-off"]) {
            await remote(page, DOWN);
            await remote(page, ENTER);
            await page.locator(`[data-focus="${id}"]`).focus();
            await remote(page, ENTER);
            assert.equal(await focused(page), "subtitles");
            assert.equal(await menuShown(page), false);
            if (id !== "secondary-off") await remote(page, ENTER);
        }
        assert.deepEqual(await commands(page), ["selectSecondarySubtitle file:42:subtitle:4", "selectSecondarySubtitle off"]);
    } finally { await page.close(); }
});

test("Up and Down skip disabled formats in the secondary picker", async () => {
    const { page } = await open();
    const disabled = { id: "unsupported", label: "French", unavailable: true, detail: "Unsupported format" };
    try {
        await openSubtitleOptions(page, { ...TRACKS, selectedSubtitleId: "file:42:subtitle:0", secondary: { ...SECONDARY, choices: [disabled, ...SECONDARY.choices] } });
        await remote(page, DOWN);
        await remote(page, ENTER);
        assert.equal(await page.locator('[data-focus="secondary:unsupported"]').evaluate(node => getComputedStyle(node).opacity), "0.35");
        await remote(page, DOWN);
        assert.equal(await focused(page), "secondary:file:42:subtitle:1", "Down passes the dimmed row");
        await remote(page, UP);
        assert.equal(await focused(page), "secondary-off", "Up passes it too");
        await page.locator('[data-focus="secondary:file:42:subtitle:1"]').focus();
        await remote(page, UP);
        assert.equal(await focused(page), "secondary-off", "from the row below, Up passes it as well");
        assert.deepEqual(await commands(page), []);
    } finally { await page.close(); }
});

test("a passive timeline never lowers lower-third captions and a hidden header releases top captions", async () => {
    const { page } = await open();
    try {
        const view = (position: "lower-third" | "top") => ({
            ...playing(TRACKS), captions: { text: "Primary", secondaryText: "Secondary", appearance: { ...DEFAULT_APPEARANCE, position } },
            hud: { chapters: [], chapterState: "ready" as const, overview: "Film", stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit" as const, autoNext: false, busy: false },
        });
        const tops = () => page.locator(".player-captions, .player-captions-secondary").evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().top));
        await show(page, view("lower-third"));
        await remote(page, BACK);
        const lower = await tops();
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-bar-passive").isVisible(), true);
        assert.deepEqual(await tops(), lower);
        await page.clock.runFor(3000);
        await show(page, view("top"));
        const top = await tops();
        await remote(page, UP);
        assert.notDeepEqual(await tops(), top);
        await openTransport(page, "playback");
        assert.deepEqual(await tops(), top);
        await stepTo(page, DOWN, "playback-info");
        await remote(page, ENTER);
        assert.deepEqual(await tops(), top);
    } finally { await page.close(); }
});

test("the second line draws under the primary at Apple's offsets for each position (lower third #797)", async () => {
    const { page } = await open();
    try {
        const view = (position: "bottom" | "lower-third" | "top") => ({ ...playing(TRACKS), captions: { text: "Primary", secondaryText: "Secondary", appearance: { ...DEFAULT_APPEARANCE, position } } });
        const offsets = async () => page.evaluate(() => {
            const read = (selector: string): [string, string] => { const node = document.querySelector<HTMLElement>(selector)!; return [node.style.top, node.style.bottom]; };
            return [read(".player-captions"), read(".player-captions-secondary")];
        });
        await show(page, view("bottom"));
        assert.deepEqual(await offsets(), [["auto", "8%"], ["auto", "17%"]]);
        await show(page, view("lower-third"));
        // AetherSubtitleOverlay.swift:414-423 (silo-apple 449ba47): the lower third's primary sits 27% up, not 25%.
        assert.deepEqual(await offsets(), [["auto", "27%"], ["auto", "36%"]]);
        // The picture without controls respects the saved offset. With controls the caption clears the timeline.
        assert.equal(await page.locator(".player-captions").evaluate(node => getComputedStyle(node).bottom), "310px");
        await remote(page, BACK);
        const insets = await page.evaluate(() => {
            const viewport = document.querySelector(".player-captions")!.parentElement!.getBoundingClientRect();
            return [".player-captions", ".player-captions-secondary"].map(selector => (viewport.bottom - document.querySelector(selector)!.getBoundingClientRect().bottom) / viewport.height);
        });
        assert.ok(Math.abs((insets[0] ?? 0) - 0.27) < 0.001 && Math.abs((insets[1] ?? 0) - 0.36) < 0.001, `rendered 27% and 36% up: ${insets.join(", ")}`);
        await show(page, view("top"));
        assert.deepEqual(await offsets(), [["8%", "auto"], ["17%", "auto"]]);
        assert.equal(await text(page, ".player-captions-secondary"), "Secondary");
        const boxes = await page.evaluate(() => ["player-captions", "player-captions-secondary"].map(name => document.querySelector(`.${name} span`)!.getBoundingClientRect().top));
        assert.ok((boxes[1] ?? 0) > (boxes[0] ?? 0), "at the top the second line sits below the first");
        await show(page, { ...view("bottom"), captions: { text: "Primary", secondaryText: "", appearance: DEFAULT_APPEARANCE } });
        assert.equal(await page.locator(".player-captions-secondary").isHidden(), true);
    } finally { await page.close(); }
});

test("the player takes its layout from the language it shows, not from a page that reads right to left", async () => {
    const { page } = await open();
    try {
        await page.evaluate(() => document.documentElement.setAttribute("dir", "rtl"));
        await show(page, playing(TRACKS));
        assert.equal(await page.locator('[data-screen="player"]').evaluate(node => getComputedStyle(node).direction), "ltr");
        // English on a page marked right to left: the keys are the same as in English.
        await openDetail(page, "info");
        assert.equal(await focused(page), "info");
        await page.locator('[data-focus="info"]').focus();
        assert.ok(await page.locator(".player-menu-info").isVisible(), "Playback opened Info");
    } finally { await page.close(); }
});

test("Up Next shows a spinner while loading, a Shuffling badge, and Pick Another beside Play Now (#778)", async () => {
    const { page, logs } = await open();
    try {
        // Loading state: spoke spinner sits beside "Finding the next episode" / "Picking at random".
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "resolving", next: undefined, retryable: false, shuffle: true, shuffleScopeLabel: "Movies" });
        assert.equal(await page.locator(".player-next-spinner").isVisible(), true);
        assert.equal(await text(page, ".player-error .player-title"), "Picking at random");
        assert.equal(await page.locator(".player-shuffle-badge").isVisible(), true);
        assert.equal(await text(page, ".player-shuffle-badge"), "Shuffling Movies");
        assert.equal(await page.locator('[data-focus="pick-another"]').isVisible(), false);

        // Ready state: spinner hides and Pick Another sits beside Play Now.
        const nextPick = { contentId: "movie-2", fileId: "43", title: "Second", startSeconds: 0, shuffleId: "sh1", shuffleScopeLabel: "Breaking Bad · Season 2" };
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "ready", next: nextPick, retryable: false, shuffle: true, shuffleScopeLabel: "Breaking Bad · Season 2", countdown: 10, autoNext: true });
        assert.equal(await page.locator(".player-next-spinner").isVisible(), false);
        assert.equal(await text(page, ".player-shuffle-badge"), "Shuffling Breaking Bad · Season 2");
        assert.equal(await page.locator('[data-focus="pick-another"]').isVisible(), true);
        assert.equal(await text(page, '[data-focus="pick-another"]'), "Pick Another");
        // Focus stayed on Exit Playback during resolving; Left walks back along the row.
        await remote(page, LEFT);
        assert.equal(await focused(page), "pick-another");
        await remote(page, LEFT);
        assert.equal(await focused(page), "play-next");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "pick-another", "the ring takes no focus");
        // Countdown redraws must keep focus on Pick Another instead of dropping it back to Play Now.
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "ready", next: nextPick, retryable: false, shuffle: true, shuffleScopeLabel: "Breaking Bad · Season 2", countdown: 9, autoNext: true });
        assert.equal(await focused(page), "pick-another");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["pickAnother"]);

        // Error line appears below the action row when Pick Another fails.
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "ready", next: nextPick, retryable: false, shuffle: true, shuffleScopeLabel: "Breaking Bad · Season 2", shuffleActionError: "upNext.pickAnotherFailed", countdown: 10, autoNext: true });
        assert.equal(await page.locator(".player-shuffle-error").isVisible(), true);
        assert.equal(await text(page, ".player-shuffle-error"), "Couldn't pick another.");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

// silo-apple b4da090b: PlayerView.nextUpPanel and actionRow draw a Shuffle's pre-end card like its finished card.
test("the pre-end Shuffle card shows the badge, Play Next Up, Pick Another, Keep Watching and Exit Playback on one row, and keeps focus (#1026)", async () => {
    const { page, logs } = await open();
    try {
        const pick = { contentId: "movie-2", fileId: "43", title: "Second", startSeconds: 0, shuffleId: "sh1", shuffleScopeLabel: "Movies" };
        const card = { next: pick, deck: [], countdown: 20, countdownTotal: 30, status: "Up Next at Random", shuffle: true as const, shuffleScopeLabel: "Movies" };
        await show(page, { ...playing(TRACKS), upNext: card });
        assert.equal(await text(page, ".player-shuffle-badge"), "Shuffling Movies");
        for (const id of ["play-next", "pick-another", "keep-watching", "back"]) assert.equal(await page.locator(`[data-focus="${id}"]`).isVisible(), true, id);
        assert.equal(await text(page, '[data-focus="pick-another"]'), "Pick Another");
        const tops = await page.evaluate(() => ["play-next", "pick-another", "keep-watching", "back"].map(id => document.querySelector(`[data-focus="${id}"]`)!.getBoundingClientRect().top));
        assert.equal(new Set(tops).size, 1, `one row: ${tops.join()}`);
        assert.equal(await focused(page), "play-next");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "pick-another");
        await show(page, { ...playing(TRACKS), upNext: { ...card, countdown: 19 } });
        assert.equal(await focused(page), "pick-another");
        await show(page, { ...playing(TRACKS), upNext: { ...card, countdown: 18, next: { ...pick, contentId: "movie-3", fileId: "44", title: "Third" } } });
        assert.equal(await focused(page), "pick-another");
        await remote(page, ENTER);
        await remote(page, RIGHT);
        assert.equal(await focused(page), "keep-watching");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "back");
        assert.deepEqual(await commands(page), ["pickAnother"]);
        await show(page, { ...playing(TRACKS), upNext: { ...card, shuffleActionError: "upNext.pickAnotherFailed" } });
        assert.equal(await text(page, ".player-shuffle-error"), "Couldn't pick another.");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Chapters draws numbered cards with a play symbol for current chapter and untitled fallback (#779)", async () => {
    const { page, logs } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, {
            ...playing(TRACKS),
            positionSeconds: 850,
            hud: {
                chapters: [{ title: "Opening", seconds: 0 }, { title: undefined, seconds: 800 }],
                chapterState: "ready",
                stats: STATS,
                speeds: [],
                aspects: [],
                speed: undefined,
                aspect: undefined,
                autoNext: undefined,
                busy: false,
            },
        });
        await openDetail(page, "info");
        assert.match(await text(page, ".player-menu-info"), /Chapter\s+Chapter 2/);

        // Only supported Auto-play settings are offered. AVPlay can still limit Aspect and Speed.
        await remote(page, BACK);
        await remote(page, DOWN);
        assert.equal(await page.locator('[data-focus="video-empty"]').count(), 0);
        assert.equal(await focused(page), "video-aspect");
        assert.equal(await page.locator('[data-focus="auto-next"]').count(), 0);
        for (const id of ["video-aspect", "video-speed"]) {
            assert.equal(await page.locator(`[data-focus="${id}"]`).count(), 1);
            assert.equal(await page.locator(`[data-focus="${id}"]`).getAttribute("aria-disabled"), "true");
            assert.equal(await page.locator(`[data-focus="${id}"] .player-setting-value`).count(), 0);
        }

        await stepTo(page, UP, "playback-chapters");
        await remote(page, ENTER);
        assert.equal(await focused(page), "chapter:1");
        await remote(page, UP);
        assert.equal(await focused(page), "chapter:1", "Up stays on the focused card");
        await remote(page, LEFT);
        assert.equal(await focused(page), "chapter:0");
        const cap = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--silo-sf-cap-scale")));
        const inspect = (key: string) => page.locator(`[data-focus="${key}"]`).evaluate(row => {
            const rowRect = row.getBoundingClientRect();
            const num = row.querySelector<HTMLElement>(".player-chapter-number");
            const title = row.querySelector<HTMLElement>(".player-chapter-title");
            const play = row.querySelector<HTMLElement>(".player-chapter-playing");
            const time = row.querySelector<HTMLElement>(".player-chapter-time");
            const metrics = (el: HTMLElement | null) => {
                if (el === null) return null;
                const css = getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                return { text: el.textContent ?? "", size: parseFloat(css.fontSize), weight: css.fontWeight, color: css.color, width: rect.width, height: rect.height, left: rect.left, cy: rect.top + rect.height / 2 };
            };
            return {
                afterContent: getComputedStyle(row, "::after").content,
                rowX: rowRect.left,
                hasPlaySvg: (play?.querySelector("svg") ?? null) !== null,
                num: metrics(num),
                title: metrics(title),
                play: metrics(play),
                time: metrics(time),
            };
        });
        assert.equal((await inspect("chapter:1")).play?.color, "rgb(255, 255, 255)");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "chapter:1");
        const focusedCurrent = await inspect("chapter:1");
        const unfocusedFirst = await inspect("chapter:0");

        assert.equal(await page.locator('[data-focus="chapter:1"]').getAttribute("aria-label"), null);
        assert.equal(focusedCurrent.afterContent, "none");
        assert.equal(focusedCurrent.hasPlaySvg, true);
        assert.equal(unfocusedFirst.hasPlaySvg, false);
        assert.equal(focusedCurrent.title?.text, "Chapter 2");
        assert.equal(unfocusedFirst.title?.text, "Opening");
        assert.equal(unfocusedFirst.num?.text, "01");
        assert.equal(focusedCurrent.num?.text, "02");

        assert.ok(focusedCurrent.num && focusedCurrent.title && focusedCurrent.play && focusedCurrent.time);
        assert.ok(unfocusedFirst.rowX < focusedCurrent.rowX);
        assert.ok(focusedCurrent.num.cy < focusedCurrent.time.cy && focusedCurrent.time.cy < focusedCurrent.title.cy);
        assert.ok(focusedCurrent.play.left < focusedCurrent.title.left);
        assert.ok(Math.abs(focusedCurrent.play.cy - focusedCurrent.title.cy) < 2);
        assert.deepEqual([focusedCurrent.num.width, focusedCurrent.num.height], [256, 144]);
        assert.ok(Math.abs(focusedCurrent.num.size - 48 * cap) < 0.05);
        assert.equal(focusedCurrent.num.weight, "700");
        assert.equal(focusedCurrent.num.color, "rgb(255, 255, 255)");
        assert.equal(unfocusedFirst.num?.color, "rgb(255, 255, 255)");

        assert.ok(Math.abs(focusedCurrent.title.size - 22 * cap) < 0.05);
        assert.equal(focusedCurrent.title.weight, "600");
        assert.equal(focusedCurrent.title.color, "rgb(0, 0, 0)");
        assert.equal(unfocusedFirst.title?.color, "rgb(255, 255, 255)");

        assert.ok(Math.abs(focusedCurrent.play.width - 16 * cap) < 0.05);
        assert.equal(focusedCurrent.play.color, "rgb(0, 0, 0)");

        assert.ok(Math.abs(focusedCurrent.time.size - 18 * cap) < 0.05);
        assert.equal(focusedCurrent.time.weight, "600");
        assert.equal(focusedCurrent.time.color, "rgb(255, 255, 255)");
        assert.equal(unfocusedFirst.time?.color, "rgb(255, 255, 255)");

        await remote(page, LEFT);
        assert.equal(await focused(page), "chapter:0");
        assert.equal((await inspect("chapter:1")).play?.color, "rgb(255, 255, 255)");
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

const UP_NEXT_EPISODE = {
    contentId: "episode:s1e13",
    fileId: "43",
    title: "Harbor Lights chapter 1.3",
    startSeconds: 0,
    episode: true as const,
    seriesTitle: "Harbor Lights",
    seasonNumber: 1,
    episodeNumber: 13,
    overview: "A storm closes the harbor.",
    airDate: "2022-02-18",
    runtimeMinutes: 57,
    backdropUrl: "/images/harbor-113.jpg",
};

const UP_NEXT_SHUFFLE_COMPLETION: Extract<PlaybackView, { phase: "completion" }> = {
    phase: "completion",
    status: "upNext.headingShuffle",
    state: "ready",
    retryable: false,
    next: UP_NEXT_EPISODE,
    shuffle: true,
    shuffleScopeLabel: "Season 1",
    shuffleActionError: "upNext.pickAnotherFailed",
    countdown: 10,
    autoNext: true,
};

const UP_NEXT_OBSERVED_SELECTORS = [
    ".player-error",
    '[data-focus="play-next"]',
    ".player-next-backdrop",
    ".player-countdown",
    ".player-next-series",
    ".player-next-spinner",
    ".player-shuffle-badge",
    ".player-shuffle-error",
    ".player-error .player-title",
] as const;

async function stubUpNextImages(page: Page): Promise<void> {
    await page.route("**/images/**", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' }));
}

async function startUpNextObserver(page: Page, selectors: readonly string[] = UP_NEXT_OBSERVED_SELECTORS): Promise<void> {
    await page.evaluate((targetSelectors) => {
        const win = window as typeof window & {
            __upNextEvents?: string[];
            __upNextMutations?: string[];
            __upNextObserver?: MutationObserver;
        };
        const events: string[] = [];
        const mutations: string[] = [];
        win.__upNextEvents = events;
        win.__upNextMutations = mutations;
        const playNext = document.querySelector<HTMLElement>('[data-focus="play-next"]')!;
        for (const type of ["blur", "focus", "focusout", "transitionrun", "transitionstart"] as const) {
            playNext.addEventListener(type, () => events.push(type));
        }
        const observer = new MutationObserver((records) => {
            for (const record of records) {
                if (record.type !== "attributes" || record.attributeName === null || !(record.target instanceof Element)) continue;
                const current = record.target.getAttribute(record.attributeName);
                if (current !== record.oldValue) {
                    const tag = record.target.getAttribute("data-focus") ?? record.target.className;
                    mutations.push(`${tag}:${record.attributeName}:${record.oldValue ?? "null"}->${current ?? "null"}`);
                }
            }
        });
        for (const selector of targetSelectors) {
            const node = document.querySelector(selector);
            if (node !== null) observer.observe(node, { attributes: true, attributeOldValue: true, attributeFilter: ["hidden", "class"] });
        }
        win.__upNextObserver = observer;
    }, [...selectors]);
}

async function stopUpNextObserver(page: Page): Promise<{ events: string[]; mutations: string[] }> {
    return page.evaluate(() => {
        const win = window as typeof window & {
            __upNextEvents?: string[];
            __upNextMutations?: string[];
            __upNextObserver?: MutationObserver;
        };
        win.__upNextObserver?.disconnect();
        return { events: win.__upNextEvents ?? [], mutations: win.__upNextMutations ?? [] };
    });
}

async function settlePlayNextFocus(page: Page): Promise<{ backgroundColor: string; color: string }> {
    return page.locator('[data-focus="play-next"]').evaluate(node => {
        for (const animation of node.getAnimations()) animation.finish();
        node.getBoundingClientRect();
        const css = getComputedStyle(node);
        return { backgroundColor: css.backgroundColor, color: css.color };
    });
}

async function readPlayNextState(page: Page): Promise<{ focused: boolean; animations: number; backgroundColor: string; color: string }> {
    return page.locator('[data-focus="play-next"]').evaluate(node => {
        const css = getComputedStyle(node);
        return {
            focused: document.activeElement === node,
            animations: node.getAnimations().length,
            backgroundColor: css.backgroundColor,
            color: css.color,
        };
    });
}

async function holdEnterOnPlayNextAcross(page: Page, redraws: () => Promise<void>): Promise<void> {
    await page.evaluate(() => { window.player.commands.length = 0; });
    assert.equal(await focused(page), "play-next");
    await keyEvent(page, "keydown", ENTER);
    assert.equal(await page.locator('[data-focus="play-next"]').evaluate(node => node.hasAttribute("data-pressed")), true);
    await redraws();
    assert.equal(await focused(page), "play-next");
    assert.equal(await page.locator('[data-focus="play-next"]').evaluate(node => node.hasAttribute("data-pressed")), true);
    assert.deepEqual(await commands(page), []);
    await keyEvent(page, "keyup", ENTER);
    assert.deepEqual(await commands(page), ["playNext"]);
}

test("Up Next Play Now stays focused and steady without blur, transition, or DOM churn during pre-end ticks (#991)", async () => {
    const { page, logs } = await open();
    try {
        await stubUpNextImages(page);
        await show(page, { ...playing(TRACKS), positionSeconds: 700, upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, countdownTotal: 30, status: "Up Next" } });
        assert.equal(await focused(page), "play-next");
        assert.deepEqual(await settlePlayNextFocus(page), { backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
        await page.clock.runFor(50);

        await startUpNextObserver(page);
        for (const tick of [
            { phase: "playing" as const, positionSeconds: 701, countdown: 29 },
            { phase: "playing" as const, positionSeconds: 702, countdown: 28 },
            { phase: "paused" as const, positionSeconds: 702, countdown: 27 },
        ]) {
            await show(page, {
                ...playing(TRACKS),
                phase: tick.phase,
                positionSeconds: tick.positionSeconds,
                upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: tick.countdown, countdownTotal: 30, status: "Up Next" },
            });
            assert.deepEqual(await readPlayNextState(page), { focused: true, animations: 0, backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
            await page.clock.runFor(50);
        }
        // Background overlay-hide timer firing while Up Next is open also leaves Play Now steady.
        await page.clock.runFor(5000);
        assert.deepEqual(await readPlayNextState(page), { focused: true, animations: 0, backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
        assert.deepEqual(await stopUpNextObserver(page), { events: [], mutations: [] });

        // Consecutive pre-end loading ticks also avoid flipping spinner/title visibility or classes.
        await show(page, { ...playing(TRACKS), positionSeconds: 703, upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true } });
        await page.clock.runFor(50);
        await startUpNextObserver(page, [".player-next-spinner", ".player-error .player-title"]);
        await show(page, { ...playing(TRACKS), positionSeconds: 704, upNext: { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true } });
        assert.deepEqual((await stopUpNextObserver(page)).mutations, []);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Up Next Play Now stays focused and steady during completion countdown ticks (#991)", async () => {
    const { page, logs } = await open();
    try {
        await stubUpNextImages(page);
        const baseCompletion: Extract<PlaybackView, { phase: "completion" }> = {
            ...UP_NEXT_SHUFFLE_COMPLETION,
            shuffleActionError: undefined,
        };
        await show(page, baseCompletion);
        assert.equal(await focused(page), "play-next");
        assert.deepEqual(await settlePlayNextFocus(page), { backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
        await page.clock.runFor(50);

        await startUpNextObserver(page);
        for (const countdown of [9, 8]) {
            await show(page, { ...baseCompletion, countdown });
            assert.deepEqual(await readPlayNextState(page), { focused: true, animations: 0, backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" });
            await page.clock.runFor(50);
        }
        assert.deepEqual(await stopUpNextObserver(page), { events: [], mutations: [] });

        // Consecutive completion resolving ticks avoid flipping spinner/badge/title classes.
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "resolving", next: undefined, retryable: false, shuffle: true, shuffleScopeLabel: "Movies" });
        await page.clock.runFor(50);
        await startUpNextObserver(page, [".player-next-spinner", ".player-shuffle-badge", ".player-error .player-title"]);
        await show(page, { phase: "completion", status: "upNext.headingShuffle", state: "resolving", next: undefined, retryable: false, shuffle: true, shuffleScopeLabel: "Movies" });
        assert.deepEqual((await stopUpNextObserver(page)).mutations, []);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Select held on Up Next Play Now across playback, marker, timer, and completion redraws activates playNext once (#991)", async () => {
    const { page, logs } = await open();
    try {
        await stubUpNextImages(page);
        const creditsMarker: SkipMarker = { kind: "credits", startSeconds: 700, endSeconds: 730 };
        const preEndView = { ...playing(TRACKS), positionSeconds: 700, upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, countdownTotal: 30, status: "Up Next" } };
        const completionReady: Extract<PlaybackView, { phase: "completion" }> = {
            phase: "completion",
            status: "upNext.headingEnded",
            state: "ready",
            retryable: false,
            next: UP_NEXT_EPISODE,
            countdown: 10,
            autoNext: true,
        };

        await show(page, preEndView);
        await holdEnterOnPlayNextAcross(page, async () => {
            await show(page, { ...preEndView, positionSeconds: 701, skipMarker: creditsMarker, upNext: { ...preEndView.upNext, countdown: 29 } });
            await show(page, { ...preEndView, phase: "paused", positionSeconds: 701, skipMarker: undefined, upNext: { ...preEndView.upNext, countdown: 28 } });
            await page.clock.runFor(5000);
            await show(page, { ...preEndView, positionSeconds: 702, upNext: { ...preEndView.upNext, countdown: 27 } });
        });

        // Reaching EOF into ready completion while holding Enter on Play Now also preserves the press.
        await show(page, preEndView);
        await holdEnterOnPlayNextAcross(page, async () => {
            await show(page, completionReady);
        });

        await show(page, completionReady);
        await holdEnterOnPlayNextAcross(page, async () => {
            await show(page, { ...completionReady, countdown: 9 });
        });
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Select held on Up Next Play Now cancels when the next candidate changes before release (#991)", async () => {
    const { page, logs } = await open();
    try {
        await stubUpNextImages(page);
        const replacement = { ...UP_NEXT_EPISODE, contentId: "episode:s1e14", fileId: "44", title: "Chapter 1.4" };
        const sameContentOtherFile = { ...UP_NEXT_EPISODE, fileId: "45" };
        const shuffleCompletion: Extract<PlaybackView, { phase: "completion" }> = {
            phase: "completion",
            status: "upNext.headingShuffle",
            state: "ready",
            retryable: false,
            shuffle: true,
            next: UP_NEXT_EPISODE,
            countdown: 10,
            autoNext: true,
        };

        // Completion candidate swap (e.g. an in-flight Pick Another landing while Select is held), including A -> B -> A before release.
        await show(page, shuffleCompletion);
        assert.equal(await focused(page), "play-next");
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...shuffleCompletion, next: replacement });
        await show(page, shuffleCompletion);
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), []);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext"]);

        // Pre-end candidate file swap also cancels the held press until a fresh Enter press.
        await page.evaluate(() => { window.player.commands.length = 0; });
        const preEnd = { ...playing(TRACKS), positionSeconds: 700, upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, countdownTotal: 30, status: "Up Next" } };
        await show(page, preEnd);
        assert.equal(await focused(page), "play-next");
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...preEnd, upNext: { ...preEnd.upNext, next: sameContentOtherFile } });
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), []);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext"]);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("Up Next moves focus cleanly when Play Now becomes unavailable and cleans up all Up Next layers on exit (#991)", async () => {
    const { page, logs } = await open();
    try {
        await stubUpNextImages(page);

        // Pre-end fallbacks: loading, failed, and no candidate move focus to Keep Watching.
        for (const fallback of [
            { next: undefined, deck: [], countdown: undefined, status: "Up Next", loading: true },
            { next: undefined, deck: [], countdown: undefined, status: "Up Next", failed: true },
            { next: undefined, deck: [], countdown: undefined, status: "Up Next" },
        ]) {
            await show(page, playing(TRACKS));
            await show(page, { ...playing(TRACKS), upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, status: "Up Next" } });
            assert.equal(await focused(page), "play-next");
            await show(page, { ...playing(TRACKS), upNext: fallback });
            assert.equal(await page.locator('[data-focus="play-next"]').isHidden(), true);
            assert.equal(await focused(page), "keep-watching");
        }

        // Completion fallbacks: retryable failure -> Retry; non-retryable failure / resolving / ready-without-next -> Close.
        for (const scenario of [
            { view: { phase: "completion" as const, status: "upNext.headingEnded" as const, state: "failed" as const, retryable: true, next: undefined }, expectedFocus: "settings-retry" },
            { view: { phase: "completion" as const, status: "upNext.headingEnded" as const, state: "failed" as const, retryable: false, next: undefined }, expectedFocus: "back" },
            { view: { phase: "completion" as const, status: "upNext.headingEnded" as const, state: "resolving" as const, retryable: false, next: undefined }, expectedFocus: "back" },
            { view: { phase: "completion" as const, status: "upNext.headingFinished" as const, state: "ready" as const, retryable: false, next: undefined }, expectedFocus: "back" },
        ]) {
            await show(page, playing(TRACKS));
            await show(page, { phase: "completion", status: "upNext.headingEnded", state: "ready", retryable: false, next: UP_NEXT_EPISODE, countdown: 10, autoNext: true });
            assert.equal(await focused(page), "play-next");
            await show(page, scenario.view);
            assert.equal(await page.locator('[data-focus="play-next"]').isHidden(), true);
            assert.equal(await focused(page), scenario.expectedFocus);
        }

        // Completion shuffle badges and errors do not leak into a subsequent pre-end Up Next card.
        await show(page, UP_NEXT_SHUFFLE_COMPLETION);
        assert.equal(await page.locator(".player-shuffle-badge").isHidden(), false);
        assert.equal(await page.locator(".player-shuffle-error").isHidden(), false);
        await show(page, { ...playing(TRACKS), upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, status: "Up Next" } });
        assert.equal(await page.locator(".player-shuffle-badge").isHidden(), true);
        assert.equal(await page.locator(".player-shuffle-error").isHidden(), true);

        const assertUpNextCleanedUp = async (): Promise<void> => {
            const state = await page.evaluate(() => {
                const failure = document.querySelector<HTMLElement>(".player-error")!;
                const title = failure.querySelector<HTMLElement>(".player-title")!;
                const hiddenSelectors = [
                    '[data-focus="play-next"]',
                    ".player-next-backdrop",
                    ".player-countdown",
                    ".player-next-spinner",
                    ".player-shuffle-badge",
                    ".player-shuffle-error",
                    ".player-next-series",
                    '[data-focus="stop-shuffling"]',
                    '[data-focus="pick-another"]',
                ];
                return {
                    hasNextUpClass: failure.classList.contains("player-next-up"),
                    allHidden: hiddenSelectors.every(selector => document.querySelector<HTMLElement>(selector)?.hidden === true),
                    leakedClasses: ["player-next-no-deck"].filter(name => failure.classList.contains(name)),
                    leakedTitleClasses: ["player-next-episode-title", "player-next-working"].filter(name => title.classList.contains(name)),
                };
            });
            assert.deepEqual(state, { hasNextUpClass: false, allHidden: true, leakedClasses: [], leakedTitleClasses: [] });
        };

        // Leave Up Next -> normal playback.
        await show(page, UP_NEXT_SHUFFLE_COMPLETION);
        await show(page, playing(TRACKS));
        assert.equal(await page.locator(".player-error").evaluate(node => getComputedStyle(node).display), "none");
        await assertUpNextCleanedUp();
        assert.equal(await focused(page), "pause");

        // Leave Up Next -> error wall.
        await show(page, { ...playing(TRACKS), upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, status: "Up Next" } });
        await show(page, { phase: "error", title: "The Movie", error: { kind: "network" }, retryable: true });
        assert.equal(await page.locator(".player-error").evaluate(node => node.classList.contains("player-error-wall")), true);
        await assertUpNextCleanedUp();
        assert.equal(await focused(page), "settings-retry");

        // Leave Up Next -> loading and closed.
        await show(page, { ...playing(TRACKS), upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, status: "Up Next" } });
        await show(page, { phase: "loading", title: "Next" });
        await assertUpNextCleanedUp();
        assert.equal(await focused(page), "player");

        await show(page, { ...playing(TRACKS), upNext: { next: UP_NEXT_EPISODE, deck: [], countdown: 30, status: "Up Next" } });
        await show(page, { phase: "closed" });
        assert.equal(await page.locator(".player-error").evaluate(node => getComputedStyle(node).display), "none");
        await assertUpNextCleanedUp();
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

test("remote control notices render on the player alert card without stealing focus and yield to reconnecting", async () => {
    const { page, logs } = await open();
    try {
        await show(page, playing(TRACKS));
        assert.equal(await focused(page), "pause");

        await show(page, {
            ...playing(TRACKS),
            remoteNotice: { title: "Admin", message: "Dinner is ready", tone: "info" },
        });
        const info = await page.evaluate(() => {
            const card = document.querySelector<HTMLElement>(".player-alert-notice")!;
            return {
                hidden: card.hidden,
                title: card.querySelector(".player-alert-title")?.textContent,
                detail: card.querySelector(".player-alert-detail")?.textContent,
                warning: card.querySelector(".player-alert-mark")?.classList.contains("player-alert-warning") ?? false,
            };
        });
        assert.deepEqual(info, { hidden: false, title: "Admin", detail: "Dinner is ready", warning: false });
        assert.equal(await focused(page), "pause", "remote notice must not steal remote focus");

        await show(page, {
            ...playing(TRACKS),
            remoteNotice: { title: "Server restarting", message: "Reconnecting shortly", tone: "warning" },
        });
        const warn = await page.evaluate(() => {
            const card = document.querySelector<HTMLElement>(".player-alert-notice")!;
            return {
                hidden: card.hidden,
                title: card.querySelector(".player-alert-title")?.textContent,
                detail: card.querySelector(".player-alert-detail")?.textContent,
                warning: card.querySelector(".player-alert-mark")?.classList.contains("player-alert-warning") ?? false,
            };
        });
        assert.deepEqual(warn, { hidden: false, title: "Server restarting", detail: "Reconnecting shortly", warning: true });

        await show(page, {
            phase: "loading",
            title: "The Movie",
            detail: "reconnecting",
            remoteNotice: { title: "Server restarting", message: "Reconnecting shortly", tone: "warning" },
        });
        const reconnecting = await page.evaluate(() => {
            const card = document.querySelector<HTMLElement>(".player-alert-notice")!;
            return {
                hidden: card.hidden,
                warning: card.querySelector(".player-alert-mark")?.classList.contains("player-alert-warning") ?? false,
                title: card.querySelector(".player-alert-title")?.textContent,
            };
        });
        assert.equal(reconnecting.hidden, false);
        assert.equal(reconnecting.warning, false);
        assert.notEqual(reconnecting.title, "Server restarting");

        await show(page, playing(TRACKS));
        assert.equal(await page.locator(".player-alert-notice").evaluate(node => (node as HTMLElement).hidden), true);
        assert.deepEqual(logs, []);
    } finally { await page.close(); }
});

for (const episodes of [false, true]) test(`shared controls on a ${episodes ? "series episode" : "film"} keep Pause on entry and hide over a paused picture`, async () => {
    const { page } = await open();
    try {
        const item = { ...playing({ ...TRACKS, audio: { state: "ready", choices: [{ id: "one", label: "English" }] } }), ...(episodes ? { nextButton: "episode" as const, title: "Pilot", seriesTitle: "Series", seasonNumber: 1, episodeNumber: 1 } : {}) };
        await show(page, item);
        const row = page.locator(".player-transport button:visible");
        assert.deepEqual(await row.allTextContents(), ["Pause", "Subtitles", "Playback", ...(episodes ? ["Next episode"] : [])]);
        assert.equal(await focused(page), "pause");
        await capture(page, episodes ? "episode" : "film");
        await page.clock.runFor(4999);
        assert.equal(await focused(page), "pause");
        await page.clock.runFor(1);
        assert.equal(await focused(page), "player");
        await show(page, { ...item, skipMarker: { kind: "recap", startSeconds: 720, endSeconds: 800 } });
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["togglePause"]);
        await show(page, { ...item, phase: "paused" });
        await page.clock.runFor(5001);
        assert.equal(await focused(page), "pause");
        if (episodes) await capture(page, "paused-episode");
        await remote(page, BACK);
        await show(page, { ...item, phase: "paused" });
        assert.equal(await focused(page), "player");
        assert.equal(await page.locator(".player-overlay-hidden").count(), 1);
        assert.equal(await page.locator(".player-paused").innerText(), "Paused");
        if (episodes) await capture(page, "paused-picture");
        assert.deepEqual(await commands(page), ["togglePause"]);
        await remote(page, UP);
        assert.equal(await focused(page), "pause");
        await remote(page, BACK);
        await remote(page, BACK);
        assert.deepEqual(await commands(page), ["togglePause", "back"]);
    } finally { await page.close(); }
});

const chapterView = (positionSeconds = 0) => ({
    ...playing(TRACKS), positionSeconds, previewKey: "film-42", hud: {
        chapters: [
            { title: "Part 01", seconds: 0, thumbnailUrl: "/stills/one" },
            { title: "Part 02", seconds: 400, thumbnailUrl: "/broken" },
            { title: "Long title that needs several lines to show the entire chapter name to the viewer. ".repeat(3), seconds: 800 },
        ], chapterState: "ready" as const, stats: NO_STATS, speeds: [], aspects: [], speed: 1, aspect: "Fit" as const, busy: false,
    },
});

test("player rows keep the current chapter, fall back to a preview then text, and retain focus until controls close", async () => {
    const { page } = await open();
    try {
        await page.route("**/stills/*", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="169"><rect width="300" height="169" fill="#355a70"/><path d="M0,130L90,53L190,112L300,40V169H0Z" fill="#162e3e"/></svg>' }));
        await page.route("**/stills/two", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#355a70"/></svg>' }));
        await page.evaluate(() => window.player.setThumbnail(async (seconds, source) => seconds === 400 && source === "chapter" ? {
            url: "https://media.test/stills/two", index: 0, sheet: 0, x: 160, y: 120, width: 160, height: 120, sheetWidth: 320, sheetHeight: 240,
        } : undefined));
        await show(page, chapterView());
        const peek = await page.locator(".player-shelf").boundingBox();
        assert.deepEqual(peek, { x: 0, y: 962, width: 1920, height: 118 });
        assert.equal(await focused(page), "pause");
        await capture(page, "shelf-peek");
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-chapter:0");
        await page.locator(".player-shelf img[src$='/two']").waitFor();
        // A 4:3 tile covers the 300 by 169 frame, cropped evenly above and below.
        assert.deepEqual(await page.locator(".player-shelf img[src$='/two']").evaluate(node => [node.style.width, node.style.height, node.style.left, node.style.top]), ["600px", "450px", "-300px", "-253px"]);
        assert.equal(await page.locator(".player-shelf img[src$='/one']").count(), 1);
        assert.match(await page.locator(".player-shelf :focus").innerText(), /Now playing/);
        assert.equal(await page.locator(".player-shelf :focus .shelf-picture").boundingBox().then(box => box?.y), 760);
        const pause = await page.locator('[data-focus="pause"]').boundingBox();
        assert.ok(pause);
        assert.deepEqual({ ...pause, width: Math.round(pause.width) }, { x: 80, y: 619, width: 161, height: 66 });
        const bar = await page.locator(".player-bar").boundingBox();
        assert.ok(bar);
        assert.equal(bar.y + bar.height / 2, 539);
        await capture(page, "shelf-chapters");
        await remote(page, RIGHT);
        await page.clock.runFor(6000);
        assert.equal(await focused(page), "shelf-chapter:1");
        const replacement = chapterView();
        replacement.hud.chapters[1]!.thumbnailUrl = "/stills/ready";
        await show(page, replacement);
        await page.locator(".player-shelf img[src$='/ready']").waitFor();
        assert.equal(await focused(page), "shelf-chapter:1");
        await remote(page, BACK);
        assert.equal(await focused(page), "pause");
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-chapter:1");
        await remote(page, RIGHT);
        assert.equal(await page.locator(".player-shelf :focus img").count(), 0);
        const rolling = () => page.locator(".player-shelf .shelf-name > span").evaluateAll(nodes => nodes.filter(node => node.getAnimations().length).length);
        assert.equal(await rolling(), 1);
        await remote(page, UP);
        assert.equal(await rolling(), 0);
        await page.clock.runFor(5000);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-chapter:0");
        await remote(page, RIGHT);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 400"]);
        assert.equal(await page.locator(".player-shelf").isVisible(), false);
    } finally { await page.close(); }
});

test("the time line names the chapter being played", async () => {
    const { page } = await open();
    try {
        const name = page.locator(".player-time-chapter");
        await show(page, chapterView(20));
        await remote(page, UP);
        assert.equal(await name.innerText(), "Part 01");
        await show(page, chapterView(420));
        assert.equal(await name.innerText(), "Part 02");
        await show(page, { ...chapterView(420), hud: { ...chapterView().hud, chapters: [] } });
        assert.equal(await name.textContent(), "");
    } finally { await page.close(); }
});

test("player rows keep media order in Arabic and respect Reduce Motion on text chapters", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.evaluate(catalog => window.player.setLanguage("ar", catalog), JSON.parse(readFileSync(new URL("../../src/i18n/catalog/ar.json", import.meta.url), "utf8")));
        await show(page, chapterView(400));
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-chapter:1");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "shelf-chapter:2");
        assert.equal(await page.locator(".player-shelf :focus .shelf-name > span").evaluate(node => node.getAnimations().length), 0);
        await capture(page, "shelf-chapters-ar");
    } finally { await page.close(); }
});

test("Arabic chapter titles and text times mirror inside a left-to-right strip", async () => {
    const { page } = await open();
    try {
        await page.evaluate(catalog => window.player.setLanguage("ar", catalog), JSON.parse(readFileSync(new URL("../../src/i18n/catalog/ar.json", import.meta.url), "utf8")));
        const view = chapterView();
        view.hud.chapters = [{ title: "البداية", seconds: 0 }, { title: "النهاية", seconds: 400 }];
        await show(page, view);
        await page.locator(".shelf-text").first().waitFor();
        await remote(page, DOWN);
        const card = page.locator(".shelf-chapter:focus");
        const time = (await card.locator(".shelf-time").boundingBox())!;
        const caption = (await card.locator(".shelf-caption").boundingBox())!;
        assert.ok(time.x > caption.x + caption.width, "the current time is on the right");
        const title = await card.locator(".shelf-name").evaluate(node => {
            const range = document.createRange();
            range.selectNodeContents(node.firstChild!);
            return node.getBoundingClientRect().right - range.getBoundingClientRect().right;
        });
        assert.ok(Math.abs(title) < 2, "the title aligns to the right");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "shelf-chapter:1");
    } finally { await page.close(); }
});

test("focused chapter keeps its size and title roll until leaving the row", async () => {
    const { page } = await open();
    try {
        await page.route("**/stills/*", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="169"/>' }));
        const view = chapterView(800);
        await show(page, view);
        const card = page.locator('[data-focus="shelf-chapter:2"]');
        await card.locator(".shelf-picture").waitFor({ state: "hidden" });
        await remote(page, DOWN);
        const name = card.locator(".shelf-name > span");
        const box = await card.boundingBox();
        const roll = await name.evaluateHandle(node => node.getAnimations()[0]!);
        assert.equal(await roll.evaluate(animation => !!animation), true);
        const next = chapterView(800);
        next.hud.chapters[2]!.thumbnailUrl = "/stills/ready";
        await show(page, next);
        assert.equal(await focused(page), "shelf-chapter:2");
        assert.deepEqual(await card.boundingBox(), box);
        assert.equal(await name.evaluate((node, animation) => node.getAnimations()[0] === animation, roll), true);
        await remote(page, UP);
        await card.locator("img").waitFor({ state: "attached" });
        await remote(page, DOWN);
        assert.equal(await card.locator(".shelf-picture").isVisible(), true);
        assert.equal(await name.evaluate(node => node.getAnimations().length), 1);
    } finally { await page.close(); }
});

test("a paused chapter selection dismisses controls and seeks once", async () => {
    const { page } = await open();
    try {
        const view = { ...chapterView(), phase: "paused" as const };
        await show(page, view);
        await remote(page, DOWN);
        await remote(page, RIGHT);
        await remote(page, ENTER);
        await show(page, { ...view, positionSeconds: 400 });
        assert.deepEqual(await commands(page), ["seekToSeconds 400"]);
        assert.equal(await focused(page), "player");
        assert.equal(await page.locator(".player-shelf").isVisible(), false);
        assert.equal(await page.locator(".player-paused").isVisible(), true);
    } finally { await page.close(); }
});

test("chapter controls clear captions and Skip, return to Pause and close before media seeks", async () => {
    const { page } = await open();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show(page, { ...chapterView(20), skipMarker: INTRO, captions: { text: "Dialogue", appearance: DEFAULT_APPEARANCE } });
        assert.equal(await focused(page), "skip");
        await remote(page, DOWN);
        assert.equal(await focused(page), "pause");
        await remote(page, RIGHT);
        assert.equal(await focused(page), "subtitles");
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-chapter:0");
        const rect = async (selector: string) => (await page.locator(selector).boundingBox())!;
        const shelf = await rect(".player-shelf");
        const buttons = await rect(".player-transport");
        const bar = await rect(".player-bar");
        const captions = await rect(".player-captions");
        const pill = await rect(".player-skip");
        assert.ok(captions.y + captions.height <= bar.y);
        const times = await rect(".player-time");
        assert.ok(bar.y + bar.height <= times.y && times.y + times.height <= buttons.y);
        assert.ok(buttons.y + buttons.height <= shelf.y && times.y + times.height <= pill.y);
        assert.ok(pill.y + pill.height <= shelf.y);
        await remote(page, BACK);
        assert.equal(await focused(page), "pause");
        await remote(page, DOWN);
        await keyEvent(page, "keydown", ENTER);
        await remote(page, 417);
        await keyEvent(page, "keyup", ENTER);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await commands(page), ["seekBy 10"]);
        await remote(page, DOWN);
        await remote(page, 412);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await commands(page), ["seekBy 10", "seekBy -10"]);
    } finally { await page.close(); }
});

test("a held chapter Select follows its time, independent of a newly arriving Skip", async () => {
    const { page } = await open();
    try {
        const view = chapterView(20);
        await show(page, view);
        await remote(page, DOWN);
        await keyEvent(page, "keydown", ENTER);
        view.hud.chapters[0]!.seconds = 5;
        await show(page, view);
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), []);
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...view, skipMarker: INTRO });
        await keyEvent(page, "keyup", ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 5"]);
    } finally { await page.close(); }
});

test("the chapter title rolls only when it overflows the current card", async () => {
    const { page } = await open();
    try {
        await page.route("**/stills/*", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="169"/>' }));
        const view = chapterView(800);
        view.hud.chapters[2]!.title = "A title that wraps across three lines when displayed under the picture";
        await show(page, view);
        const card = page.locator('[data-focus="shelf-chapter:2"]');
        await card.locator(".shelf-picture").waitFor({ state: "hidden" });
        await remote(page, DOWN);
        const rolls = () => card.locator(".shelf-name > span").evaluate(node => node.getAnimations().length);
        assert.equal(await rolls(), 0);
        view.hud.chapters[2]!.thumbnailUrl = "/stills/ready";
        await show(page, view);
        await card.locator("img").waitFor({ state: "attached" });
        const overflow = await card.locator(".shelf-name").evaluate(node => node.scrollHeight - node.clientHeight > 2);
        assert.equal(await rolls(), Number(overflow), "the roll matches the displayed card after the image loads");
        await remote(page, UP);
        await remote(page, DOWN);
        assert.equal(await rolls(), 1);
        view.hud.chapters[2]!.title = "Scene";
        await show(page, view);
        assert.equal(await rolls(), 0);
    } finally { await page.close(); }
});

const episodeRow = {
    kind: "episodes" as const,
    items: Array.from({ length: 5 }, (_, i) => ({
        contentId: "episode:" + (i + 4), fileId: "file-" + i, title: ["First Light", "The crossing", "The tide turns", "Homeward", "The last watch"][i]!,
        seriesId: "series", seasonNumber: 1, episodeNumber: i + 4, episode: true as const, runtimeMinutes: 42 + i, startSeconds: 0,
        backdropUrl: "/private/still", hideBackdrop: true as const, backdropThumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI",
    })),
};

test("the row names dated and two-part episodes as the episode list does", async () => {
    const { page } = await open();
    try {
        const [dated, pair, other] = episodeRow.items;
        await show(page, { ...playing(TRACKS), seasonNumber: 1, shelf: { kind: "episodes", items: [
            { ...dated!, episodeLabels: "air_date", airDate: "2026-11-20" }, { ...pair!, episodeNumberEnd: 6 }, { ...other!, seasonNumber: 2 },
        ] } });
        assert.deepEqual(await page.locator(".shelf-code").allInnerTexts(), ["Nov 20, 2026", "S1·E5–E6", "S2 E6"]);
    } finally { await page.close(); }
});

test("a row that arrives after Down opens from the button it was pressed on", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, RIGHT);
        const button = await focused(page);
        assert.notEqual(button, "pause");
        await remote(page, DOWN);
        assert.equal(await focused(page), button);
        await show(page, { ...playing(TRACKS), shelf: episodeRow });
        assert.equal(await focused(page), "shelf-episode:0");
        await remote(page, UP);
        assert.equal(await focused(page), button);
    } finally { await page.close(); }
});

test("Next Episodes remembers its selection separately from Chapters and never loads a hidden still", async () => {
    const { page } = await open();
    try {
        let requests = 0;
        page.on("request", request => { if (request.url().includes("/private/")) requests++; });
        await show(page, { ...chapterView(), seriesTitle: "The shore", title: "Arrival", seasonNumber: 1, episodeNumber: 3, shelf: episodeRow });
        await remote(page, DOWN);
        await remote(page, RIGHT);
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-shelf h2:visible").innerText(), "Next Episodes");
        assert.match(await page.locator(".player-shelf :focus").innerText(), /E4/);
        assert.equal(await page.locator(".player-shelf :focus canvas").count(), 1);
        assert.deepEqual(await page.locator(".player-shelf :focus").boundingBox(), { x: 80, y: 760, width: 300, height: 274 });
        await capture(page, "shelf-episodes");
        await remote(page, RIGHT);
        await remote(page, UP);
        assert.equal(await focused(page), "shelf-chapter:1");
        await remote(page, DOWN);
        assert.match(await page.locator(".player-shelf :focus").innerText(), /E5/);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext episode:5 file-1"]);
        assert.equal(requests, 0);
    } finally { await page.close(); }
});

test("a film without chapters opens On Deck, with a title return immediately after Pause", async () => {
    const { page } = await open();
    try {
        const returnTitle = { contentId: "old", fileId: "first", title: "Arrival", startSeconds: 400, episode: true as const, seriesId: "series", seasonNumber: 1, episodeNumber: 3 };
        await show(page, { ...playing(TRACKS), shelf: { kind: "deck", items: [{ contentId: "film", fileId: "f1", title: "Harbour", startSeconds: 0, durationSeconds: 7200 }] } });
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-shelf h2:visible").innerText(), "On Deck");
        await capture(page, "shelf-deck");
        await remote(page, BACK);
        await show(page, { ...playing(TRACKS), title: "First Light", seriesId: "series", seasonNumber: 1, episodeNumber: 4, returnTitle });
        await remote(page, RIGHT);
        assert.equal(await focused(page), "return-title");
        assert.match(await page.locator(":focus").innerText(), /Return to E3/);
        await capture(page, "shelf-return-title");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext old first"]);
    } finally { await page.close(); }
});

for (const from of [370, 369, 430, 431]) test("a jump to 6:40 from " + from + " offers the old time only beyond 30 seconds for exactly 6 seconds", async () => {
    const { page } = await open();
    try {
        await show(page, chapterView(from));
        await remote(page, DOWN);
        if (from < 400) await remote(page, RIGHT);
        await remote(page, ENTER);
        const button = page.locator('[data-focus="return-time"]');
        const offered = Math.abs(from - 400) > 30;
        assert.equal(await button.isVisible(), offered);
        await page.clock.runFor(5999);
        assert.equal(await button.isVisible(), offered);
        await page.clock.runFor(1);
        assert.equal(await button.isVisible(), false);
        assert.deepEqual(await commands(page), ["seekToSeconds 400"]);
    } finally { await page.close(); }
});

test("Select over the picture returns to the old time once after a chapter jump", async () => {
    const { page } = await open();
    try {
        await show(page, chapterView(400));
        await remote(page, DOWN);
        await remote(page, LEFT);
        await remote(page, ENTER);
        assert.match(await page.locator('[data-focus="return-time"]').innerText(), /Return to 6:40/);
        const fill = page.locator('[data-focus="return-time"] .player-skip-fill');
        assert.equal(await fill.evaluate(node => getComputedStyle(node).animationDuration), "6s");
        await page.clock.runFor(1500);
        await capture(page, "shelf-return-time");
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["seekToSeconds 0", "seekToSeconds 400"]);
        assert.equal(await page.locator('[data-focus="return-time"]').isVisible(), false);
    } finally { await page.close(); }
});

test("Return to time survives a seek reload, yields to Skip Intro and clears on a new title", async () => {
    const { page } = await open();
    try {
        await show(page, chapterView(400));
        await remote(page, DOWN);
        await remote(page, LEFT);
        await remote(page, ENTER);
        const button = page.locator('[data-focus="return-time"]');
        await show(page, { phase: "loading", title: "The Movie", seekTarget: 0 });
        assert.equal(await button.isVisible(), false);
        await show(page, { ...chapterView(20), skipMarker: INTRO });
        assert.equal(await pill(page), "Skip Intro");
        assert.equal(await button.isVisible(), false);
        await show(page, chapterView(61));
        assert.equal(await button.isVisible(), true);
        await show(page, { phase: "loading", title: "New" });
        await show(page, { ...playing(TRACKS), title: "New" });
        assert.equal(await button.isVisible(), false);
    } finally { await page.close(); }
});

test("a shuffled film uses Up Next and a long episode title rolls only on focus", async () => {
    const { page } = await open();
    try {
        const movie = { contentId: "film", fileId: "f1", title: "A film", startSeconds: 0, durationSeconds: 7200 };
        await show(page, { ...playing(TRACKS), shelf: { kind: "upNext", items: [movie] } });
        await remote(page, DOWN);
        assert.equal(await page.locator(".player-shelf h2").innerText(), "Up Next");
        await remote(page, BACK);
        const next = { ...episodeRow.items[0]!, title: "The longest episode name in this whole season ".repeat(3), seasonNumber: 2, episodeNumber: 1 };
        await show(page, { ...playing(TRACKS), seasonNumber: 1, shelf: { kind: "episodes", items: [next, episodeRow.items[1]!] } });
        await remote(page, DOWN);
        assert.match(await page.locator(".player-shelf :focus").innerText(), /S2 E1/);
        const rolling = () => page.locator(".shelf-episode .shelf-name > span").first().evaluate(node => node.getAnimations().length);
        assert.equal(await rolling(), 1);
        await remote(page, RIGHT);
        assert.equal(await rolling(), 0);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await remote(page, LEFT);
        assert.equal(await rolling(), 0);
    } finally { await page.close(); }
});

test("Down opens a delayed pick only if the viewer stayed on its button", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        await show(page, { ...playing(TRACKS), shelf: episodeRow });
        assert.equal(await focused(page), "shelf-episode:0");
        await remote(page, BACK);
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        await remote(page, UP);
        const onBar = await focused(page);
        await show(page, { ...playing(TRACKS), shelf: episodeRow });
        assert.equal(await focused(page), onBar);
    } finally { await page.close(); }
});

test("Info follows Chapters and Next Episodes, pages alone over the picture and restores both selections", async () => {
    const { page } = await open();
    try {
        const view = chapterView();
        const overview = "At dawn, the harbour is deserted. A boat drifts into the shallows with its radio still playing. "
            + "Mara recognises a voice she last heard as a child. When the tide goes out, she follows a trail of footprints past the wreck of the old ferry. "
            + "Beyond the breakwater, a small crew waits for a signal from the lighthouse. The keeper has been missing for days. "
            + "By the time Mara reaches the lantern room, the fog has closed over the village. She opens the logbook.\n\n"
            + "The keeper’s journal records a strange crossing. ".repeat(25) + "The tide turns.";
        await show(page, { ...view, title: "Arrival", seriesTitle: "The shore", seasonNumber: 1, episodeNumber: 3,
            shelf: episodeRow, hud: { ...view.hud, stats: STATS, overview } });
        for (const key of [DOWN, RIGHT, DOWN, RIGHT, DOWN]) await remote(page, key);
        assert.equal(await focused(page), "shelf-info");
        assert.equal(await text(page, ".player-shelf h2"), "Info");
        assert.match(await text(page, ".shelf-info"), /1080p/);
        assert.equal(await page.locator(".shelf-overview").evaluate(node => node.clientHeight < node.scrollHeight), true);
        await capture(page, "shelf-info");
        await remote(page, ENTER);
        assert.equal(await focused(page), "shelf-details");
        const details = page.locator(".shelf-details");
        assert.match(await details.innerText(), /The shore.*S1.*E3/);
        assert.match(await details.innerText(), /The tide turns/);
        assert.match(await details.innerText(), /Original HTTP/);
        assert.equal(await page.locator(".player-overlay:visible, .player-shelf:visible, .player-menu:visible").count(), 0);
        await capture(page, "shelf-details");
        await show(page, { ...view, title: "Arrival", seriesTitle: "The shore", seasonNumber: 1, episodeNumber: 3,
            shelf: episodeRow, hud: { ...view.hud, stats: STATS, overview }, captions: { text: "Dialogue", appearance: DEFAULT_APPEARANCE } });
        assert.equal(await page.locator(".player-captions").evaluate(node => getComputedStyle(node).visibility), "visible", "dialogue stays under the sheet");
        assert.equal(await page.locator(".player-raised").count(), 0);
        await remote(page, DOWN);
        assert.ok(await details.evaluate(node => node.scrollTop > 0));
        await remote(page, BACK);
        assert.equal(await focused(page), "shelf-info");
        await remote(page, UP);
        assert.equal(await focused(page), "shelf-episode:1");
        await remote(page, UP);
        assert.equal(await focused(page), "shelf-chapter:1");
        await remote(page, BACK);
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await commands(page), []);
        for (const key of [DOWN, DOWN, DOWN, ENTER]) await remote(page, key);
        assert.equal(await focused(page), "shelf-details");
        await remote(page, 417);
        assert.equal(await details.isVisible(), false, "a seek closes the sheet");
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

test("Info follows On Deck for a film, skips empty rows and forgets the previous title", async () => {
    const { page } = await open();
    try {
        const hud = { ...chapterView().hud, chapters: [], overview: "Old story.", stats: STATS };
        await show(page, { ...playing(TRACKS), hud, shelf: { kind: "deck", items: [episodeRow.items[0]!] } });
        await remote(page, DOWN);
        assert.equal(await text(page, ".player-shelf h2"), "On Deck");
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-info");
        await remote(page, ENTER);
        await show(page, { phase: "loading", title: "Another movie" });
        await show(page, { ...playing(TRACKS), title: "Another movie", hud: { ...hud, overview: "New story." } });
        assert.equal(await page.locator(".shelf-details:visible").count(), 0);
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-info");
        await remote(page, ENTER);
        assert.match(await text(page, ".shelf-details"), /New story/);
        assert.doesNotMatch(await text(page, ".shelf-details"), /Old story/);
        await remote(page, ENTER);
        assert.equal(await focused(page), "shelf-info");
        await remote(page, BACK);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

for (const kind of ["episodes", "deck"] as const) test(kind + " keeps the focused Arabic card in view and closes on a media seek", async () => {
    const { page } = await open();
    try {
        await page.evaluate(catalog => window.player.setLanguage("ar", catalog), JSON.parse(readFileSync(new URL("../../src/i18n/catalog/ar.json", import.meta.url), "utf8")));
        const items = Array.from({ length: 10 }, (_, index) => ({
            ...episodeRow.items[0]!, contentId: "episode:" + index, title: "الحلقة " + index, seriesTitle: "المسلسل " + index,
        }));
        const view = { ...playing(TRACKS), seasonNumber: 1, shelf: { kind, items } };
        await show(page, view);
        await remote(page, RIGHT);
        await remote(page, DOWN);
        for (let i = 1; i < items.length; i++) {
            await remote(page, LEFT);
            assert.equal(await focused(page), "shelf-episode:" + i);
            const box = (await page.locator(".shelf-card:focus").boundingBox())!;
            assert.ok(box.x >= 0 && box.x + box.width <= 1920);
        }
        const current = items[9]!;
        const mark = (await page.locator(".shelf-card:focus .shelf-code").boundingBox())!;
        const runtime = (await page.locator(".shelf-card:focus .shelf-runtime").boundingBox())!;
        assert.ok(mark.x >= runtime.x + runtime.width);
        const name = page.locator(".shelf-card:focus .shelf-name > span");
        assert.equal(await name.evaluate(node => getComputedStyle(node).direction), "rtl");
        assert.equal(await name.evaluate(node => node.getAnimations().length), 0);
        const long = "عنوان الحلقة طويل جداً ".repeat(10);
        await show(page, { ...view, shelf: { kind, items: [...items.slice(0, 9), { ...current, title: long, seriesTitle: long }] } });
        assert.equal(await name.evaluate(node => node.getAnimations().length), 1);
        const animation = await name.evaluateHandle(node => node.getAnimations()[0]!);
        const box = await page.locator(".shelf-card:focus").boundingBox();
        await show(page, { ...view, shelf: { kind, items: [...items.slice(0, 9), { ...current, title: long, seriesTitle: long, backdropUrl: "/private/replaced", runtimeMinutes: 59 }] } });
        assert.deepEqual(await page.locator(".shelf-card:focus").boundingBox(), box);
        assert.equal(await name.evaluate((node, roll) => node.getAnimations()[0] === roll, animation), true);
        await show(page, view);
        assert.equal(await name.evaluate(node => node.getAnimations().length), 0);
        await remote(page, BACK);
        assert.equal(await focused(page), "pause");
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-episode:9");
        await remote(page, 417);
        assert.deepEqual(await commands(page), ["seekBy 10"]);
        assert.equal(await focused(page), "pause");
    } finally { await page.close(); }
});

for (const kind of ["episodes", "deck"] as const) test(kind + " cancels a held episode Select if the file changes under focus", async () => {
    const { page } = await open();
    try {
        const view = { ...playing(TRACKS), phase: "paused" as const, shelf: { kind, items: episodeRow.items } };
        await show(page, view);
        await remote(page, DOWN);
        await keyEvent(page, "keydown", ENTER);
        await show(page, { ...view, shelf: { kind, items: [{ ...episodeRow.items[0]!, fileId: "other" }] } });
        await keyEvent(page, "keyup", ENTER);
        assert.equal(await focused(page), "shelf-episode:0");
        assert.deepEqual(await commands(page), []);
        await remote(page, ENTER);
        assert.deepEqual(await commands(page), ["playNext episode:4 other"]);
    } finally { await page.close(); }
});

test("a late episode row cannot take focus after a media seek", async () => {
    const { page } = await open();
    try {
        await show(page, playing(TRACKS));
        await remote(page, DOWN);
        await remote(page, 412);
        await show(page, { ...playing(TRACKS), shelf: episodeRow });
        assert.equal(await focused(page), "pause");
        assert.deepEqual(await commands(page), ["seekBy -10"]);
    } finally { await page.close(); }
});

test("Return to time clears the row and the subtitle stays above the timeline", async () => {
    const { page } = await open();
    try {
        const view = { ...chapterView(400), shelf: episodeRow, captions: { text: "Dialogue", appearance: DEFAULT_APPEARANCE } };
        await show(page, view);
        await remote(page, DOWN);
        await remote(page, LEFT);
        await remote(page, ENTER);
        await show(page, { ...view, positionSeconds: 0 });
        await remote(page, DOWN);
        await remote(page, DOWN);
        await remote(page, DOWN);
        assert.equal(await focused(page), "shelf-episode:0");
        const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
        const button = await box('[data-focus="return-time"]');
        const captions = await box(".player-captions");
        assert.ok(button.y + button.height <= (await box(".player-shelf")).y);
        assert.ok(captions.y + captions.height <= (await box(".player-bar")).y);
        assert.deepEqual(await commands(page), ["seekToSeconds 0"]);
    } finally { await page.close(); }
});
