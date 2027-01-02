import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { before, after, test } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Page, type Request } from "playwright";
import { ManualClock } from "../native/support/clock.ts";
import { FakeSilo, fixture } from "../native/support/fakeSilo.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeTrickplay } from "../native/support/fakeTrickplay.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { SEEK_BACK_KEY, SEEK_FORWARD_KEY } from "../../src/contracts/v2/settings.ts";
import { suiteBrowser } from "./support/tv.ts";

declare global { interface Window { bitmaps: { made: number; open: number; most: number } } }

const ORIGIN = "https://silo.example.test";
const CAPTURE = process.env.TRICKPLAY_CAPTURE_DIR;
const BASELINE = process.env.TRICKPLAY_BASELINE_ROOT;
const CSS_ROOT = BASELINE ?? new URL("../../", import.meta.url).pathname;
const CSS = ["src/theme.css", "src/player/player.css"].map((path) => readFileSync(join(CSS_ROOT, path), "utf8")).join("\n");
const HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Silo</title><link rel="stylesheet" href="app.css"></head><body style="margin:0;background:#000"><main id="root"></main><script src="harness.js"></script></body></html>';
const browser = suiteBrowser(() => chromium.launch());
let script: string;
const sprites = new Map<number, Buffer>();

before(async () => {
    const workspace = new URL("../../", import.meta.url).pathname;
    const built = await build({ entryPoints: [new URL("./trickplayHarness.ts", import.meta.url).pathname], bundle: true, format: "iife", target: "chrome108", write: false,
        plugins: BASELINE === undefined ? [] : [{ name: "matched-base", setup(build) {
            build.onResolve({ filter: /\.ts$/ }, (args) => {
                const path = resolve(dirname(args.importer), args.path);
                return path.startsWith(join(workspace, "src/")) ? { path: join(BASELINE, path.slice(workspace.length)) } : undefined;
            });
        } }], logLevel: "silent" });
    script = built.outputFiles[0]?.text ?? "";
});
after(async () => { await browser.close(); });

async function ensureSprites(): Promise<void> {
    if (sprites.size > 0) return;
    const page = await browser.newPage();
    for (const sheet of [0, 1, 10]) {
        const encoded = await page.evaluate((sheetIndex) => {
            const canvas = document.createElement("canvas");
            canvas.width = 3000;
            canvas.height = 1260;
            const ctx = canvas.getContext("2d");
            if (ctx === null) throw new Error("Missing canvas");
            ctx.fillStyle = "black";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            for (let cell = 0; cell < 100; cell++) {
                const index = sheetIndex * 100 + cell;
                if (index >= 1020) break;
                const x = (cell % 10) * 300;
                const y = Math.floor(cell / 10) * 126;
                ctx.fillStyle = `hsl(${(index * 29) % 360},45%,24%)`;
                ctx.fillRect(x, y, 300, 126);
                ctx.fillStyle = "rgba(255,255,255,.14)";
                ctx.fillRect(x + 16, y + 16, 268, 4);
                ctx.fillStyle = "white";
                ctx.font = "bold 28px sans-serif";
                ctx.fillText(`Frame ${index}`, x + 20, y + 64);
                ctx.font = "20px sans-serif";
                ctx.fillText(`${index * 10}s`, x + 20, y + 99);
            }
            return canvas.toDataURL("image/jpeg", 0.9).split(",")[1] ?? "";
        }, sheet);
        sprites.set(sheet, Buffer.from(encoded, "base64"));
        if (CAPTURE !== undefined) { mkdirSync(CAPTURE, { recursive: true }); writeFileSync(join(CAPTURE, `sprite-${sheet}.jpg`), sprites.get(sheet) ?? Buffer.alloc(0)); }
    }
    await page.close();
}

async function open(timelineOffset = 0, intervals?: { backward: number; forward: number }, episode = false, images: { prepare?: (previews: FakeTrickplay) => void; hold?: Promise<void>; status?: number; offline?: boolean } = {}) {
    await ensureSprites();
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 },
        ...(CAPTURE === undefined ? {} : { recordVideo: { dir: join(CAPTURE, "journeys"), size: { width: 1920, height: 1080 } } }) });
    const page = await context.newPage();
    const clock = new ManualClock();
    const fake = new FakeSilo(clock);
    const playback = new FakePlayback(fake);
    if (intervals !== undefined) {
        const settings = new FakeSettings(fake);
        settings.profile().set(SEEK_BACK_KEY, intervals.backward);
        settings.profile().set(SEEK_FORWARD_KEY, intervals.forward);
    }
    const previews = new FakeTrickplay(fake, clock);
    images.prepare?.(previews);
    fake.script("/playback/capabilities", { status: 200, body: { ...fixture("playback_capability_available"), features: ["trickplay_v1"] } });
    playback.next.push({ timeline: { source_start_seconds: 1225, player_start_seconds: 1225 - timelineOffset, timeline_offset_seconds: timelineOffset },
        availableQualities: [{ label: "720p", bitrate_kbps: 4000, preserves_source: false }] });
    const sheets: { url: string; headers: Record<string, string> }[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const sheetStatus = images.status ?? 200;
    await page.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname.endsWith(".jpg")) {
            sheets.push({ url: request.url(), headers: await request.allHeaders() });
            await images.hold;
            if (images.offline) { await route.abort("internetdisconnected"); return; }
            const index = Number(/\/(\d+)\.9913\.jpg$/.exec(url.pathname)?.[1] ?? "1");
            await route.fulfill({ status: sheetStatus, headers: { "Content-Type": sheetStatus === 200 ? "image/jpeg" : "application/problem+json", "Cache-Control": "no-store" },
                body: sheetStatus === 200 ? (sprites.get(index) ?? sprites.get(1) ?? Buffer.alloc(0)) : JSON.stringify({ status: sheetStatus, title: "Synthetic signed image unavailable" }) }).catch(() => undefined);
            return;
        }
        if (url.origin !== ORIGIN) { await route.abort(); return; }
        if (url.pathname === "/fonts/InterVariable.woff2") { await route.fulfill({ contentType: "font/woff2", body: readFileSync(new URL("../../app/fonts/InterVariable.woff2", import.meta.url)) }); return; }
        if (url.pathname.startsWith("/tv/img/")) { await route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(new URL(`../../app/img/${url.pathname.slice(8)}`, import.meta.url)) }); return; }
        const body = url.pathname === "/tv/index.html" ? HTML : url.pathname === "/tv/app.css" ? CSS : url.pathname === "/tv/harness.js" ? script : undefined;
        if (body !== undefined) { await route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : url.pathname.endsWith(".js") ? "application/javascript" : "text/html", body }); return; }
        if (request.method() === "OPTIONS") { await route.fulfill({ status: 405 }); return; }
        const data = request.postData();
        const response = await fake.fetch(request.url(), { method: request.method(), headers: await request.allHeaders(), ...(data === null ? {} : { body: data }) });
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers.entries()), body: await response.text() }).catch(() => undefined);
    });
    await page.addInitScript(() => {
        const counts = window.bitmaps = { made: 0, open: 0, most: 0 };
        const create = window.createImageBitmap.bind(window);
        window.createImageBitmap = async (source: ImageBitmapSource) => {
            counts.made++;
            counts.most = Math.max(counts.most, ++counts.open);
            const bitmap = await create(source);
            const close = bitmap.close.bind(bitmap);
            bitmap.close = () => { counts.open--; close(); };
            return bitmap;
        };
    });
    await page.clock.install({ time: clock.now() });
    await page.goto(`${ORIGIN}/tv/index.html`);
    await page.evaluate(() => window.trickplay.connect());
    await page.waitForFunction(() => window.trickplay.loginPhase === "waiting");
    const code = [...fake.devices.keys()][0];
    assert.ok(code !== undefined);
    fake.approve(code);
    await clock.advance(5000);
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => window.trickplay.loginPhase === "signed_in");
    await page.evaluate((isEpisode) => window.trickplay.play("42", isEpisode), episode);
    await page.waitForFunction(() => window.trickplay.avplay.state === "IDLE");
    await page.evaluate(() => window.trickplay.avplay.finishPrepare());
    await page.waitForFunction(() => window.trickplay.avplay.calls.some((call) => call.startsWith("seekTo")));
    await page.evaluate(() => window.trickplay.avplay.finishSeek());
    await page.waitForFunction(() => window.trickplay.avplay.state === "PLAYING");
    // Navigation resumes the fake clock. Hold it for the timeline preview checks.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2000));
    // These journeys start on the timeline, one Up from Play/Pause.
    if (BASELINE === undefined) await remote(page, 38);
    assert.equal(await focus(page), "position");
    return { page, fake, playback, previews, sheets, errors,
        /** Sheet numbers in the order the page asked for them. */
        order: () => sheets.map(sheet => Number(/\/(\d+)\.9913\.jpg/.exec(sheet.url)?.[1])),
        async close() { await page.evaluate(() => window.trickplay.destroy()); await context.close(); } };
}

const remote = (page: Page, ...keys: number[]): Promise<void> => page.evaluate(codes => {
    for (const keyCode of codes) {
        const target = document.activeElement ?? document.body;
        target.dispatchEvent(new KeyboardEvent("keydown", { keyCode, bubbles: true, cancelable: true }));
        target.dispatchEvent(new KeyboardEvent("keyup", { keyCode, bubbles: true, cancelable: true }));
    }
}, keys);
async function until(check: () => boolean, what: string): Promise<void> {
    for (const end = performance.now() + 5000; !check();) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}
/** Which synthetic frame is drawn, read from its colour; a picture cut across two frames matches neither. */
async function shown(page: Page): Promise<number | undefined> {
    const colors = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(".player-thumbnail:not([hidden]) canvas");
        // Clear of the text, near the bottom and the top of the picture.
        return canvas && [[300, 174], [300, 8]].map(([x, y]) => [...canvas.getContext("2d")!.getImageData(x!, y!, 1, 1).data.slice(0, 3)]);
    });
    if (!colors) return undefined;
    const near = (index: number): boolean => {
        const hue = (index * 29) % 360 / 60;
        const chroma = .45 * .48, low = .24 - chroma / 2;
        const rgb = [0, 4, 2].map(shift => 255 * (low + chroma * Math.min(1, Math.max(0, Math.abs((hue + shift) % 6 - 3) - 1))));
        return colors.every(color => color.every((value, channel) => Math.abs(value - rgb[channel]!) < 8));
    };
    const position = await page.locator(".player-thumbnail-time").innerText();
    const expected = Math.floor(position.split(":").reduce((total, part) => total * 60 + Number(part), 0) / 10);
    return [expected, ...Array.from({ length: 200 }, (_, index) => index)].find(near);
}
async function shows(page: Page, index: number): Promise<void> {
    for (const end = performance.now() + 5000; await shown(page) !== index;) if (performance.now() > end) assert.equal(await shown(page), index);
}
const focus = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-focus"));
const capture = async (page: Page, name: string): Promise<void> => { if (CAPTURE !== undefined) await page.screenshot({ path: join(CAPTURE, `${name}.png`), animations: "disabled" }); };

// A tap now seeks immediately. Select on the timeline opens a preview that Back can still cancel.
test("15/45 previews select thumbnails by resulting source time, independently of ten-second sprite cadence", async () => {
    const r = await open(0, { backward: 15, forward: 45 });
    try {
        if (BASELINE === undefined) await remote(r.page, 13);
        await remote(r.page, 37);
        assert.match(await r.page.locator(".player-time").innerText(), /^20:10/);
        await shows(r.page, 121);
        assert.equal(await r.page.locator(".player-thumbnail-time").innerText(), "20:10");
        await remote(r.page, 39);
        assert.match(await r.page.locator(".player-time").innerText(), /^20:55/);
        await shows(r.page, 125);
        await remote(r.page, 10009);
        assert.match(await r.page.locator(".player-time").innerText(), /^20:25/);
        assert.equal(await r.page.locator(".player-thumbnail:not([hidden])").count(), 0);
        assert.deepEqual(r.errors, []);
    } finally { await r.close(); }
});

test("matched native-size seek journey: active JPEG, cancel and commit", async () => {
    const r = await open();
    try {
        await capture(r.page, "01-playing");
        if (BASELINE === undefined) await remote(r.page, 13);
        await remote(r.page, 39);
        assert.equal(await focus(r.page), "position");
        assert.match(await r.page.locator(".player-time").innerText(), /^20:35/);
        if (BASELINE === undefined) {
            // `scrubPreviewCard` fills a 320x180 frame and keeps the middle, so no neighbour shows beside a wide film's 300x126 picture.
            await shows(r.page, 123);
            const frame = await r.page.locator(".player-thumbnail canvas").boundingBox();
            assert.deepEqual([frame?.width, frame?.height], [320, 180]);
            assert.ok(frame !== null && frame.y >= 0 && frame.y + frame.height < 1080);
        }
        await capture(r.page, "02-active-preview");
        await remote(r.page, 10009);
        // Old focus was "player". Cancelling a preview stays on the scrubber.
        assert.equal(await focus(r.page), "position");
        assert.match(await r.page.locator(".player-time").innerText(), /^20:25/);
        assert.equal(await r.page.locator(".player-thumbnail:not([hidden])").count(), 0);
        await capture(r.page, "03-cancel");
        // A stream's first reading cannot fall behind its start, so the earlier position comes second.
        await r.page.evaluate(() => { window.trickplay.avplay.tick(1225000); window.trickplay.avplay.tick(985000); });
        await remote(r.page, ...(BASELINE === undefined ? [13, 39] : [39]));
        assert.match(await r.page.locator(".player-time").innerText(), /^16:35/);
        await remote(r.page, 13);
        // Old focus was "player". A committed seek leaves the scrubber focused.
        assert.equal(await focus(r.page), "position");
        assert.equal(await r.page.evaluate(() => window.trickplay.avplay.calls.filter((call) => call === "seekTo 995000").length), 1);
        await r.page.evaluate(() => window.trickplay.avplay.finishSeek());
        await capture(r.page, "05-commit");
        assert.deepEqual(r.errors, []);
    } finally { await r.close(); }
});

test("every sheet loads once the picture is up, carries only opaque signed authorization, and no press asks for more", { skip: BASELINE !== undefined }, async () => {
    const opaque = "https://storage.example.test:8443/10.9913.jpg?exp=1&sig=a%2Fb%2B%3D";
    const r = await open(0, undefined, false, { prepare(previews) {
        const raw = previews.manifest();
        assert.ok(Array.isArray(raw.sheets));
        raw.sheets[10] = { index: 10, url: opaque };
        previews.manifests.push({ status: 200, body: raw });
    } });
    try {
        await until(() => r.sheets.length === 11, "every sheet");
        assert.equal(r.previews.watchReads, 2, "the chapter read and the subtitle policy; previews add none");
        await remote(r.page, 13);
        await remote(r.page, 37);
        await shows(r.page, 121);
        // Across a sheet boundary and back.
        for (let press = 0; press < 30; press++) await remote(r.page, 37);
        await shows(r.page, 91);
        for (let press = 0; press < 30; press++) await remote(r.page, 39);
        await shows(r.page, 121);
        assert.equal(r.sheets.length, 11, "the page's own copy draws every press");
        assert.equal(r.previews.manifestReads, 1);
        const request = r.sheets.find(sheet => sheet.url === opaque);
        assert.ok(request !== undefined);
        for (const sheet of r.sheets) for (const key of ["authorization", "x-profile-id", "x-profile-token", "x-silo-device-id", "referer", "cookie"]) assert.equal(sheet.headers[key], undefined, key);
        assert.equal(new URL(request.url).searchParams.has("token"), false);
        assert.equal(await focus(r.page), "position");
        assert.equal(await r.page.locator(".player-thumbnail").getAttribute("aria-hidden"), "true");
        assert.deepEqual(r.errors, []);
    } finally { await r.close(); }
});

test("chapters without their own pictures rest at the one playing and show previews, though the row appears before the list does", { skip: BASELINE !== undefined }, async () => {
    const r = await open(0, undefined, false, { prepare(previews) { previews.chapters = Array.from({ length: 12 }, (_, index) => index * 150); } });
    try {
        // 20:25 plays chapter 8. Before any press it rests in the middle, as TVPlayerCollection.swift:241-252 places it.
        const current = r.page.locator('.shelf-chapter[aria-current="true"]');
        await current.locator("canvas").waitFor();
        assert.equal(await current.getAttribute("data-focus"), "shelf-chapter:8");
        const box = await current.boundingBox();
        assert.deepEqual([box?.x, box?.width], [810, 300]);
        await r.page.waitForFunction(() => [...document.querySelectorAll(".shelf-chapter")].every(card => {
            const { left, right } = card.getBoundingClientRect();
            return right <= 0 || left >= innerWidth || card.querySelector("canvas") !== null;
        }));
        await capture(r.page, "chapters-at-rest");
        assert.equal(await r.page.locator(".shelf-text").count(), 0);
        // Cards on one sheet decode it once between them, and the last one closes it.
        assert.deepEqual(await r.page.evaluate(() => window.bitmaps), { made: 2, open: 0, most: 1 });
        // It starts at 1200, so it shows frame 120, cut from the middle of its picture.
        const pixelOf = () => current.locator("canvas").evaluate(node => [...(node as HTMLCanvasElement).getContext("2d")!.getImageData(280, 160, 1, 1).data.slice(0, 3)]);
        const pixel = await pixelOf();
        const hue = 120 * 29 % 360;
        const expected = await r.page.evaluate(hue => {
            const context = document.createElement("canvas").getContext("2d")!;
            context.fillStyle = `hsl(${hue},45%,24%)`;
            context.fillRect(0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
        }, hue);
        assert.ok(pixel.every((value, channel) => Math.abs(value - expected[channel]!) < 8), `${pixel} is not frame 120, ${expected}`);
        assert.equal(r.previews.manifestReads, 1);
        await until(() => r.sheets.length === 11, "every sheet");
        assert.equal(new Set(r.order()).size, 11, "chapters share the sheets already loading");
        // Decoding blocks the page, so controls that come back reuse what they drew.
        const before = await pixelOf();
        await r.page.clock.runFor(8000);
        assert.equal(await r.page.locator(".shelf-chapter").count(), 0);
        await remote(r.page, 38);
        await current.locator("canvas").waitFor();
        assert.deepEqual(await pixelOf(), before);
        assert.deepEqual(await r.page.evaluate(() => window.bitmaps), { made: 2, open: 0, most: 1 });
        assert.deepEqual(r.errors, []);
    } finally { await r.close(); }
});

function held(): { promise: Promise<void>; release(): void } {
    let release = (): void => undefined;
    return { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
}

test("quick presses share the sheet already on its way", { skip: BASELINE !== undefined }, async () => {
    const hold = held();
    const cancelled: string[] = [];
    const r = await open(0, undefined, false, { hold: hold.promise });
    try {
        r.page.on("requestfailed", request => cancelled.push(request.url()));
        await until(() => r.sheets.length === 1, "the first sheet");
        await remote(r.page, 13);
        for (let press = 0; press < 5; press++) await remote(r.page, 39);
        await until(() => r.sheets.length === 2, "the pressed sheet");
        hold.release();
        await shows(r.page, 127);
        await until(() => r.sheets.length === 11, "every sheet");
        assert.deepEqual(r.order(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        assert.deepEqual(cancelled, []);
        assert.match(await r.page.locator(".player-time").innerText(), /^21:15/);
        assert.deepEqual(r.errors, []);
    } finally { hold.release(); await r.close(); }
});

for (const end of ["back", "commit", "profile", "background", "file", "quality", "media", "destroy"] as const) {
    test(`pending image cannot appear after ${end}`, { skip: BASELINE !== undefined }, async () => {
        const hold = held();
        const r = await open(0, undefined, false, { hold: hold.promise });
        try {
            await remote(r.page, 13);
            await remote(r.page, 39);
            await until(() => r.order().includes(1), "the pressed sheet");
            const pressed = (request: Request): boolean => request.url().includes("/1.9913.jpg");
            const answered = Promise.race([r.page.waitForEvent("requestfinished", pressed), r.page.waitForEvent("requestfailed", pressed)]);
            if (end === "back") await remote(r.page, 10009);
            else if (end === "commit") await remote(r.page, 13);
            else if (end === "media") await remote(r.page, 19);
            else if (end === "profile") await r.page.evaluate(() => window.trickplay.clearProfile());
            else if (end === "file") await r.page.evaluate(() => window.trickplay.play("43"));
            else if (end === "quality") await r.page.evaluate(() => window.trickplay.quality());
            else if (end === "destroy") await r.page.evaluate(() => window.trickplay.destroy());
            else await r.page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange")); });
            hold.release();
            await answered;
            for (let turn = 0; turn < 5; turn++) await r.page.evaluate(() => new Promise(resolve => { const { port1, port2 } = new MessageChannel(); port1.onmessage = resolve; port2.postMessage(0); }));
            assert.equal(await r.page.locator(".player-thumbnail:not([hidden])").count(), 0);
            const seeks = await r.page.evaluate(() => window.trickplay.avplay.calls.filter((call) => call.startsWith("seekTo")));
            assert.equal(seeks.length, end === "commit" ? 2 : 1, "preview alone must never commit a physical seek");
            assert.deepEqual(r.errors, []);
        } finally { hold.release(); await r.close(); }
    });
}

for (const failure of [401, 404, 503, "offline"] as const) {
    test(`images answering ${failure} are asked for once, renew the list once and leave seeking usable`, { skip: BASELINE !== undefined }, async () => {
        const r = await open(0, undefined, false, failure === "offline" ? { offline: true } : { status: failure });
        try {
            await until(() => r.sheets.length === 12, "every sheet and one retry");
            assert.deepEqual(r.order(), [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
            assert.equal(r.previews.manifestReads, 2);
            await remote(r.page, 13, 39);
            await remote(r.page, 10009);
            assert.equal(await focus(r.page), "position");
            await remote(r.page, 13);
            await remote(r.page, 39);
            assert.match(await r.page.locator(".player-time").innerText(), /^20:35/);
            assert.equal(await focus(r.page), "position");
            await remote(r.page, 13);
            assert.equal(await r.page.locator(".player-thumbnail:not([hidden])").count(), 0);
            assert.equal(await r.page.evaluate(() => window.trickplay.avplay.calls.filter((call) => call === "seekTo 1235000").length), 1);
            assert.equal(r.sheets.length, 12, "presses over a failed sheet ask for nothing");
            assert.equal(r.previews.manifestReads, 2);
            await r.page.evaluate(() => window.trickplay.avplay.finishSeek());
        } finally { await r.close(); }
    });
}

test("offset streams preview and cancel in source time, then commit through the controller's player-time mapping", { skip: BASELINE !== undefined }, async () => {
    const r = await open(1222.5);
    try {
        await remote(r.page, 13);
        await remote(r.page, 39);
        await shows(r.page, 123);
        assert.match(await r.page.locator(".player-time").innerText(), /^20:35/);
        await remote(r.page, 10009);
        assert.match(await r.page.locator(".player-time").innerText(), /^20:25/);
        assert.equal(await r.page.evaluate(() => window.trickplay.avplay.calls.filter((call) => call.startsWith("seekTo")).length), 1);
        await remote(r.page, 13);
        await remote(r.page, 39);
        await remote(r.page, 13);
        assert.equal(await r.page.evaluate(() => window.trickplay.avplay.calls.filter((call) => call === "seekTo 12500").length), 1);
        await r.page.evaluate(() => window.trickplay.avplay.finishSeek());
        // Old focus was "player". A committed seek leaves the scrubber focused.
        assert.equal(await focus(r.page), "position");
    } finally { await r.close(); }
});

test("a plain pause shows no preview card, and a paused timeline scrub keeps Apple's footer layout", { skip: BASELINE !== undefined }, async () => {
    const r = await open(0, undefined, true);
    try {
        // TVPlayerControls draws the card only while viewModel.isScrubbing, so Play/Pause alone shows none.
        const footerTops = (): Promise<{ series: number; title: number }> => r.page.evaluate(() => ({
            series: document.querySelector(".player-series")!.getBoundingClientRect().top,
            title: document.querySelector(".player-overlay .player-title")!.getBoundingClientRect().top }));
        const playingTops = await footerTops();
        await remote(r.page, 10252);
        await r.page.waitForFunction(() => window.trickplay.avplay.state === "PAUSED");
        await until(() => r.sheets.length === 11, "every sheet");
        await r.page.clock.runFor(1000);
        assert.equal(await r.page.locator(".player-thumbnail:not([hidden])").count(), 0);
        await remote(r.page, 10252);
        await r.page.waitForFunction(() => window.trickplay.avplay.state === "PLAYING");
        // Select enters the timeline scrub, which pauses playback and shows the card (silo-apple 2ef3a171).
        await remote(r.page, 13);
        await r.page.waitForFunction(() => window.trickplay.avplay.state === "PAUSED");
        await r.page.locator(".player-thumbnail:not([hidden]) canvas").waitFor();
        const layout = await r.page.evaluate(() => {
            const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            const card = box(".player-thumbnail");
            const series = box(".player-series");
            const title = box(".player-overlay .player-title");
            return {
                headerBottom: Math.max(series.bottom, title.bottom), cardTop: card.top, cardBottom: card.bottom,
                painted: [".player-thumbnail", ".player-series", ".player-footer"].every(selector => {
                    const style = getComputedStyle(document.querySelector(selector)!);
                    return style.opacity !== "0" && style.visibility === "visible";
                }),
            };
        });
        await capture(r.page, "06-paused-preview-footer");
        assert.equal(layout.cardBottom, 754);
        assert.ok(layout.headerBottom < layout.cardTop, JSON.stringify(layout));
        assert.equal(layout.painted, true);
        // The title block neither moves nor hides while the card shows.
        assert.deepEqual(await footerTops(), playingTops);
        assert.deepEqual(r.errors, []);
    } finally { await r.close(); }
});
