import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { afterPaint, detailReads, suiteBrowser, openTv, pauseTvClock, readLive, type Tv } from "./support/tv.ts";
import { leavePlayer } from "./support/leavePlayer.ts";
import { object } from "../../src/contracts/v2/wire.ts";

class AudioPreferenceDetails extends FakeDetails {
    private readonly audioPreferences = new Map<string, Record<string, unknown>>();

    override route(...args: Parameters<FakeDetails["route"]>): ReturnType<FakeDetails["route"]> {
        const [method, path, profile, body] = args;
        if (!path.startsWith("/audio-prefs/") && !path.startsWith("/subtitle-prefs/")) return super.route(...args);
        const key = `${profile}:${path}`;
        if (method === "PUT") { this.audioPreferences.set(key, object(body, "audio_preference")); return { status: 204 }; }
        if (method === "DELETE") { this.audioPreferences.delete(key); return { status: 204 }; }
        const stored = this.audioPreferences.get(key);
        return stored === undefined ? { status: 404 } : { status: 200, body: { ...stored, series_id: decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)) } };
    }
}

const browser = suiteBrowser();
after(async () => { await browser.close(); });

async function details(tv: Tv, ready = '[data-focus="resume"]'): Promise<void> {
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code);
    tv.fake.approve(code);
    await tv.jump(5000);
    // "Signed in as …" holds for a second before sign-in moves on.
    await tv.jump(1000);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').first().click();
    await tv.page.locator(ready).waitFor();
}

function preplay(name: string, body: (tv: Tv, catalog: FakeDetails, playback: FakePlayback) => Promise<void>, production = true, reduced = false, configure?: (catalog: FakeDetails) => void, ready?: string): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "application", production });
        const catalog = new AudioPreferenceDetails();
        catalog.progress.set("movie:m0001", 1200.5);
        configure?.(catalog);
        tv.fake.catalog = catalog;
        const playback = new FakePlayback(tv.fake);
        playback.items.set("movie:m0001", ["42", "43"]);
        playback.automaticAudioIndex = 2;
        try { await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" }); await details(tv, ready); await body(tv, catalog, playback); assert.deepEqual(tv.console, []); }
        finally { await tv.page.context().close(); }
    });
}

preplay("stored nonzero progress + Play from start sends numeric zero", async (tv) => {
    await tv.page.locator('[data-focus="start-over"]').click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/playback/start"), "start POST");
    assert.equal(tv.fake.requests.find(r => r.path === "/playback/start")?.body?.start_position, 0);
});

const WATCH = "/watch/movie%3Am0001?file_id=42";

preplay("switching episodes cannot bypass a held series subtitle save", async (tv, catalog, playback) => {
    for (const id of ['episode:s1e11', 'episode:s1e12']) { catalog.fileIds.set(id, '42'); playback.items.set(id, ['42']); }
    await series(tv);
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    await tv.page.locator('[data-focus="episode:s1e11"]').focus();
    await tv.page.locator('[data-focus="subtitles"]').waitFor();
    const held = tv.fake.hold('/subtitle-prefs/series%3As1', true);
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').getAttribute('aria-disabled'), 'true');
    await tv.page.locator('[data-focus="next-episode"]').evaluate(node => { if (node instanceof HTMLElement) node.click(); });
    await tv.jump(100);
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 0);
    held.release();
});

preplay("Play cannot bypass another episode's pending series preference", async (tv, catalog, playback) => {
    for (const id of ['episode:s1e11', 'episode:s1e12']) { catalog.fileIds.set(id, '42'); playback.items.set(id, ['42']); }
    catalog.progress.set('episode:s1e11', 630);
    await series(tv);
    const watch = '/watch/episode%3As1e11?file_id=42';
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.locator('[data-focus="subtitles"]').waitFor();
    const held = tv.fake.hold('/subtitle-prefs/series%3As1', true);
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    await tv.page.locator('[data-focus="episode:s1e11"]').focus();
    const primary = tv.page.locator('[data-focus="next-episode"]');
    await tv.eventually(async () => /S1:E1/.test(await primary.innerText()), 'S1:E1 primary');
    assert.equal(await primary.getAttribute('aria-disabled'), 'true');
    assert.equal(await tv.page.locator('[data-focus="retry-play"]').count(), 0);
    const before = tv.fake.requests.filter(request => request.path === watch).length;
    await primary.evaluate(node => { if (node instanceof HTMLElement) node.click(); });
    await tv.jump(100);
    assert.equal(tv.fake.requests.filter(request => request.path === watch).length, before);
    assert.equal(starts(tv).length, 0);
    held.release();
});

preplay("an in-flight resume lookup defers handoff if another episode starts a shared save", async (tv, catalog, playback) => {
    for (const id of ['episode:s1e11', 'episode:s1e12']) { catalog.fileIds.set(id, '42'); playback.items.set(id, ['42']); }
    catalog.progress.set('episode:s1e11', 630);
    await series(tv);
    const watch = tv.fake.hold('/watch/episode%3As1e11?file_id=42', true);
    await tv.page.locator('[data-focus="next-episode"]').click();
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.locator('[data-focus="subtitles"]').waitFor();
    const preference = tv.fake.hold('/subtitle-prefs/series%3As1', true);
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    watch.release();
    await tv.page.locator('[data-focus="episode:s1e11"]').focus();
    await tv.jump(3000);
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 0);
    assert.equal(await tv.page.locator('[data-focus="retry-play"]').count(), 0, "Apple's row has no Try again button");
    preference.release();
    const primary = tv.page.locator('[data-focus="next-episode"]');
    await tv.eventually(async () => await primary.getAttribute('aria-disabled') === 'false', 'Play is live again after confirmation');
    const prompt = tv.page.getByText('Press Play again to start playback.');
    await prompt.waitFor();
    // The confirmed preference still refreshes Details; a Play press while those reads were in flight started nothing.
    await tv.eventually(async () => tv.pendingReplies === 0, "the preference refresh answered");
    await primary.click();
    await prepare(tv);
    assert.equal(await prompt.count(), 0);
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 1);
});

preplay("switching episodes keeps a failed shared subtitle save blocked until confirmation", async (tv, catalog, playback) => {
    for (const id of ['episode:s1e11', 'episode:s1e12']) { catalog.fileIds.set(id, '42'); playback.items.set(id, ['42']); }
    await series(tv);
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    await tv.page.locator('[data-focus="episode:s1e11"]').focus();
    tv.fake.script('/subtitle-prefs/series%3As1', { status: 500 });
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    const failure = tv.page.getByText('Subtitle preference could not be confirmed.');
    await failure.waitFor();
    assert.equal(await tv.page.locator('[data-focus="retry-subtitle-preference"]').count(), 0, "Apple's row has no preference-check button");
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').getAttribute('aria-disabled'), 'false', 'a failed save leaves Play live');
    const saves = (): number => tv.fake.requests.filter(request => request.method === 'PUT' && request.path === '/subtitle-prefs/series%3As1').length;
    const sent = saves();
    await tv.page.locator('[data-focus="next-episode"]').click();
    await tv.jump(100);
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 0, 'Play re-sends the unconfirmed save instead of playing');
    await tv.eventually(async () => saves() === sent + 1, 'Play re-sent the shared save');
    await failure.waitFor({ state: 'hidden' });
});

preplay("a confirmed series preference refresh clears other episodes' stale track intents but retains versions", async (tv, catalog) => {
    // Versions opens only with a choice (#720), so each episode offers a second file.
    for (const id of ['episode:s1e11', 'episode:s1e12']) { catalog.fileIds.set(id, '42'); catalog.moreFileIds.set(id, ['43']); }
    await series(tv);
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    await tv.page.locator('[data-focus="version"]').click();
    await tv.page.locator('[data-focus="version:42"]').click();
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    await tv.eventually(async () => await tv.page.locator('[data-focus="next-episode"]').getAttribute('aria-disabled') === 'false', 'Off saved');
    await tv.page.locator('[data-focus="episode:s1e11"]').focus();
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:auto"]').click();
    await tv.eventually(async () => await tv.page.locator('[data-focus="next-episode"]').getAttribute('aria-disabled') === 'false', 'Auto saved');
    await tv.page.locator('[data-focus="episode:s1e12"]').focus();
    await tv.page.getByRole('button', { name: /Play S1:E2|Resume S1:E2/ }).waitFor();
    assert.equal(await tv.page.locator('[data-track-summary="subtitles"] span').textContent(), 'Auto', 'the refreshed episode has no effective subtitle fields');
    await tv.page.locator('[data-focus="version"]').click();
    assert.equal(await tv.page.locator('[data-focus="version:42"]').getAttribute('aria-checked'), 'true');
});

preplay("an extra without a file ID retries version lookup without an accidental start", async (tv, _catalog, playback) => {
    playback.items.set("extra:1", ["42"]);
    tv.fake.script("/catalog/items/extra%3A1/versions", { status: 500 });
    await tv.page.locator('[data-focus="extra:extra:1"]').click();
    await tv.page.getByRole('button', { name: /Retry Trailer/ }).waitFor();
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 0);
    await tv.page.locator('[data-focus="extra:extra:1"]').click();
    await prepare(tv);
    assert.equal(tv.fake.requests.find(request => request.path === '/playback/start')?.body?.start_position, 0);
}, true, false, catalog => { catalog.extras = [{ content_id: "extra:1", kind: "trailer", title: "Trailer" }]; });

preplay("Back cancels an extra's held version lookup", async (tv, _catalog, playback) => {
    playback.items.set("extra:1", ["42"]);
    const held = tv.fake.hold("/catalog/items/extra%3A1/versions", true);
    await tv.page.locator('[data-focus="extra:extra:1"]').click();
    await tv.page.getByRole('button', { name: /Loading extra/ }).waitFor();
    await tv.remote(10009);
    await tv.page.locator('[data-section="recently_added"]').first().waitFor();
    held.release();
    await tv.jump(100);
    assert.equal(tv.fake.requests.filter(request => request.path === '/playback/start').length, 0);
}, true, false, catalog => { catalog.extras = [{ content_id: "extra:1", kind: "trailer", title: "Trailer" }]; });
const starts = (tv: Tv) => tv.fake.requests.filter(r => r.path === "/playback/start");

for (const destination of ["series", "season"]) preplay(`${destination} Resume retains cached progress when its fresh lookup is unavailable`, async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e11", "42");
    catalog.progress.set("episode:s1e11", 630);
    playback.items.set("episode:s1e11", ["42"]);
    await series(tv);
    if (destination === "season") {
        await tv.page.locator('[data-focus="series:s1-S1"]').click();
    }
    await tv.page.getByRole("button", { name: "Resume S1:E1", exact: true }).waitFor();
    const path = "/watch/episode%3As1e11?file_id=42";
    const before = tv.fake.requests.filter(request => request.path === path).length;
    tv.fake.script(path, { status: 503 });
    await tv.page.locator('[data-focus="next-episode"]').click();
    await prepare(tv);
    assert.ok(tv.fake.requests.filter(request => request.path === path).length > before);
    assert.equal(starts(tv)[0]?.body?.start_position, 630);
});

preplay("series Play refreshes progress saved after an initially unplayed episode loaded", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e11", "42");
    catalog.progress.set("episode:s1e11", 0);
    playback.items.set("episode:s1e11", ["42"]);
    await series(tv);
    await tv.page.locator('[data-focus="next-episode"]').waitFor();
    catalog.progress.set("episode:s1e11", 630);
    await tv.page.locator('[data-focus="next-episode"]').click();
    await prepare(tv);
    assert.equal(starts(tv)[0]?.body?.start_position, 630);
});

for (const destination of ["series", "season"]) preplay(`${destination} keeps an explicit next-episode version through playback return`, async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e11", "42");
    // Versions opens only with a choice (#720), so the episode offers a second file.
    catalog.moreFileIds.set("episode:s1e11", ["43"]);
    playback.items.set("episode:s1e11", ["42"]);
    await series(tv);
    if (destination === "season") {
        await tv.page.locator('[data-focus="series:s1-S1"]').click();
    }
    await tv.page.locator('[data-focus="version"]').click();
    await tv.page.locator('[data-focus="version:42"]').click();
    await tv.page.locator('[data-focus="next-episode"]').click();
    await prepare(tv);
    await leavePlayer(tv);
    await tv.page.locator('[data-focus="version"]').click();
    assert.equal(await tv.page.locator('[data-focus="version:42"]').getAttribute("aria-checked"), "true");
});

for (const embeddedFile of [true, false]) preplay(`local extras ${embeddedFile ? "with" : "without"} embedded file ID start from zero and restore their card on Back`, async (tv, _catalog, playback) => {
    playback.items.set("extra:1", ["42"]);
    await tv.page.locator('[data-focus="extra:extra:1"]').click();
    await prepare(tv);
    assert.ok(tv.fake.requests.some(request => request.path.includes("extra%3A1")), "player resolves the extra watch target");
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
    assert.equal(starts(tv)[0]?.body?.start_position, 0);
    await leavePlayer(tv);
    await tv.page.locator('.details-extras').waitFor();
    assert.equal(await tv.focused(), "extra:extra:1");
}, true, false, catalog => { catalog.extras = [{ content_id: "extra:1", ...(embeddedFile ? { file_id: 42 } : {}), kind: "trailer", title: "Trailer", duration_seconds: 90 }]; });

for (const embeddedFile of [true, false]) preplay(`a local extra ${embeddedFile ? "with" : "without"} embedded file ID returns to its card at its natural end (#1350)`, async (tv, _catalog, playback) => {
    const settings = new FakeSettings(tv.fake);
    settings.revision = 33;
    settings.remainingRows = true;
    settings.profile().set("playback.next_up_enabled", true);
    playback.items.set("extra:1", ["42"]);
    // On Deck reads the playing item first, and stops there unless the server knows it.
    const watch = { status: 200, body: { content_id: "extra:1", type: "extra", title: "Trailer", versions: [{ file_id: "42", duration_seconds: 7200 }], user_data: { played: false } } };
    tv.fake.script("/watch/extra%3A1", watch, watch, watch);
    await tv.page.locator('[data-focus="extra:extra:1"]').click();
    const before = tv.fake.requests.length;
    await prepare(tv);
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        avplay.tick(7199_000);
        avplay.listener?.onstreamcompleted();
    });
    await tv.page.locator('[data-view="item:movie:m0001"]').waitFor();
    await tv.eventually(async () => await tv.focused() === "extra:extra:1", "focus returned to the extra");
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    assert.equal(starts(tv).length, 1);
    assert.equal(tv.fake.requests.slice(before).filter(request => request.path.startsWith("/home/sections")).length, 0, "no On Deck read");
}, true, false, catalog => { catalog.extras = [{ content_id: "extra:1", ...(embeddedFile ? { file_id: 42 } : {}), kind: "trailer", title: "Trailer", duration_seconds: 90 }]; });

async function savedAudio(tv: Tv): Promise<void> {
    await tv.page.getByText("Saving audio preference…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await tv.page.locator('[data-focus="retry-audio-preference"]').count(), 0);
}

async function savedSubtitle(tv: Tv): Promise<void> {
    await tv.page.getByText("Saving subtitle preference…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await tv.page.locator('[data-focus="retry-subtitle-preference"]').count(), 0);
}

/** The next item read omits the series name and numbers. The card or season route still has them. */
function hideEpisodeSeriesIdentity(tv: Tv, catalog: FakeDetails, id: string): void {
    const path = `/catalog/items/${encodeURIComponent(id)}?image_size=large`;
    const reply = catalog.route("GET", path, "p-owner");
    assert.ok(reply?.status === 200 && reply.body !== undefined && typeof reply.body === "object");
    const source = object(reply.body, "episode");
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
        if (key !== "series_title" && key !== "season_number" && key !== "episode_number") body[key] = source[key];
    }
    tv.fake.script(path, { status: 200, body });
}

async function prepare(tv: Tv): Promise<void> {
    await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "AVPlay preparation");
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        avplay.finishPrepare();
        if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo")) avplay.finishSeek();
    });
    await tv.page.getByRole("slider").waitFor();
}

async function series(tv: Tv): Promise<void> {
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"] .browse-card[data-focus="series:s1"]').first().click();
    await tv.page.locator('[data-focus="next-episode"]').waitFor();
    await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').waitFor();
    await tv.eventually(async () => await tv.page.locator('[data-focus="next-episode"]').getAttribute("aria-disabled") !== "true" && tv.pendingReplies === 0, "primary episode metadata");
}

preplay("Show Next Up Off returns to the series and restores the episode's focus at natural EOF", async (tv, catalog, playback) => {
    const settings = new FakeSettings(tv.fake);
    settings.revision = 33;
    settings.remainingRows = true;
    settings.profile().set("playback.next_up_enabled", false);
    const id = "episode:s1e12";
    catalog.fileIds.set(id, "42");
    playback.items.set(id, ["42"]);
    await series(tv);
    await tv.page.locator(`.details-episodes [data-focus="${id}"]`).click();
    await prepare(tv);
    await tv.page.evaluate(() => {
        const avplay = window.appHarness.avplay;
        avplay.tick(7199_000);
        avplay.listener?.onstreamcompleted();
    });
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    await tv.eventually(async () => await tv.focused() === id, "focus returned to the episode");
    assert.equal(await tv.page.locator('[data-screen="player"]').count(), 0);
    assert.equal(starts(tv).length, 1);
    assert.equal(tv.fake.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/playback/")).length, 1);
});

preplay("direct episode activation refreshes cached-zero progress and returns to its rail", async (tv, catalog, playback) => {
    const id = "episode:s1e12", watch = "/watch/episode%3As1e12?file_id=42";
    catalog.fileIds.set(id, "42");
    catalog.progress.set(id, 420);
    const fresh = catalog.route("GET", watch, "p-owner");
    assert.ok(fresh);
    assert.equal(fresh.status, 200);
    catalog.progress.delete(id);
    tv.fake.script(watch, fresh);
    playback.items.set(id, ["42"]);
    await series(tv);
    await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').click();
    await tv.eventually(async () => starts(tv).length > 0 || await tv.page.locator('[data-view="item:episode:s1e12"]').count() > 0, "episode activation");
    assert.equal(await tv.page.locator('[data-view="item:episode:s1e12"]').count(), 0, "short Select must not open episode information");
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
    assert.equal(tv.fake.requests.filter(request => request.path === watch).length, 3);
    assert.equal(starts(tv)[0]?.body?.start_position, 420);
    assert.equal(starts(tv)[0]?.body?.audio_track_id, undefined);
    assert.equal(starts(tv)[0]?.body?.subtitle_track_id, undefined);
    await leavePlayer(tv);
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    await tv.eventually(async () => await tv.focused() === id, "originating episode focus");
    assert.equal(await tv.page.locator('[data-focus="season:1"]').getAttribute("aria-pressed"), "true");
    assert.equal(starts(tv).length, 1, "return must not replay the episode");
});

async function openStandaloneEpisode(tv: Tv, catalog: FakeDetails, id: string): Promise<void> {
    await tv.page.route("**/api/v2/catalog?*", route => {
        const url = new URL(route.request().url());
        const path = `${url.pathname.replace(/^\/api\/v2/, "")}${url.search}`;
        const reply = catalog.route("GET", path, "p-owner") as { status: number; body?: { items?: Record<string, unknown>[] } } | undefined;
        if (reply?.body?.items === undefined) return route.fallback();
        return route.fulfill({
            status: reply.status,
            json: { ...reply.body, items: reply.body.items.map(({ series_id: _s, ...item }) => item) },
        });
    });
    await tv.page.locator('[data-focus="search"]').click();
    await tv.page.fill("#browse-search", "chapter 1.2");
    await tv.remote(65376);
    await tv.page.locator(`.search-scene [data-focus="${id}"]`).click();
    await tv.page.locator(`[data-view="item:${id}"]`).waitFor();
}

preplay("direct episode activation opens post-#1253 menu and episode Details keeps selectors behind explicit open", async (tv, catalog) => {
    catalog.fileIds.set("episode:s1e12", "42");
    await series(tv);
    await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').click({ button: "right" });
    const panel = tv.page.getByRole("menu");
    await panel.waitFor();
    assert.equal(starts(tv).length, 0);
    assert.equal(await panel.locator('[data-focus="episode-information"]').count(), 0);
    assert.equal(await panel.locator('[data-focus="card-play"]').count(), 0);
    assert.deepEqual(await panel.locator(".card-menu-label").allInnerTexts(), ["Mark Episode Unwatched", "Add to Favorites", "Add to watchlist"]);
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await openStandaloneEpisode(tv, catalog, "episode:s1e12");
    await tv.page.locator('[data-focus="audio"]').click();
    assert.equal(await tv.page.getByRole("radio", { name: /Japanese/ }).count(), 1);
    assert.equal(starts(tv).length, 0);
});

preplay("series primary action resumes its actual numbered episode directly", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e11", "42");
    catalog.progress.set("episode:s1e11", 630);
    playback.items.set("episode:s1e11", ["42"]);
    await series(tv);
    const primary = tv.page.locator('[data-focus="next-episode"]');
    await tv.eventually(async () => await primary.textContent() === "Resume S1:E1", "the saved position reaches the primary action");
    await primary.click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
    assert.equal(tv.fake.requests.filter(request => request.path === "/watch/episode%3As1e11?file_id=42").length, 3);
    assert.equal(starts(tv)[0]?.body?.start_position, 630);
});

for (const activation of ["rail", "primary", "start-over"] as const) preplay(`direct ${activation} resolves saved Auto subtitle preferences before playback`, async (tv, catalog, playback) => {
    const id = activation === "rail" ? "episode:s1e12" : "episode:s1e11";
    catalog.fileIds.set(id, "42");
    catalog.progress.set(id, 630);
    playback.items.set(id, ["42"]);
    await series(tv);
    const path = `/watch/${encodeURIComponent(id)}?file_id=42`;
    const reply = catalog.route("GET", path, "p-owner");
    assert.ok(reply);
    assert.ok(typeof reply.body === "object" && reply.body !== null);
    const preference = { status: 200, body: { ...reply.body, effective_subtitle_mode: "always", effective_subtitle_language: "fr", effective_show_forced_subtitles: false } };
    tv.fake.script(path, ...(activation === "start-over" ? [preference] : [reply, preference]));
    await tv.page.locator(activation === "rail" ? '.details-episodes [data-focus="episode:s1e12"]' : activation === "primary" ? '[data-focus="next-episode"]' : '[data-focus="start-over-episode"]').click();
    await prepare(tv);
    assert.equal(tv.fake.requests.filter(request => request.path === path).length, activation === "start-over" ? 2 : 3, "Auto reads effective preferences and chapters in addition to resume preparation");
    const replan = tv.fake.requests.find(request => request.path.endsWith("/replan"));
    assert.deepEqual(replan?.body?.selected_tracks, { audio: { id: "file:42:audio:2", index: 2 }, subtitle: { id: "file:42:subtitle:3" } });
});

for (const phase of ["catalog", "watch"] as const) {
    preplay(`direct episode ${phase} resolution ignores duplicate Select and an abandoned late answer`, async (tv, catalog) => {
        catalog.fileIds.set("episode:s1e12", "42");
        await series(tv);
        const path = phase === "catalog" ? "/catalog/items/episode%3As1e12?image_size=large" : "/watch/episode%3As1e12?file_id=42";
        const before = tv.fake.requests.filter(request => request.path === path).length;
        const held = tv.fake.hold(path, true);
        await tv.page.evaluate(() => {
            const card = document.querySelector<HTMLButtonElement>('.details-episodes [data-focus="episode:s1e12"]');
            if (card === null) throw new Error("episode card missing");
            card.focus(); card.click(); card.click();
        });
        await tv.eventually(async () => tv.fake.requests.filter(request => request.path === path).length > before, "held episode read");
        assert.equal(tv.fake.requests.filter(request => request.path === path).length, before + 1);
        assert.equal(starts(tv).length, 0);
        await tv.remote(10009);
        await tv.page.locator('[data-view="item:series:s1"]').waitFor();
        held.release();
        await tv.jump(4000);
        assert.equal(starts(tv).length, 0);
        assert.equal(await tv.page.locator(".player").count(), 0);
        assert.equal(await tv.focused(), "episode:s1e12");
    });
}

preplay("direct episode malformed watch plays the same target from its cached position without an information page", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e12", "42");
    playback.items.set("episode:s1e12", ["42"]);
    await series(tv);
    tv.fake.script("/watch/episode%3As1e12?file_id=42", { status: 200, body: { content_id: "episode:s1e12", type: "episode", versions: [] } });
    await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').click();
    await prepare(tv);
    assert.equal(await tv.page.getByRole("button", { name: /^Try again$/i }).count(), 0);
    assert.equal(await tv.page.locator('[data-view="item:episode:s1e12"]').count(), 0);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
});

preplay("series Resume and Start Over keep the series line when the episode item omits it", async (tv, catalog, playback) => {
    const path = "/catalog/items/episode%3As1e11?image_size=large";
    catalog.fileIds.set("episode:s1e11", "42");
    catalog.progress.set("episode:s1e11", 630);
    // The fake player stops within seconds, under the 30 s resume floor; keep 630 so Start Over returns.
    catalog.persistStops = false;
    playback.items.set("episode:s1e11", ["42"]);
    const reply = catalog.route("GET", path, "p-owner");
    assert.ok(reply?.status === 200 && reply.body !== undefined && typeof reply.body === "object");
    const source = object(reply.body, "episode");
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
        if (key !== "series_title" && key !== "season_number" && key !== "episode_number") body[key] = source[key];
    }
    tv.fake.script(path, { status: 200, body });
    await series(tv);
    await tv.eventually(async () => await tv.page.locator('[data-focus="next-episode"]').textContent() === "Resume S1:E1", "the saved position reaches the primary action");
    await tv.page.locator('[data-focus="next-episode"]').click();
    await prepare(tv);
    assert.equal(await tv.page.locator(".player-series").textContent(), "Harbor Lights");
    assert.equal(await tv.page.locator(".player-title").first().textContent(), "Harbor Lights chapter 1.1");
    assert.equal(await tv.page.locator(".player-episode").textContent(), "S1 · E1");
    await leavePlayer(tv);
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    await tv.page.locator('[data-focus="start-over-episode"]').click();
    await prepare(tv);
    assert.equal(await tv.page.locator(".player-series").textContent(), "Harbor Lights");
    assert.equal(await tv.page.locator(".player-episode").textContent(), "S1 · E1");
    assert.equal(starts(tv).at(-1)?.body?.start_position, 0);
});

preplay("episode list keeps the series line when the episode item omits it", async (tv, catalog, playback) => {
    const id = "episode:s1e125";
    catalog.add({ id, type: "episode", title: "Going Green", libraryId: "13", seriesId: "series:s1", season: 1, episode: 25 });
    catalog.fileIds.set(id, "42");
    playback.items.set(id, ["42"]);
    const path = "/catalog/items/episode%3As1e125?image_size=large";
    const reply = catalog.route("GET", path, "p-owner");
    assert.ok(reply?.status === 200 && reply.body !== undefined && typeof reply.body === "object");
    const source = object(reply.body, "episode");
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
        if (key !== "series_title" && key !== "season_number" && key !== "episode_number") body[key] = source[key];
    }
    tv.fake.script(path, { status: 200, body });
    await series(tv);
    await tv.page.locator('.details-episodes [data-focus="episode:s1e125"]').click();
    await prepare(tv);
    assert.equal(await tv.page.locator(".player-series").textContent(), "Harbor Lights");
    assert.equal(await tv.page.locator(".player-title").first().textContent(), "Going Green");
    assert.equal(await tv.page.locator(".player-episode").textContent(), "S1 · E25");
});

preplay("Continue Watching keeps the series line when the episode item omits it", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e12", "42");
    playback.items.set("episode:s1e12", ["42"]);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    const card = tv.page.locator('[data-section="continue_watching"] .skyline-continue[data-focus="episode:s1e12"]');
    await card.focus();
    await tv.eventually(async () => await tv.focused() === "episode:s1e12", "continue card");
    hideEpisodeSeriesIdentity(tv, catalog, "episode:s1e12");
    await tv.remote(415);
    await prepare(tv);
    assert.equal(await tv.page.locator(".player-series").textContent(), "Harbor Lights");
    assert.equal(await tv.page.locator(".player-title").first().textContent(), "Harbor Lights chapter 1.2");
    assert.equal(await tv.page.locator(".player-episode").textContent(), "S1 · E2");
});

preplay("a season route keeps the series line when the episode item omits it", async (tv, catalog, playback) => {
    const id = "episode:s1e125";
    catalog.add({ id, type: "episode", title: "Going Green", libraryId: "13", seriesId: "series:s1", season: 1, episode: 25 });
    catalog.fileIds.set(id, "42");
    playback.items.set(id, ["42"]);
    await series(tv);
    await tv.page.locator('[data-focus="series:s1-S1"]').click();
    await tv.page.locator('[data-view="season:series:s1:1"]').waitFor();
    hideEpisodeSeriesIdentity(tv, catalog, id);
    await tv.page.locator(`.browse-episodes [data-focus="${id}"]`).click();
    await prepare(tv);
    assert.equal(await tv.page.locator(".player-series").textContent(), "Harbor Lights");
    assert.equal(await tv.page.locator(".player-title").first().textContent(), "Going Green");
    assert.equal(await tv.page.locator(".player-episode").textContent(), "S1 · E25");
});

preplay("saving Off disables movie Resume and Start Over, then starts without a subtitle track", async (tv) => {
    await tv.page.locator('[data-focus="subtitles"]').click();
    const resume = tv.page.locator('[data-focus="resume"]');
    const startOver = tv.page.locator('[data-focus="start-over"]');
    const path = "/subtitle-prefs/movie%3Am0001";
    const save = tv.fake.hold(path);
    try {
        await tv.page.locator('[data-focus="subtitle:off"]').click();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "movie subtitle save pending");
        const saved = tv.fake.requests.find(request => request.method === "PUT" && request.path === path);
        assert.equal(saved?.body?.subtitle_mode, "off");
        assert.equal(await resume.getAttribute("aria-disabled"), "true", "Resume while saving");
        assert.equal(await startOver.getAttribute("aria-disabled"), "true", "Start Over while saving");
        assert.equal(starts(tv).length, 0);
    } finally { save.release(); }
    await savedSubtitle(tv);
    assert.equal(await resume.getAttribute("aria-disabled"), "false", "Resume after saving");
    assert.equal(await startOver.getAttribute("aria-disabled"), "false", "Start Over after saving");
    await startOver.click();
    await prepare(tv);
    assert.deepEqual(starts(tv).map(request => request.body?.start_position), [0]);
    assert.equal(Object.hasOwn(starts(tv)[0]?.body ?? {}, "subtitle_track_id"), false);
    assert.equal(tv.fake.requests.some(request => request.path.endsWith("/replan")), false);
}, true, false, catalog => catalog.subtitleFiles.set("42", [{ index: 3, external: false, language: "jpn", codec: "srt", title: "Japanese", forced: false }]));

preplay("series Start Over skips fresh resume and retains automatic selectors", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e11", "42");
    catalog.progress.set("episode:s1e11", 630);
    playback.items.set("episode:s1e11", ["42"]);
    await series(tv);
    const before = tv.fake.requests.length;
    await tv.page.locator('[data-focus="start-over-episode"]').click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.start_position, 0);
    const sinceClick = tv.fake.requests.slice(before);
    const started = sinceClick.findIndex(request => request.path === "/playback/start");
    assert.ok(started >= 0, "Start Over sends START");
    // Up Next reads the episode's title from the first frame (#698), so only a title read before START would be a resume lookup.
    assert.deepEqual(sinceClick.slice(0, started).filter(request => request.path.startsWith("/watch/")).map(request => request.path), [], "Start Over does not look up resume");
    assert.equal(sinceClick.filter(request => request.path.startsWith("/watch/") && request.path.includes("?file_id=")).length, 2, "Start Over reads subtitle preferences and chapters");
});

for (const failure of ["identity", "files"] as const) {
    preplay(`direct episode ${failure} failure keeps Retry and Back without playback`, async (tv, catalog) => {
        await series(tv);
        const reply = catalog.route("GET", "/catalog/items/episode%3As1e12", "p-owner");
        assert.ok(reply);
        assert.ok(typeof reply.body === "object" && reply.body !== null);
        tv.fake.script("/catalog/items/episode%3As1e12?image_size=large", { status: 200, body: { ...reply.body, ...(failure === "identity" ? { content_id: "wrong-target" } : { versions: [] }) } });
        await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').click();
        await tv.page.getByRole("button", { name: "Try Again", exact: true }).waitFor();
        assert.equal(starts(tv).length, 0);
        assert.equal(await tv.page.locator('[data-view="item:episode:s1e12"]').count(), 0);
        await tv.remote(10009);
        await tv.page.locator('[data-view="item:series:s1"]').waitFor();
        assert.equal(await tv.focused(), "episode:s1e12");
    });
}

preplay("direct activation accepts an opaque episode identity and its server-selected file", async (tv, catalog, playback) => {
    const id = "broadcast_7a";
    catalog.add({ id, title: "Opaque episode", type: "episode", libraryId: "13", seriesId: "series:s1", season: 1, episode: 4 });
    catalog.fileIds.set(id, "43");
    playback.items.set(id, ["43"]);
    await series(tv);
    await tv.page.locator('.details-episodes [data-focus="broadcast_7a"]').click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.file_id, "43");
    assert.equal(tv.fake.requests.filter(request => request.path === "/watch/broadcast_7a?file_id=43").length, 3);
    assert.equal(starts(tv)[0]?.body?.audio_track_id, undefined);
});

preplay("destroy during direct episode preparation rejects an already processed late answer", async (tv, catalog) => {
    catalog.fileIds.set("episode:s1e12", "42");
    await series(tv);
    const path = "/watch/episode%3As1e12?file_id=42";
    const held = tv.fake.hold(path, true);
    await tv.page.locator('.details-episodes [data-focus="episode:s1e12"]').click();
    await tv.eventually(async () => tv.fake.requests.some(request => request.path === path), "held watch before teardown");
    await tv.page.evaluate(() => window.appHarness.destroy());
    held.release();
    await tv.jump(4000);
    assert.equal(starts(tv).length, 0);
    assert.equal(await tv.page.locator(".player").count(), 0);
});

for (const reduced of [false, true]) {
    preplay(`production ${reduced ? "reduced" : "normal"}: remote Audio focus, captured Resume and one handoff`, async (tv, catalog) => {
        await tv.page.locator('[data-focus="audio"]').focus();
        await tv.page.keyboard.press("Enter");
        // A Details answer that lands during the press repaints first, and the press then paints on the next frame (#512).
        await afterPaint(tv);
        assert.equal(await tv.focused(), "audio:auto");
        await tv.remote(40);
        await tv.remote(40);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), "audio");
        assert.equal(await tv.page.getByRole("dialog", { name: "Audio" }).count(), 0);
        await savedAudio(tv);
        catalog.progress.set("movie:m0001", 2400.25);
        const held = tv.fake.hold(WATCH, true);
        await tv.page.locator('[data-focus="resume"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => tv.fake.requests.some(request => request.path === WATCH), "resume lookup started");
        assert.equal(await tv.page.getByRole("status").filter({ hasText: "Checking resume position" }).count(), 0, "Apple shows no preparing status");
        assert.equal(await tv.focused(), "resume", "Resume stays focused while the lookup runs");
        await tv.page.keyboard.press("Enter");
        await tv.page.locator('[data-focus="version"]').click();
        await tv.page.locator('[data-focus="version:43"]').click();
        await tv.page.locator('[data-focus="audio"]').click();
        await tv.page.getByRole("radio", { name: /English Dub/ }).click();
        assert.equal(starts(tv).length, 0);
        held.release();
        await prepare(tv);
        assert.equal(starts(tv).length, 1);
        const body = starts(tv)[0]?.body;
        assert.equal(body?.file_id, "42");
        assert.equal(body?.audio_track_id, "file:42:audio:1");
        assert.equal(body?.start_position, 2400.25);
        assert.equal(body?.allow_alternate_versions, undefined);
        await leavePlayer(tv);
        await tv.page.locator('[data-focus="play"]').waitFor();
        assert.equal(await tv.focused(), "play", "the initiating Resume disappeared on the newly selected short version");
        assert.equal(starts(tv).length, 1);
    }, true, reduced);
}

preplay("Auto keeps initial selectors omitted and resolves subtitles before adopting the server audio preference", async (tv) => {
    await tv.page.locator('[data-focus="audio"]').click();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "audio");
    assert.equal(await tv.page.locator('[data-focus="subtitles"]').count(), 1);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    const body = starts(tv)[0]?.body;
    for (const field of ["audio_track_id", "audio_track_index", "subtitle_track_id", "subtitle_track_index", "allow_alternate_versions"]) assert.equal(Object.prototype.hasOwnProperty.call(body, field), false, field);
    await tv.page.getByRole("button", { name: "Audio", exact: true }).click();
    assert.equal(await tv.page.locator('[data-focus="file:42:audio:2"]').getAttribute("aria-pressed"), "true");
});

// silo-apple PlaybackSessionBridge.startAudioTrackIndex at d06d51e58b2ac1616a19f704de9b0baf11119030.
function withMovie(catalog: FakeDetails, edit: (body: Record<string, unknown>) => Record<string, unknown>): void {
    const route = catalog.route.bind(catalog);
    catalog.route = (...args) => {
        const reply = route(...args);
        return args[0] === "GET" && args[1].startsWith("/catalog/items/movie%3Am0001") && reply?.status === 200 ? { ...reply, body: edit(object(reply.body, "item_detail")) } : reply;
    };
}

preplay("Play leaves the server-resolved audio track to the server", async (tv) => {
    await tv.page.locator('[data-focus="audio"]').waitFor();
    assert.match(await tv.page.locator('[data-track-summary="audio"]').textContent() ?? "", /Japanese/, "the selector shows the server's track");
    await tv.page.locator('[data-focus="resume"]').click();
    await prepare(tv);
    const body = starts(tv)[0]?.body;
    assert.equal(body?.file_id, "42");
    for (const field of ["audio_track_id", "audio_track_index"]) assert.equal(Object.prototype.hasOwnProperty.call(body, field), false, field);
}, true, false, catalog => withMovie(catalog, body => ({
    ...body,
    versions: (body.versions as Record<string, unknown>[]).map(file => ({ ...file, effective_audio_track_index: 1, audio_tracks: [{ default: true, language: "en", codec: "aac" }, { default: false, language: "ja", codec: "aac" }] })),
})));

preplay("Play starts a position saved on another cut from the beginning", async (tv) => {
    assert.equal(await tv.page.locator('[data-focus="resume"]').count(), 0, "Details offers Play, not Resume");
    await tv.page.locator('[data-focus="play"]').click();
    await tv.eventually(async () => starts(tv).length > 0, "start POST");
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
    assert.equal(starts(tv)[0]?.body?.start_position, 0);
    assert.equal(tv.fake.requests.filter(request => request.path.startsWith("/watch/")).length, 0, "a fresh position is never read for another cut's save");
}, true, false, catalog => withMovie(catalog, body => ({
    ...body,
    versions: (body.versions as Record<string, unknown>[]).filter(file => file.file_id === "42").map(file => ({ ...file, edition_key: "directors_cut" })),
    user_data: { played: false, position_seconds: 1200.5, last_file_id: "56", last_edition_key: "theatrical" },
})), '[data-focus="play"]:not([aria-disabled="true"])');

preplay("version change clears old audio, pins the new file and allows a fresh explicit pick", async (tv) => {
    await tv.page.locator('[data-focus="audio"]').click();
    await tv.page.getByRole("radio", { name: /Japanese/ }).click();
    await savedAudio(tv);
    await tv.page.locator('[data-focus="version"]').click();
    await tv.page.locator('[data-focus="version:43"]').click();
    assert.equal(await tv.page.locator('[data-focus="audio"]').textContent(), "Audio");
    assert.equal(await tv.page.locator('[data-focus="audio"]').getAttribute('aria-label'), 'Audio: Auto');
    await tv.page.locator('[data-focus="audio"]').click();
    assert.equal(await tv.page.getByRole("radio").count(), 3);
    await tv.page.getByRole("radio", { name: /English Dub/ }).click();
    await savedAudio(tv);
    await tv.page.locator('[data-focus="play"]').click();
    await prepare(tv);
    assert.equal(starts(tv)[0]?.body?.file_id, "43");
    assert.equal(starts(tv)[0]?.body?.audio_track_id, "file:43:audio:1");
    assert.equal(starts(tv)[0]?.body?.allow_alternate_versions, false);
});

preplay("Details subtitles resolve a catalog stream choice through the server inventory and restore their trigger", async tv => {
    await tv.page.locator('[data-focus="subtitles"]').focus();
    await tv.page.keyboard.press("Enter");
    await afterPaint(tv);
    assert.equal(await tv.focused(), "subtitle:auto");
    await tv.page.locator('[data-focus="subtitle:0"]').click();
    assert.equal(await tv.focused(), "subtitles");
    await savedSubtitle(tv);
    const saved = tv.fake.requests.find(request => request.method === "PUT" && request.path === "/subtitle-prefs/movie%3Am0001");
    assert.equal(saved?.body?.subtitle_track_index, 97);
    assert.equal(saved?.body?.subtitle_mode, "always");
    assert.equal(Object.hasOwn(saved?.body ?? {}, "show_forced_subtitles"), false);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    // External English occupies combined ordinal 0. Signs is the first embedded row, so it is 1.
    assert.equal(starts(tv)[0]?.body?.subtitle_track_id, "file:42:subtitle:1");
    assert.equal(tv.fake.requests.some(request => request.path.endsWith("/replan")), false);
    await leavePlayer(tv);
    await tv.page.locator('[data-focus="subtitles"]').click();
    assert.equal(await tv.page.locator('[data-focus="subtitle:0"]').getAttribute("aria-checked"), "true");
    await tv.remote(10009);
    await tv.page.locator('[data-focus="version"]').click();
    await tv.page.locator('[data-focus="version:43"]').click();
    assert.equal(await tv.page.locator('[data-focus="subtitles"]').getAttribute("aria-label"), "Subtitles: Auto");
}, true, false, catalog => catalog.subtitleFiles.set("42", [
    { index: 97, external: false, language: "eng", codec: "ass", title: "English (Signs)", forced: true },
    { index: 1, external: false, language: "jpn", codec: "pgs", title: "Japanese" },
    { index: 2, external: false, language: "fre", codec: "dvd_subtitle", title: "French" },
    { external: true, language: "eng", codec: "srt", title: "English", file_name: "English.srt" },
]));

preplay("resetting a saved subtitle shows plain Auto until the refreshed policy arrives", async (tv, catalog) => {
    const summary = tv.page.locator('[data-track-summary="subtitles"] span');
    assert.equal(await summary.textContent(), "Korean · SRT");
    withMovie(catalog, body => ({ ...body, effective_subtitle_track_signature: undefined }));
    const refresh = tv.fake.hold("/catalog/items/movie%3Am0001", true);
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:auto"]').click();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "waiting for the new subtitle policy");
    assert.equal(await summary.textContent(), "Auto");
    assert.equal(await tv.focused(), "subtitles");
    assert.equal(starts(tv).length, 0);
    refresh.release();
    await savedSubtitle(tv);
    assert.equal(await summary.textContent(), "Auto · None");
}, true, false, catalog => {
    catalog.subtitleFiles.set("42", [{ index: 1, language: "ko", codec: "srt", default: true }]);
    withMovie(catalog, body => ({ ...body, effective_subtitle_mode: "always", effective_subtitle_track_signature: { source: "embedded", language: "ko", codec: "srt" } }));
});

for (const [name, signature, pickAudio, expected, preview] of [
    ["no saved choice", undefined, false, undefined, "Auto · None"],
    ["a change to Japanese audio", undefined, true, 1, "Auto · Japanese (Forced) · SRT"],
    ["two identical saved matches", { source: "embedded", language: "ko", codec: "srt" }, false, 0, "Auto · Korean · SRT"],
    ["an unnamed saved track", { source: "embedded", codec: "srt" }, false, 3, "Unknown language · SRT"],
] as const) preplay(`Details, start and playback agree without a subtitle language for ${name}`, async (tv, catalog, playback) => {
    const file = playback.file("42");
    const rows = catalog.subtitleFiles.get("42");
    assert.ok(rows);
    playback.automaticAudioIndex = 0;
    playback.files.set("42", { ...file, inventory: rows.map((row, index) => ({
        ...file.inventory[1], track_id: `file:42:subtitle:${index}`, combined_index: index, source: "embedded",
        language: row.language, codec: row.codec, label: row.title, forced: row.forced === true, hearing_impaired: false,
    })) });
    if (pickAudio) {
        await tv.page.locator('[data-focus="audio"]').click();
        await tv.page.locator('[data-focus="audio:1"]').click();
        await savedAudio(tv);
    }
    assert.equal(await tv.page.locator('[data-track-summary="subtitles"] span').textContent(), preview);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.subtitle_track_id, expected === undefined ? undefined : `file:42:subtitle:${expected}`);
    assert.equal(tv.fake.requests.filter(request => request.path.endsWith("/replan")).length, 0);
    assert.equal([...playback.sessions.values()][0]?.subtitle, expected);
}, true, false, catalog => {
    catalog.subtitleFiles.set("42", [
        { index: 2, language: "ko", codec: "srt" },
        { index: 3, language: "ja", codec: "srt", forced: true },
        { index: 4, language: "ko", codec: "srt", default: true },
        { index: 5, codec: "srt" },
    ]);
    withMovie(catalog, body => ({ ...body, effective_subtitle_mode: "auto", effective_show_forced_subtitles: true, effective_subtitle_track_signature: signature }));
});

for (const [mode, language, preview] of [["auto", undefined, "Auto"], ["always", "en", "Auto"], ["auto", "fr", "Auto · French · SRT"]] as const) preplay(`Details names only the track it can know for a saved download (${mode}, ${language ?? "no language"})`, async tv => {
    assert.equal(await tv.page.locator('[data-track-summary="subtitles"] span').textContent(), preview);
}, true, false, catalog => {
    catalog.subtitleFiles.set("42", [{ index: 2, language: "en", codec: "srt", forced: true }, { index: 3, language: "fr", codec: "srt" }]);
    withMovie(catalog, body => ({ ...body, effective_subtitle_mode: mode, effective_subtitle_language: language, effective_show_forced_subtitles: true,
        effective_subtitle_track_signature: { source: "downloaded", language: "es", codec: "srt", label: "Spanish" } }));
});

preplay("Auto names SDH, not the commentary, on Details and starts on that track", async (tv, catalog, playback) => {
    const file = playback.files.get("42");
    assert.ok(file);
    const [template] = file.inventory;
    playback.automaticAudioIndex = 0;
    playback.files.set("42", { ...file, audio: catalog.audioFiles.get("42")?.audio ?? [], inventory: (catalog.subtitleFiles.get("42") ?? []).map((track, index) => ({ ...template, track_id: `file:42:subtitle:${index}`, combined_index: index, source: "embedded", language: "eng", codec: "srt", label: track.title, forced: false, hearing_impaired: track.hearing_impaired === true })) });
    assert.equal(await tv.page.locator('[data-track-summary="subtitles"] span').textContent(), "Auto · English (SDH) · SRT");
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    assert.equal(starts(tv)[0]?.body?.subtitle_track_id, "file:42:subtitle:1");
    assert.equal(tv.fake.requests.some(request => request.path.endsWith("/replan")), false);
}, true, false, catalog => {
    const file = catalog.audioFiles.get("42");
    assert.ok(file);
    catalog.audioFiles.set("42", { ...file, audio: [{ default: true, language: "ja", codec: "aac", channels: 2 }] });
    catalog.subtitleFiles.set("42", [
        { index: 2, external: false, language: "eng", codec: "srt", title: "Commentary with the director" },
        { index: 3, external: false, language: "eng", codec: "srt", title: "SDH", hearing_impaired: true },
    ]);
    const route = catalog.route.bind(catalog);
    catalog.route = (...args) => {
        const reply = route(...args);
        if (!/^\/(?:catalog\/items|watch)\/movie%3Am0001\?/.test(args[1]) || reply?.status !== 200) return reply;
        return { ...reply, body: { ...object(reply.body, "detail"), effective_subtitle_mode: "auto", effective_subtitle_language: "en" } };
    };
});

preplay("a delayed movie refresh moves focus from cached Play to Resume and Select uses the saved position", async (tv, catalog) => {
    const focusedAction = () => tv.page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    assert.equal(await focusedAction(), "Play");
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    assert.equal(await tv.focused(), "movie:m0001");

    catalog.progress.set("movie:m0001", 1500);
    // Keep the original resume timeline. A forced track would request a second plan.
    withMovie(catalog, body => ({ ...body, effective_show_forced_subtitles: false }));
    const movieReads = () => detailReads(tv).filter(id => id === "movie:m0001").length;
    const before = movieReads();
    const refresh = tv.fake.hold("/catalog/items/movie%3Am0001");
    try {
        await tv.page.keyboard.press("Enter");
        await tv.page.getByRole("button", { name: "Play", exact: true }).waitFor();
        await tv.eventually(async () => tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "only the movie refresh pending");
        assert.equal(await focusedAction(), "Play", "cached movie before the reply");
    } finally { refresh.release(); }

    await tv.page.getByRole("button", { name: "Resume 25:00", exact: true }).waitFor();
    assert.equal(await tv.page.getByRole("button", { name: "Start Over", exact: true }).count(), 1);
    assert.equal(await focusedAction(), "Resume 25:00");
    assert.equal(movieReads(), before + 1);
    assert.equal(starts(tv).length, 0);
    await tv.page.keyboard.press("Enter");
    await prepare(tv);
    assert.deepEqual(starts(tv).map(request => request.body?.start_position), [1500]);
    assert.equal(tv.fake.requests.filter(request => request.path.endsWith("/replan")).length, 0);
    assert.equal(await tv.page.evaluate(() => window.appHarness.avplay.positionMs), 1_500_000);
}, true, false, catalog => catalog.progress.delete("movie:m0001"), '[data-focus="watchlist"][aria-pressed]');

preplay("fresh no-progress wins over cached Resume", async (tv, catalog) => {
    catalog.progress.delete("movie:m0001");
    await tv.page.locator('[data-focus="resume"]').click();
    await prepare(tv);
    assert.equal(starts(tv)[0]?.body?.start_position, 0);
});

preplay("Resume remains usable while the playback-return Details refresh is pending", async (tv) => {
    await tv.page.locator('[data-focus="audio"]').click();
    await tv.page.getByRole("radio", { name: /Japanese/ }).click();
    await savedAudio(tv);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    const held = tv.fake.hold("/catalog/items/movie%3Am0001", true);
    await leavePlayer(tv);
    const fresh = tv.fake.hold(WATCH, true);
    await tv.page.locator('[data-focus="resume"]').click();
    try {
        await tv.eventually(async () => tv.fake.requests.some(request => request.path === WATCH), "resume lookup started");
        fresh.release();
        await prepare(tv);
        assert.equal(starts(tv).length, 2);
        assert.equal(starts(tv)[1]?.body?.audio_track_id, "file:42:audio:1");
        assert.equal(starts(tv)[1]?.body?.start_position, 1200.5);
    } finally { fresh.release(); held.release(); }
});

preplay("episode Details uses its file audio and restores the initiating Resume action", async (tv, catalog, playback) => {
    catalog.fileIds.set("episode:s1e12", "42");
    catalog.progress.set("episode:s1e12", 420);
    playback.items.set("episode:s1e12", ["42"]);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await openStandaloneEpisode(tv, catalog, "episode:s1e12");
    await tv.page.locator('[data-focus="audio"]').click();
    await tv.page.getByRole("radio", { name: /Japanese/ }).click();
    await savedAudio(tv);
    await tv.page.locator('[data-focus="resume"]').click();
    await prepare(tv);
    assert.equal(starts(tv)[0]?.body?.file_id, "42");
    assert.equal(starts(tv)[0]?.body?.audio_track_id, "file:42:audio:1");
    assert.equal(starts(tv)[0]?.body?.start_position, 420);
    await leavePlayer(tv);
    await tv.page.locator('[data-focus="resume"]').waitFor();
    assert.equal(await tv.focused(), "resume");
});

preplay("network-only watch failure uses cached Resume with explicit subtitle Off without changing authority", async (tv) => {
    await tv.page.locator('[data-focus="subtitles"]').click();
    await tv.page.locator('[data-focus="subtitle:off"]').click();
    await savedSubtitle(tv);
    await tv.page.route("**/api/v2/watch/movie%3Am0001?file_id=42", route => route.abort("internetdisconnected"));
    await tv.page.locator('[data-focus="resume"]').click();
    await tv.jump(3000);
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.start_position, 1200.5);
});

preplay("Back during a pending watch read prevents every start, including its late answer", async (tv) => {
    const held = tv.fake.hold(WATCH, true);
    await tv.page.locator('[data-focus="resume"]').click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path === WATCH), "watch read");
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    held.release();
    await tv.jump(4000);
    assert.equal(starts(tv).length, 0);
    assert.equal(await tv.page.locator(".player").count(), 0);
});

preplay("malformed watch plays the cached position with no Try again button", async (tv) => {
    tv.fake.script(WATCH, { status: 200, body: { content_id: "movie:m0001", type: "movie", versions: [] } });
    await tv.page.locator('[data-focus="resume"]').click();
    await prepare(tv);
    assert.equal(await tv.page.locator('[data-focus="retry-play"]').count(), 0);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.start_position, 1200.5);
});

preplay("bounded unavailable watch uses cached progress once and ignores a late success", async (tv) => {
    await pauseTvClock(tv);
    const held = tv.fake.hold(WATCH, true);
    await tv.page.locator('[data-focus="resume"]').click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path === WATCH), "watch read");
    await tv.page.keyboard.press("Enter");
    await tv.jump(2999);
    assert.equal(starts(tv).length, 0);
    await tv.jump(1);
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.start_position, 1200.5);
    held.release();
    await tv.jump(1000);
    assert.equal(starts(tv).length, 1);
});

preplay("preplay explicit audio reaches the one production start", async (tv) => {
    const audio = tv.page.locator('[data-focus="audio"]');
    await audio.waitFor();
    assert.equal(await audio.count(), 1, "Details exposes the audio trigger");
    await audio.click();
    await tv.page.getByRole("radio", { name: /Japanese/ }).click();
    await savedAudio(tv);
    await tv.page.locator('[data-focus="start-over"]').click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path === "/playback/start"), "start POST");
    assert.equal(tv.fake.requests.find(r => r.path === "/playback/start")?.body?.audio_track_id, "file:42:audio:1");
});

for (const reduced of [false, true]) {
    preplay(`overflowing Audio options stay visible under remote focus in ${reduced ? "reduced" : "normal"} motion`, async (tv, catalog) => {
        const file = catalog.audioFiles.get("42");
        assert.ok(file);
        catalog.audioFiles.set("42", { ...file, audio: Array.from({ length: 16 }, (_, index) => ({ default: index === 0, language: "en", title: `Audio ${index + 1}` })) });
        await tv.remote(10009);
        const itemReads = (): number => tv.fake.requests.filter(request => request.path.startsWith("/catalog/items/movie%3Am0001")).length;
        const readsBefore = itemReads();
        await tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').first().click();
        // The reopened Details shows its cached audio list until this read lands; opening the picker earlier lists the old tracks.
        await tv.eventually(async () => itemReads() > readsBefore && tv.pendingReplies === 0, "the reopened Details read");
        await tv.page.locator('[data-focus="audio"]').click();
        assert.equal(await tv.focused(), "audio:auto");
        const visible = (scrolled: boolean, what: string) => readLive(tv, () => {
            // More than seven rows scroll inside the popover's 504px list (TVActionPopoverMenu.maxRows).
            const panel = document.querySelector(".details-audio-picker .details-popover-scroll");
            const option = document.activeElement;
            if (!(panel instanceof HTMLElement) || !(option instanceof HTMLElement) || !panel.isConnected || !option.isConnected) return null;
            const bounds = panel.getBoundingClientRect();
            const optionBounds = option.getBoundingClientRect();
            return { visible: optionBounds.top >= bounds.top && optionBounds.bottom <= bounds.bottom, scrollTop: panel.scrollTop };
        }, null, value => value.visible && (!scrolled || value.scrollTop > 0), what);
        for (let index = 0; index < 16; index++) await tv.remote(40);
        await tv.jump(250);
        assert.equal(await tv.focused(), "audio:15");
        const finalTrack = await visible(true, "the focused final track is inside the picker viewport");
        assert.equal(finalTrack.visible, true, "the focused final track is inside the picker viewport");
        assert.ok(finalTrack.scrollTop > 0);
        for (let index = 0; index < 16; index++) await tv.remote(38);
        await tv.jump(250);
        assert.equal(await tv.focused(), "audio:auto");
        const autoTrack = await visible(false, "Auto is visible again after moving upward");
        assert.equal(autoTrack.visible, true, "Auto is visible again after moving upward");
        await tv.remote(10009);
        assert.equal(await tv.focused(), "audio");
        assert.equal(starts(tv).length, 0);
    }, true, reduced);
}

preplay("missing watch duration is unavailable, so the cached position plays and never the near-end one", async (tv, catalog) => {
    catalog.progress.set("movie:m0001", 5398);
    tv.fake.script(WATCH, { status: 200, body: { content_id: "movie:m0001", type: "movie", versions: [{ file_id: "42" }], user_data: { played: false, position_seconds: 5398 } } });
    await tv.page.locator('[data-focus="resume"]').click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.start_position, 1200.5);
});

// tvOS runs a Button on release for the press that began on it (ButtonStyle.isPressed, ported in selectRelease.ts). A Details
// answer that repaints between Enter's keydown and keyup must not lose that press; its panel paints on the next frame (#512).
for (const late of ["/watchlist/movie%3Am0001/membership", "/favorites/movie%3Am0001/membership", "/capabilities/metadata-ai"]) test(`a press survives a Details answer landing between keydown and keyup: ${late}`, async () => {
    const tv = await openTv(browser, { app: "application", production: true });
    const catalog = new AudioPreferenceDetails();
    catalog.progress.set("movie:m0001", 1200.5);
    tv.fake.catalog = catalog;
    const playback = new FakePlayback(tv.fake);
    playback.items.set("movie:m0001", ["42", "43"]);
    playback.automaticAudioIndex = 2;
    try {
        const held = tv.fake.hold(late, true);
        await details(tv);
        await tv.eventually(async () => tv.fake.requests.some(request => request.path.startsWith(late)) && tv.pendingReplies === tv.fake.heldReplies, `${late} held as the only pending read`);
        await afterPaint(tv);
        const audio = tv.page.locator('[data-focus="audio"]');
        await audio.focus();
        const audioBefore = await audio.elementHandle();
        assert.ok(audioBefore);
        await tv.page.keyboard.down("Enter");
        held.release();
        await tv.eventually(async () => tv.pendingReplies === 0 && await audioBefore.evaluate(node => !node.isConnected), `${late} repainted Details while Enter was held`);
        await audioBefore.dispose();
        await afterPaint(tv);
        await tv.page.keyboard.up("Enter");
        await afterPaint(tv);
        assert.equal(await tv.focused(), "audio:auto");
        assert.equal(await tv.page.getByRole("dialog", { name: "Audio" }).count(), 1);
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

for (const [name, signature, expected, summary] of [
    ["the saved forced track", { language: "fr", forced: true, label: "Signs" }, 0, "French (Forced) · SRT"],
    ["a different forced track", { language: "fr", forced: true, label: "Other" }, 1, "Auto · Korean (SDH) · SRT"],
    ["an unrelated saved track", { language: "it" }, 1, "Auto · Korean (SDH) · SRT"],
] as const) preplay(`Details, start and playback agree on fallback subtitles with ${name}`, async (tv, catalog, playback) => {
    const file = playback.file("42");
    const rows = catalog.subtitleFiles.get("42");
    assert.ok(rows);
    playback.automaticAudioIndex = 0;
    playback.files.set("42", { ...file, inventory: rows.map((row, index) => ({
        ...file.inventory[1], track_id: `file:42:subtitle:${index}`, combined_index: index, source: "embedded",
        language: row.language, codec: row.codec, label: row.title, forced: row.forced === true, hearing_impaired: row.hearing_impaired === true,
    })) });
    assert.equal(await tv.page.locator('[data-track-summary="subtitles"] span').textContent(), summary);
    await tv.page.locator('[data-focus="start-over"]').click();
    await prepare(tv);
    assert.equal(starts(tv).length, 1);
    assert.equal(starts(tv)[0]?.body?.subtitle_track_id, `file:42:subtitle:${expected}`);
    assert.equal(tv.fake.requests.filter(request => request.path.endsWith("/replan")).length, 0);
    assert.equal([...playback.sessions.values()][0]?.subtitle, expected);
}, true, false, catalog => {
    catalog.subtitleFiles.set("42", [
        { index: 2, language: "fr", codec: "srt", forced: true, title: "Signs" },
        { index: 3, language: "ko", codec: "srt", hearing_impaired: true },
        { index: 4, language: "it", codec: "srt" },
    ]);
    withMovie(catalog, body => ({ ...body, effective_subtitle_mode: "auto", effective_subtitle_language: "fr",
        effective_subtitle_fallback_language: "ko", effective_subtitle_track_signature: { ...signature, source: "embedded", codec: "srt" } }));
});
