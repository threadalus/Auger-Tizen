// Performance Mode (docs/parity-decisions.md): with `html[data-performance-mode]`, Home and the Requests hub draw no
// backdrop, and route changes leave no snapshot to fade. The browse harness never runs initPerformanceMode, so each
// test sets the root attribute itself before mount, as a stored choice would at start.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { build } from "esbuild";
import type { Browser, Route } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { FakeHome } from "../native/support/fakeHome.ts";
import { FakeRequests } from "../native/support/fakeRequests.ts";
import { selectLibraryMode } from "./support/library.ts";
import { afterPaint, homeDetailsRead, suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function start(tv: Tv, catalog: FakeCatalog, on: boolean): Promise<void> {
    tv.fake.catalog = catalog;
    // Default-off motion would differ from the mode only by the viewer's preference, so leave that off.
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in", "sign in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    if (on) await tv.page.evaluate(() => document.documentElement.setAttribute("data-performance-mode", ""));
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
    await homeDetailsRead(tv);
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Home answers delivered");
    await afterPaint(tv);
}

/** Every Home card carries a backdrop of its own, so the marquee always has art to draw. */
function withBackdrops(catalog: FakeHome): FakeHome {
    const route = catalog.route.bind(catalog);
    catalog.route = (method, path, profile, body) => {
        const reply = route(method, path, profile, body);
        if (!path.startsWith("/home/sections") || reply?.status !== 200) return reply;
        const response = reply.body as { sections: { items: Record<string, unknown>[] }[] };
        return { ...reply, body: { ...response, sections: response.sections.map(row => ({ ...row, items: row.items.map(item => ({ ...item, backdrop_url: `/art/bd-${encodeURIComponent(String(item.content_id))}.svg` })) })) } };
    };
    return catalog;
}

const shown = (tv: Tv, selector: string): Promise<number> => tv.page.locator(selector).evaluateAll(nodes => nodes.filter(node => node.getClientRects().length > 0).length);

test("Home draws no wash or marquee art and reads no backdrop in Performance Mode, with the same focus order as default", async () => {
    const orders: (string | null)[][] = [];
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        const backdrops: string[] = [];
        tv.page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/art/bd-")) backdrops.push(request.url()); });
        try {
            await start(tv, withBackdrops(new FakeHome()), on);
            if (on) {
                await tv.jump(1000);
                await afterPaint(tv);
                // Thumbnail cards (Continue Watching) show the backdrop as card art; only the marquee read must be gone.
                const cardArt = await tv.page.locator(".browse-art-image").evaluateAll(nodes => nodes.map(node => (node as HTMLImageElement).src));
                assert.deepEqual(backdrops.filter(url => !cardArt.includes(url)), [], "no backdrop image beyond card art is requested after the focus rests");
                assert.equal(await tv.page.locator(".skyline-marquee-art").count(), 0);
                assert.equal(await shown(tv, ".skyline-wash"), 0);
                assert.equal(await shown(tv, ".skyline-hero-scrim"), 0);
            } else {
                await tv.eventually(async () => backdrops.length > 0, "default Home reads its backdrop");
                await tv.eventually(async () => await tv.page.locator(".skyline-marquee-art").count() > 0, "default Home draws marquee art");
                await tv.eventually(async () => await shown(tv, ".skyline-wash") > 0, "default Home shows its wash");
            }
            const order = [await tv.focused()];
            for (const key of [39, 39, 40, 39, 37, 38]) {
                await tv.remote(key);
                await tv.jump(300);
                order.push(await tv.focused());
            }
            orders.push(order);
            const cardArt = await tv.page.locator(".browse-art-image").evaluateAll(nodes => nodes.map(node => (node as HTMLImageElement).src));
            const marqueeReads = backdrops.filter(url => !cardArt.includes(url));
            if (on) assert.deepEqual(marqueeReads, [], "focus moves read no marquee backdrop");
            else assert.ok(marqueeReads.length > 0, "default focus moves read marquee backdrops");
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
    assert.deepEqual(orders[1], orders[0], "Performance Mode keeps the default focus order");
});

async function toggle(tv: Tv, on: boolean): Promise<void> {
    await tv.page.evaluate(on => {
        document.documentElement.toggleAttribute("data-performance-mode", on);
        document.dispatchEvent(new Event("auger-performance-mode-change"));
    }, on);
}

test("turning Performance Mode on cancels an in-flight marquee and clears the wash", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await tv.page.route("**/art/bd-**", () => { /* Leave the request pending until the context closes. */ });
        await start(tv, withBackdrops(new FakeHome()), false);
        const image = tv.page.locator(".skyline-marquee-art img[src]").last();
        await image.waitFor({ state: "attached" });
        const pending = await image.elementHandle();
        await toggle(tv, true);
        assert.equal(await pending.evaluate(node => node.hasAttribute("src")), false);
        assert.equal(await tv.page.locator(".skyline-marquee-art, .skyline-wash canvas").count(), 0);
        await toggle(tv, false);
        await image.waitFor({ state: "attached" });
    } finally {
        await tv.page.context().close();
    }
});

test("turning Performance Mode off on Home draws the marquee art for the card shown now, with no focus move", async () => {
    const marqueeArt = (tv: Tv): Promise<string> => tv.page.locator(".skyline-marquee-art").last().evaluate(node => (node as HTMLImageElement).src || (node.querySelector("img")?.src ?? ""));
    const settle = async (tv: Tv): Promise<void> => { await tv.remote(39); await tv.jump(1000); await afterPaint(tv); };
    // The same move with the mode off from the start shows the art the toggle must restore.
    const reference = await openTv(browser, { app: "browse" });
    let expected: string, expectedFocus: string | null;
    try {
        await start(reference, withBackdrops(new FakeHome()), false);
        await settle(reference);
        await reference.eventually(async () => await reference.page.locator(".skyline-marquee-art").count() > 0, "default marquee art");
        expected = await marqueeArt(reference);
        expectedFocus = await reference.focused();
    } finally { await reference.page.context().close(); }
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv, withBackdrops(new FakeHome()), true);
        await settle(tv);
        assert.equal(await tv.page.locator(".skyline-marquee-art").count(), 0);
        assert.equal(await tv.focused(), expectedFocus);
        await toggle(tv, false);
        await tv.eventually(async () => await tv.page.locator(".skyline-marquee-art").count() > 0, "marquee art after the mode turns off");
        await tv.eventually(async () => await shown(tv, ".skyline-wash") > 0, "the wash after the mode turns off");
        assert.equal(await marqueeArt(tv), expected, "the art belongs to the card shown now");
        assert.equal(await tv.focused(), expectedFocus);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

test("the Requests hub drops its backdrop in Performance Mode while the request detail keeps it", async () => {
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const fake = new FakeRequests();
            const title = fake.title.bind(fake);
            fake.title = () => ({ ...title(), backdrop_path: "/request-backdrop.jpg" });
            await tv.page.route("https://image.tmdb.org/**", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="blue"/></svg>' }));
            await start(tv, fake, on);
            await tv.page.locator('[data-focus="profiles"]').last().click();
            await tv.page.locator('[data-focus="requests"]').last().click();
            const card = tv.page.locator('[data-focus="movie:949"]').last();
            await card.waitFor();
            await card.focus();
            await tv.page.locator(".requests-preview .requests-hero-title").getByText("Heat", { exact: true }).waitFor();
            assert.equal(await tv.page.locator(".requests-preview .skyline-backdrop").count(), on ? 0 : 1, on ? "hub draws no backdrop" : "default hub draws its backdrop");
            await toggle(tv, !on);
            assert.equal(await tv.page.locator(".requests-preview .skyline-hero-backdrop").count(), on ? 1 : 0);
            assert.equal(await tv.focused(), "movie:949");
            await toggle(tv, on);
            await card.click();
            await tv.page.locator('.browse[data-view="requests:media"]').waitFor();
            await tv.page.locator(".requests-detail-hero .skyline-backdrop").waitFor();
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});

test("a deliberate library mode switch leaves no outgoing snapshot in Performance Mode", async () => {
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            await start(tv, new FakeCatalog(), on);
            await tv.page.clock.pauseAt(await tv.page.evaluate(() => Date.now() + 1000));
            await tv.page.locator('[data-focus="movies"]').click();
            await tv.eventually(async () => await tv.page.locator(".browse").getAttribute("data-view") === "library:12", "library:12");
            await tv.jump(200);
            tv.fake.hold("/library/12/collections", true);
            await selectLibraryMode(tv, "Collections");
            assert.equal(await tv.page.locator(".skyline-route-outgoing").count(), on ? 0 : 1);
            assert.equal(await tv.page.locator(".skyline-content-drift").count() > 0, !on);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});

/** A solid-colour RGB PNG: raster art createImageBitmap can decode, unlike the fake server's SVG. */
function png(width: number, height: number, [r, g, b]: readonly [number, number, number]): Buffer {
    const chunk = (type: string, data: Buffer): Buffer => {
        const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
        const frame = Buffer.alloc(8 + body.length);
        frame.writeUInt32BE(data.length, 0);
        body.copy(frame, 4);
        frame.writeUInt32BE(crc32(body), 4 + body.length);
        return frame;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // truecolour
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
    const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

const BIG_ART = png(1920, 1080, [200, 40, 40]);
const SMALL_ART = png(100, 150, [40, 40, 200]);

test("Performance Mode swaps oversized raster card art for a WebP copy and keeps art already near its drawn size", async () => {
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        const reads: string[] = [];
        try {
            // Recently Added posters: m0008 is a 1920 x 1080 PNG on a poster card, m0009 is smaller than its card.
            await tv.page.route("**/art/**", async (route: Route) => {
                const path = decodeURIComponent(new URL(route.request().url()).pathname);
                const body = path === "/art/movie:m0008.svg" ? BIG_ART : path === "/art/movie:m0009.svg" ? SMALL_ART : undefined;
                if (body === undefined) { await route.fallback(); return; }
                if (route.request().resourceType() === "fetch") reads.push(path);
                await route.fulfill({ status: 200, contentType: "image/png", body });
            });
            await tv.page.evaluate(() => window.browseHarness.useArtworkFetch());
            await start(tv, new FakeHome(), on);
            const art = (id: string) => tv.page.locator(`[data-focus="${id}"] .browse-art-image`).first();
            const settled = async (id: string): Promise<boolean> => await art(id).evaluate(node => node.classList.contains("is-loaded"));
            for (const id of ["movie:m0008", "movie:m0009"]) {
                await art(id).waitFor({ state: "attached" });
                await tv.eventually(() => settled(id), `${id} art fades in`);
            }
            // A slow read fades the original in after 400 ms and swaps in the copy when it lands.
            if (on) await tv.eventually(async () => (await art("movie:m0008").getAttribute("src"))?.startsWith("data:") === true, "the downscaled copy");
            const big = await art("movie:m0008").evaluate(node => ({ src: (node as HTMLImageElement).src, width: (node as HTMLImageElement).naturalWidth, box: (node.parentElement as HTMLElement).clientWidth }));
            const small = await art("movie:m0009").evaluate(node => ({ src: (node as HTMLImageElement).src, width: (node as HTMLImageElement).naturalWidth }));
            if (on) {
                assert.match(big.src, /^data:image\/webp;base64,/, "oversized art is drawn from its downscaled copy");
                assert.ok(big.width < 1920 && big.width >= big.box, `the copy (${big.width} px) still covers its ${big.box} px card`);
                // A card redrawn while the first read is in flight shares it, so the oversized art is read again once.
                assert.deepEqual(reads, ["/art/movie:m0008.svg"], "only the oversized art is read again, once");
            } else {
                assert.match(big.src, /\/art\/movie%3Am0008\.svg$/, "default draws the original art");
                assert.equal(big.width, 1920);
                assert.deepEqual(reads, [], "default reads no artwork again");
            }
            assert.match(small.src, /\/art\/movie%3Am0009\.svg$/, "art near its drawn size keeps its original URL");
            assert.equal(small.width, 100);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    }
});

test("a Profile switch keeps Performance Mode but drops the previous Profile's artwork copies", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        let reads = 0;
        await tv.page.route("**/art/movie%3Am0008.svg", async route => {
            if (route.request().resourceType() === "fetch") reads++;
            await route.fulfill({ contentType: "image/png", body: BIG_ART });
        });
        await tv.page.evaluate(() => window.browseHarness.useArtworkFetch());
        await start(tv, new FakeHome(), true);
        const copy = tv.page.locator('[data-focus="movie:m0008"] .browse-art-image[src^="data:image/webp"]').first();
        await copy.waitFor({ state: "attached" });
        assert.equal(reads, 1);
        for (const profile of ["p-kid", "p-owner"]) {
            await tv.page.evaluate(async profile => {
                window.browseHarness.clearProfile();
                await window.browseHarness.selectProfile(profile, "2468");
                window.browseHarness.mount();
            }, profile);
            await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
            assert.equal(await tv.page.evaluate(() => document.documentElement.hasAttribute("data-performance-mode")), true);
            if (profile === "p-kid") assert.equal(await copy.count(), 0);
        }
        await copy.waitFor({ state: "attached" });
        assert.equal(reads, 2, "a new Profile session must read its own artwork");
    } finally { await tv.page.context().close(); }
});

test("an artwork read that finishes after clearProfile cannot seed the next session", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        let pending: Route | undefined;
        let reads = 0;
        const art = { contentType: "image/png", body: BIG_ART };
        await tv.page.route("**/art/movie%3Am0008.svg", async route => {
            if (route.request().resourceType() === "fetch" && ++reads === 1) {
                pending = route;
                return;
            }
            await route.fulfill(art);
        });
        await tv.page.evaluate(() => window.browseHarness.useArtworkFetch());
        await start(tv, new FakeHome(), true);
        await tv.eventually(async () => pending !== undefined, "pending resize read");
        assert.ok(pending);
        await tv.page.evaluate(() => {
            window.browseHarness.clearProfile();
            // Wait for the old copy to finish encoding before the new session asks for the same URL.
            const read = FileReader.prototype.readAsDataURL;
            FileReader.prototype.readAsDataURL = function(blob) {
                if (blob.type === "image/webp") {
                    this.addEventListener("loadend", () => document.body.dataset.encoded = "true");
                    FileReader.prototype.readAsDataURL = read;
                }
                read.call(this, blob);
            };
        });
        await pending.fulfill(art);
        await tv.page.locator('body[data-encoded="true"]').waitFor({ state: "attached" });
        await tv.page.evaluate(async () => {
            await window.browseHarness.selectProfile("p-owner");
            window.browseHarness.mount();
        });
        await tv.page.locator('[data-focus="movie:m0008"] .browse-art-image[src^="data:image/webp"]').first().waitFor({ state: "attached" });
        assert.equal(reads, 2, "a late copy cannot replace a fresh read");
    } finally { await tv.page.context().close(); }
});

/** heroBackdrop with the artwork read and Performance Mode it consults, in one bundle so they share module state. */
const heroBundle = build({
    stdin: { contents: 'export * from "./src/ui/heroBackdrop.ts"; export { artwork } from "./src/ui/browseViews.ts"; export { useArtworkFetch } from "./src/ui/artworkFetch.ts";', resolveDir: new URL("../../", import.meta.url).pathname, loader: "ts" },
    bundle: true, format: "iife", globalName: "HeroFixture", target: "chrome108", write: false,
}).then(result => result.outputFiles[0]?.text ?? "");

// A 16:9 card gets 10% headroom for focus, rounded up to whole pixels.
for (const { name, width, expectedReads, expectedSize } of [
    { name: "a lazy card reuses the copy another card finished after both were created", width: 240, expectedReads: 1, expectedSize: [264, 149] },
    { name: "a larger lazy card requests its own resize when the cached copy is too small", width: 480, expectedReads: 2, expectedSize: [528, 297] },
]) test(name, async () => {
    const page = await browser.newPage();
    const url = "https://art.example.test/shared.png";
    let reads = 0;
    try {
        await page.route(url, async route => {
            if (route.request().resourceType() === "fetch") reads++;
            await route.fulfill({ contentType: "image/png", body: BIG_ART });
        });
        await page.setContent('<style>.card { width: 240px; aspect-ratio: 16 / 9; } img { width: 100%; }</style>');
        await page.addScriptTag({ content: await heroBundle });
        await page.evaluate(({ url, width }) => {
            const fixture = Reflect.get(window, "HeroFixture") as typeof import("../../src/ui/browseViews.ts") & typeof import("../../src/ui/artworkFetch.ts");
            document.documentElement.setAttribute("data-performance-mode", "");
            fixture.useArtworkFetch((input, init) => window.fetch(input, init));
            const card = () => fixture.artwork("card", url, "https://art.example.test", "Poster");
            const first = card(), later = card();
            later.style.width = `${width}px`;
            later.style.marginTop = "20000px";
            document.body.append(first, later);
        }, { url, width });
        const copySize = (card: string) => page.locator(`${card} img[src^="data:image/webp"]`).evaluate(async (img: HTMLImageElement) => {
            await img.decode();
            return [img.naturalWidth, img.naturalHeight];
        });
        assert.deepEqual(await copySize(".card:first-child"), [264, 149]);
        assert.equal(reads, 1, "only the visible card has requested a resize");
        await page.locator(".card:last-child").scrollIntoViewIfNeeded();
        await page.locator(".card:last-child img.is-loaded").waitFor();
        assert.equal(reads, expectedReads, name);
        assert.deepEqual(await copySize(".card:last-child"), expectedSize);
    } finally { await page.close(); }
});

for (const read of ["served", "missing", "rejected"] as const) test(`Performance Mode samples the hero tint off the main thread when the artwork read is ${read}`, async () => {
    const url = "https://art.example.test/hero.png";
    const page = await browser.newPage();
    const requests: string[] = [];
    try {
        await page.route(url, async route => {
            const request = route.request();
            const headers = request.headers();
            // `fetch` is the artwork read, `image` with an Origin the main thread's anonymous sample, `image` alone the visible image.
            const kind = request.resourceType() === "fetch" ? "read" : headers.origin === undefined ? "display" : "sample";
            requests.push(kind);
            if (kind === "read" && read === "missing") { await route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" } }); return; }
            // Playwright adds CORS headers to any fulfilled CORS request, so a network failure stands in for a CORS refusal (both reject the fetch).
            if (kind === "read" && read === "rejected") { await route.abort("failed"); return; }
            await route.fulfill({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: BIG_ART });
        });
        await page.setContent("<html><body></body></html>");
        await page.addScriptTag({ content: await heroBundle });
        await page.evaluate(url => {
            const fixture = Reflect.get(window, "HeroFixture") as typeof import("../../src/ui/heroBackdrop.ts") & typeof import("../../src/ui/artworkFetch.ts");
            document.documentElement.setAttribute("data-performance-mode", "");
            fixture.useArtworkFetch((input, init) => window.fetch(input, init));
            document.body.appendChild(fixture.heroBackdrop(url, undefined, new Map()));
        }, url);
        // The PNG's (200, 40, 40) red as the wash's base tint.
        await page.waitForFunction(() => document.querySelector<HTMLElement>(".skyline-tint-wash")?.style.background.includes("rgb(152, 30, 30)") === true, undefined, { timeout: 5000 });
        assert.deepEqual(requests, read === "served" ? ["display", "read"] : ["display", "read", "sample"], read === "served" ? "the read alone samples the tint" : "a failed read falls back to the main thread's anonymous sample");
    } finally { await page.context().close(); }
});

test("For You and library landings follow the mode and Browse appends one page without losing focus", async () => {
    for (const on of [false, true]) {
        const tv = await openTv(browser, { app: "browse" });
        try {
            const catalog = new FakeCatalog(260);
            const route = catalog.route.bind(catalog);
            catalog.route = (method, path, profile, body) => {
                if (!path.startsWith("/recommendations/discover")) return route(method, path, profile, body);
                const movie = { content_id: "movie:m0001", type: "movie", title: "Movie 0001", backdrop_url: "/art/bd-1.svg" };
                return { status: 200, body: { items: [{ type: "popular", title: "For You", kind: "popular", items: [movie] }] } };
            };
            await start(tv, catalog, on);
            for (const [tab, view] of [["for_you", "for_you"], ["movies", "library:12"]] as const) {
                await tv.page.locator(`[data-focus="${tab}"]`).click();
                await tv.page.locator(`[data-view="${view}"] .browse-card`).first().focus();
                await tv.jump(1000);
                await afterPaint(tv);
                assert.equal(await shown(tv, ".skyline-wash") > 0, !on, view);
                if (on) {
                    assert.equal(await tv.page.locator(".skyline-marquee-art, .skyline-wash canvas").count(), 0, view);
                } else {
                    const art = tab === "for_you" ? "bd-1.svg" : "movie%3Am0001.svg";
                    const image = `.skyline-marquee-art:not(.skyline-outgoing) img[src$="${art}"]`;
                    await tv.eventually(async () => await shown(tv, ".skyline-wash canvas") > 0
                        && await shown(tv, image) > 0, `${view} draws its own wash and artwork`);
                }
            }
            await selectLibraryMode(tv, "Browse");
            const cards = tv.page.locator(".catalog-grid .browse-card");
            await tv.eventually(async () => await cards.count() === 100, "first page");
            const reads = () => tv.fake.requests.filter(r => r.path.startsWith("/catalog/query")).length;
            const before = reads();
            const hold = tv.fake.hold("/catalog/query", true);
            await cards.last().focus();
            await tv.remote(37);
            await tv.remote(39);
            await tv.jump(300);
            await tv.eventually(async () => reads() === before + 1, "one append request");
            await tv.remote(40);
            assert.equal(await tv.focused(), "movie:m0100");
            hold.release();
            await tv.eventually(async () => await cards.count() === 200, "second page");
            assert.equal(reads(), before + 1);
            await tv.remote(40);
            assert.equal(await tv.focused(), "movie:m0106");
        } finally { await tv.page.context().close(); }
    }
});
