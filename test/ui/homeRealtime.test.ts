import assert from "node:assert/strict";
import { after, test } from "node:test";
import { deliver, FakeEventsServer, type TrackedSocket } from "./support/events.ts";
import { HIDDEN_KEY } from "../../src/contracts/v2/settings.ts";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { enrichHome, FakeHome } from "../native/support/fakeHome.ts";
import { FakePlayback } from "../native/support/fakePlayback.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import {
    afterPaint,
    homeDetailsRead,
    jumpUntil,
    suiteBrowser,
    openTv,
    pauseTvClock,
    trackReplyBodies,
    type Tv,
} from "./support/tv.ts";

const SELECT_HOLD_MS = 650;
const BACK = 10009;
const ENTER = 13;
const MEDIA_PLAY = 415;

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const homeReads = (tv: Tv): number =>
    tv.fake.requests.filter(r => r.path.split("?")[0] === "/home/sections").length;

const libraryReads = (tv: Tv): number =>
    tv.fake.requests.filter(r => r.path === "/user/libraries").length;

async function homeCardKeys(tv: Tv, section = "resume/opaque"): Promise<string[]> {
    return await tv.page
        .locator(`[data-view="home"] [data-section="${section}"] .browse-card:not(.skyline-explore)`)
        .evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus") ?? ""));
}

async function signInBrowse(tv: Tv, catalog: FakeHome, events: FakeEventsServer): Promise<FakeSettings> {
    tv.fake.catalog = catalog;
    const settings = new FakeSettings(tv.fake);
    await events.attach(tv);
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(
        async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in",
        "signed in",
    );
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
    await homeDetailsRead(tv);
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "initial Home answers");
    await afterPaint(tv);
    return settings;
}

async function settleInitialSubscribe(tv: Tv, events: FakeEventsServer, socketIndex = 0, withTV = false): Promise<TrackedSocket> {
    const readsBefore = homeReads(tv);
    const ws = withTV ? await events.acceptTV(tv, socketIndex) : await events.acceptSubscribe(tv, socketIndex);
    await tv.jump(1200);
    await tv.eventually(
        async () => homeReads(tv) >= readsBefore + 1 && tv.pendingReplies <= tv.fake.heldReplies,
        "initial subscribed catch-up settled",
    );
    await afterPaint(tv);
    return ws;
}

async function approveAppSignIn(tv: Tv, code: string): Promise<void> {
    tv.fake.approve(code);
    await tv.jump(5000);
    await tv.page.locator('[data-screen="approved"], [data-screen="notice"], [data-screen="profiles"]').first().waitFor();
    if (await tv.screen() === "approved") await tv.jump(1000);
    await tv.page.locator('[data-screen="notice"], [data-screen="profiles"]').first().waitFor();
    if (await tv.screen() === "notice") await tv.page.getByRole("button", { name: "Continue", exact: true }).click();
    await tv.page.locator('[data-screen="profiles"]').waitFor();
}

async function signInApp(tv: Tv, events: FakeEventsServer): Promise<{ catalog: FakeCatalog; playback: FakePlayback }> {
    const catalog = new FakeCatalog();
    catalog.fileIds.set("movie:m0001", "42");
    tv.fake.catalog = catalog;
    new FakeSettings(tv.fake);
    const playback = new FakePlayback(tv.fake);
    playback.items.set("movie:m0001", ["42"]);
    await events.attach(tv);
    await tv.page.emulateMedia({ reducedMotion: "reduce" });
    await tv.page.fill("#signin-address", "silo.example.test");
    await tv.page.getByRole("button", { name: "Connect", exact: true }).click();
    await tv.page.locator('[data-screen="code"]').waitFor();
    const code = [...tv.fake.devices.keys()].pop();
    assert.ok(code !== undefined);
    await approveAppSignIn(tv, code);
    await tv.page.locator('[data-focus="profile:p-owner"]').click();
    await tv.page.locator('[data-focus="ask-every-launch"]').click();
    await tv.page.locator('[data-view="home"] [data-focus="movie:m0001"]').first().waitFor();
    await homeDetailsRead(tv);
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "app initial Home");
    await afterPaint(tv);
    return { catalog, playback };
}

const displayReads = [
    "/settings/values/effective?keys=ui.title_art",
    "/settings/overlay-config",
    "/settings/values/effective?keys=ui.card_overlays&keys=ui.card_overlays_enabled",
    "/settings/values/effective?keys=ui.card_presentation",
    "/settings/values/effective?keys=nav.primary_menu",
    "/settings/values/effective?keys=catalog.hide_unwatched_episode_images&keys=catalog.hide_unwatched_episode_overviews",
];

function assertDisplayReads(tv: Tv, count: number): void {
    for (const path of displayReads) assert.equal(tv.fake.requests.filter(r => r.path === path).length, count, path);
}

test("Home refreshes display settings once per connection loss, keeping confirmed choices and menu focus", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const catalog = new FakeHome();
    catalog.episodeStills = true;
    enrichHome(catalog, { "movie:m0006": { logo_url: "/art/logo.svg", overlay_summary: { resolution: "2160p" } } });
    try {
        const settings = await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assertDisplayReads(tv, 1);
        await events.close(tv, 4003);
        await settleInitialSubscribe(tv, events, 1);
        assertDisplayReads(tv, 1);

        const poster = tv.page.locator('[data-section="recent/12"] [data-focus="movie:m0006"]');
        const title = tv.page.locator(".skyline-marquee-layer:not(.skyline-outgoing) h1");
        const blur = tv.page.locator('[data-focus="episode:s1e12"] .episode-spoiler-blur');
        await poster.focus();
        await tv.jump(300);
        await title.locator("img.skyline-logo").waitFor();
        assert.ok(await poster.locator(".card-overlay").count() > 0);
        assert.equal(await blur.count(), 0);
        const width = await poster.evaluate(el => el.clientWidth);
        await events.close(tv, 4004);
        settings.titleDefault = false;
        settings.overlayConfig = { enabled: false };
        settings.profile().set("ui.card_presentation", { poster_size: "large", caption: "title_metadata" });
        settings.profile().set("nav.primary_menu", { items: [{ type: "builtin", destination: "home" }] });
        settings.profile().set("catalog.hide_unwatched_episode_images", true);
        await tv.jump(1000);
        await settleInitialSubscribe(tv, events, 2);
        assertDisplayReads(tv, 2);
        assert.equal(await tv.focused(), "movie:m0006");
        assert.equal(await title.textContent(), "Movie 0006");
        assert.equal(await poster.locator(".card-overlay").count(), 0);
        const large = await poster.evaluate(el => el.clientWidth);
        assert.ok(large > width);
        assert.equal(await blur.count(), 1);

        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('.skyline-selector [data-focus="settings"]').focus();
        await events.close(tv, 4004);
        for (const path of displayReads) tv.fake.script(path, problem(500, "internal", "Unavailable"));
        await tv.jump(1000);
        await settleInitialSubscribe(tv, events, 3);
        assertDisplayReads(tv, 3);
        assert.equal(await tv.focused(), "settings");
        assert.equal(await poster.evaluate(el => el.clientWidth), large);
        assert.equal(await poster.locator(".card-overlay").count(), 0);
        assert.equal(await blur.count(), 1);
        await tv.remote(BACK);
        await poster.focus();
        await tv.jump(300);
        assert.equal(await title.textContent(), "Movie 0006");
    } finally { await tv.page.context().close(); }
});

test("a failed first subscription and returning to the foreground each refresh display settings once", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    try {
        const settings = await signInBrowse(tv, new FakeHome(), events);
        await events.close(tv, 4004);
        await tv.jump(1000);
        await settleInitialSubscribe(tv, events, 1);
        assertDisplayReads(tv, 2);
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('.skyline-selector [data-focus="settings"]').focus();
        settings.profile().set("ui.card_presentation", { poster_size: "compact", caption: "title_metadata" });
        for (const hidden of [true, false]) await tv.page.evaluate(value => {
            Object.defineProperty(document, "hidden", { configurable: true, value });
            document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
        await settleInitialSubscribe(tv, events, 2);
        assertDisplayReads(tv, 3);
        assert.equal(await tv.focused(), "settings");
        assert.equal(await tv.page.locator(".browse").evaluate(el => getComputedStyle(el).getPropertyValue("--poster-scale")), "0.86");
    } finally { await tv.page.context().close(); }
});

test("TV snapshots and access events change Live without disturbing an open Profile menu", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const probe = "/tv/capabilities";
    const grant = { status: 200, body: fixture("tv_capabilities_available") };
    const revoke = { status: 200, body: { ...grant.body, allowed: false } };
    try {
        events.advertiseTV(tv);
        tv.fake.script(probe, revoke, grant, revoke);
        await signInBrowse(tv, new FakeHome(), events);
        await pauseTvClock(tv);
        await events.acceptTV(tv);
        const tab = tv.page.locator('[data-focus="live"]');
        assert.equal(await tab.count(), 0);
        await tv.page.locator('[data-focus="profiles"]').click();
        const settings = tv.page.locator('.skyline-selector [data-focus="settings"]');
        await settings.focus();
        const focused = await settings.elementHandle();
        const snapshot = { type: "snapshot", channel: "tv", data: null };
        await events.send(tv, snapshot);
        await tv.jump(300);
        await tv.eventually(() => tab.isVisible(), "first allowed channel");
        assert.equal(await focused.evaluate(el => document.activeElement === el), true);
        await events.send(tv, snapshot);
        await events.send(tv, { type: "event", channel: "tv", event: "tv.collections_changed", data: { lineup_revision: "b" } });
        await tv.jump(300);
        await tv.eventually(async () => await tab.count() === 0 && !tv.pendingReplies, "last channel removed");
        assert.equal(await focused.evaluate(el => document.activeElement === el), true);
        assert.deepEqual(tv.fake.requests.filter(r => r.path === probe).map(r => r.headers["x-profile-id"]), ["p-owner", "p-owner", "p-owner"]);
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "profiles");
    } finally { await tv.page.context().close(); }
});

test("Live grants survive rapid tab changes and a reconnect without refreshing Home off screen", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const grant = { status: 200, body: fixture("tv_capabilities_available") };
    const denied = { status: 200, body: { ...grant.body, allowed: false } };
    const probe = "/tv/capabilities";
    try {
        events.advertiseTV(tv);
        tv.fake.script(probe, denied, denied, grant, problem(500, "server_error", "private"), denied);
        await signInBrowse(tv, new FakeHome(), events);
        await pauseTvClock(tv);
        const socket = await events.acceptTV(tv);
        const stale = tv.fake.hold(probe, true);
        const snapshot = { type: "snapshot", channel: "tv", data: null };
        await events.send(tv, snapshot);
        await tv.jump(300);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "earlier answer held");
        for (const key of ["movies", "home", "movies"]) await tv.page.locator(`[data-focus="${key}"]`).click();
        await tv.eventually(async () => tv.pendingReplies === 1 && await tv.page.locator('[data-view="library:12"]').count() === 1, "Movies active");
        assert.equal(await tv.page.locator(".browse").getAttribute("data-view"), "library:12");
        await tv.page.locator('[data-focus="calendar"]').focus();
        const baseline = homeReads(tv);
        const tab = tv.page.locator('[data-focus="live"]');
        assert.equal(socket.closed, false);
        const change = { type: "event", channel: "tv", event: "tv.guide_changed", data: { lineup_revision: "b" } };
        await events.send(tv, change);
        await tv.jump(300);
        await tv.eventually(() => tab.isVisible(), "grant on another tab");
        stale.release();
        await events.send(tv, change);
        await tv.jump(300);
        await tv.eventually(async () => !tv.pendingReplies && tv.fake.requests.filter(r => r.path === probe).length === 4, "failed probe settled");
        assert.equal(await tab.isVisible(), true);
        assert.equal(await tv.focused(), "calendar");
        await events.close(tv, 4003);
        await events.acceptTV(tv, 1);
        await events.send(tv, snapshot);
        await tv.jump(300);
        await tv.eventually(async () => await tab.count() === 0, "reconnect revoked access");
        await tv.jump(1250);
        assert.equal(await tv.focused(), "calendar");
        assert.equal(homeReads(tv), baseline);
        assert.equal(events.sockets.length, 2);
        assert.equal(tv.fake.requests.filter(r => r.path === probe).length, 5);
        assert.equal(tv.fake.requests.filter(r => r.path === "/events/capabilities").length, 1);
    } finally { await tv.page.context().close(); }
});

test("Live changes keep a library flyout anchored and its row focused", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const catalog = new FakeHome();
    catalog.households.get("p-owner")!.hidden = [];
    const grant = { status: 200, body: fixture("tv_capabilities_available") };
    const revoke = { status: 200, body: { ...grant.body, allowed: false } };
    try {
        events.advertiseTV(tv);
        tv.fake.script("/tv/capabilities", revoke, grant, revoke);
        await signInBrowse(tv, catalog, events);
        await pauseTvClock(tv);
        await events.acceptTV(tv);
        const movies = tv.page.locator('[data-focus="movies"]');
        await movies.focus();
        await tv.jump(250);
        await tv.remote(40);
        await tv.remote(39);
        await tv.remote(40);
        assert.equal(await tv.focused(), "section:browse");
        for (const count of [1, 0]) {
            await events.send(tv, { type: "event", channel: "tv", event: "tv.guide_changed", data: null });
            await tv.jump(300);
            await tv.eventually(async () => await tv.page.locator('[data-focus="live"]').count() === count, "Live membership");
            assert.equal(await tv.focused(), "section:browse");
            assert.equal(await movies.getAttribute("aria-expanded"), "true");
            const anchor = await movies.boundingBox();
            const menu = await tv.page.locator(".skyline-selector:not(.skyline-flyout)").boundingBox();
            const flyout = await tv.page.locator(".skyline-flyout").boundingBox();
            assert.ok(anchor && menu && flyout);
            assert.ok(Math.abs(menu.x + menu.width / 2 - anchor.x - anchor.width / 2) < 1);
            assert.equal(flyout.x, menu.x + menu.width + 18);
        }
    } finally { await tv.page.context().close(); }
});

test("subprotocol handshake, subscribe, and active-profile user_state.changed refresh Continue Watching in place without spinner", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        const ws = await settleInitialSubscribe(tv, events);
        assert.equal(events.ticketRequests[0]?.profileId, "p-owner");
        assert.equal(ws.url, "wss://silo.example.test/api/v2/events/ws?channels=user_state,catalog");
        assert.equal(ws.url.includes("tk_1"), false, "ticket must never appear in WebSocket URL");
        assert.deepEqual(ws.protocols, ["silo.events.v2", "silo.ticket.tk_1"]);
        assert.deepEqual(ws.sent, [{ type: "subscribe", channels: ["user_state", "catalog"] }]);

        const homeBefore = homeReads(tv);
        const libsBefore = libraryReads(tv);
        const ownerHome = catalog.households.get("p-owner");
        assert.ok(ownerHome !== undefined);
        const cw = ownerHome.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0003", ...cw.items];

        await pauseTvClock(tv);
        let sawSpinner = false;
        await tv.page.evaluate(() => {
            const obs = new MutationObserver(() => {
                if (document.querySelector(".home-loading") !== null) {
                    Reflect.set(window, "__sawSpinner", true);
                }
            });
            obs.observe(document.body, { childList: true, subtree: true });
            Reflect.set(window, "__spinnerObs", obs);
        });

        await events.send(tv, {
            type: "event",
            channel: "user_state",
            event: "user_state.changed",
            data: { profile_id: "p-owner", content_id: "movie:m0003", change: "progress" },
        });
        await tv.jump(999);
        assert.equal(homeReads(tv), homeBefore, "trailing debounce holds until 1000 ms");

        const sectionReads = await trackReplyBodies(tv, "/home/sections", 200);
        await tv.jump(1);
        await tv.eventually(async () => homeReads(tv) === homeBefore + 1 && await sectionReads() === 1, "user_state refresh landed");
        await tv.jump(16);
        assert.equal(libraryReads(tv), libsBefore, "user_state.changed does not reread libraries");

        sawSpinner = await tv.page.evaluate(() => Boolean(Reflect.get(window, "__sawSpinner")));
        assert.equal(sawSpinner, false, "quiet refresh must never mount loading spinner");

        const updatedCards = await homeCardKeys(tv, "resume/opaque");
        assert.equal(updatedCards[0], "movie:m0003");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("ignores foreign profile user_state events and malformed/unknown frames", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        const before = homeReads(tv);
        await events.send(tv, "{not valid json");
        await events.send(tv, { type: "event", channel: "notifications", event: "notification.created", data: { profile_id: "p-owner" } });
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { change: "progress" } });
        await events.send(tv, {
            type: "event",
            channel: "user_state",
            event: "user_state.changed",
            data: { profile_id: "p-kid", content_id: "movie:k1", change: "watched" },
        });

        await tv.jump(2500);
        await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "no pending reads");
        assert.equal(homeReads(tv), before, "foreign profile and unknown frames never refresh Home");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("catalog channel event invalidates cache and renders newly added library items in place", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // Pre-visit Movies tab so it stays retained on browseStack, then return Home.
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"] .browse-card').first().waitFor();
        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await settleInitialSubscribe(tv, events, 1);

        catalog.add({ id: "movie:m9999", type: "movie", title: "Brand New Movie", libraryId: "12", year: 2026 });
        const ownerHome = catalog.households.get("p-owner");
        assert.ok(ownerHome !== undefined);
        const recent = ownerHome.sections.find(s => s.id === "recent/12");
        assert.ok(recent !== undefined);
        recent.items = ["movie:m9999", ...recent.items];

        const homeBefore = homeReads(tv);
        const libsBefore = libraryReads(tv);
        const movieReadsBefore = tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length;
        await events.send(tv, {
            type: "event",
            channel: "catalog",
            event: "catalog.item.changed",
            data: { library_id: "12" },
        });
        await tv.jump(1000);
        await tv.eventually(
            async () => homeReads(tv) === homeBefore + 1 && libraryReads(tv) === libsBefore + 1 && tv.pendingReplies === 0,
            "catalog refresh landed",
        );
        await afterPaint(tv);

        const recentCards = await homeCardKeys(tv, "recent/12");
        assert.equal(recentCards[0], "movie:m9999");

        // Returning to retained Movies tab sees it marked stale and refetches instead of keeping stale data.
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.eventually(
            async () => tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length > movieReadsBefore && tv.pendingReplies === 0,
            "retained Movies tab refetches after catalog invalidation",
        );
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("coalesces bursts behind debounce and runs one follow-up for events arriving mid-flight", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        await pauseTvClock(tv);
        const hold = tv.fake.hold("/home/sections", true);
        const homeBefore = homeReads(tv);

        for (let i = 0; i < 4; i++) {
            await events.send(tv, {
                type: "event",
                channel: "user_state",
                event: "user_state.changed",
                data: { profile_id: "p-owner", content_id: `movie:m000${i + 1}`, change: "progress" },
            });
            await tv.jump(200);
        }
        assert.equal(homeReads(tv), homeBefore, "rapid burst stays within sliding trailing debounce");

        await tv.jump(800);
        await tv.eventually(async () => homeReads(tv) === homeBefore + 1, "coalesced burst started single refresh");

        // Burst two events while that refresh is held in flight.
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        hold.release();

        await tv.eventually(async () => homeReads(tv) === homeBefore + 2 && tv.pendingReplies === 0, "single follow-up after in-flight");
        await tv.jump(2000);
        assert.equal(homeReads(tv), homeBefore + 2, "no extra refresh after follow-up");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

const rowChange = { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } };

async function focusedHomePosition(tv: Tv) {
    return tv.page.evaluate(() => {
        const card = document.activeElement;
        const section = card?.closest(".home-section");
        const viewport = section?.closest(".skyline-content");
        if (!card || !section || !viewport) throw new Error("No Home card focused");
        return {
            key: card.getAttribute("data-focus"),
            section: section.getAttribute("data-section"),
            top: card.getBoundingClientRect().top,
            offset: section.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
            scroll: viewport.scrollTop,
        };
    });
}

test("Home holds a lower card when a row appears, resizes or leaves, but never anchors the top bar", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const catalog = new FakeHome();
    const home = catalog.households.get("p-owner")!;
    const refresh = async () => {
        const reads = homeReads(tv);
        await events.send(tv, rowChange);
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === reads + 1 && !tv.pendingReplies, "quiet Home reload");
        await afterPaint(tv);
    };
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        await tv.remote(40);
        await tv.remote(40);
        const viewport = tv.page.locator(".browse > .skyline-content");
        await viewport.evaluate(el => { el.scrollTop -= 37; });
        const before = await focusedHomePosition(tv);
        assert.equal(before.section, "because/opaque");
        assert.equal(Math.round(before.offset), 37);
        const inserted = { id: "extra", title: "Extra", sectionType: "recently_added", items: ["movie:m0030"] };
        home.sections.unshift(inserted);
        for (const type of ["recently_added", "next_up"]) {
            inserted.sectionType = type;
            await refresh();
            const height = await viewport.evaluate(el => el.children[1]!.getBoundingClientRect().top - el.children[0]!.getBoundingClientRect().top);
            const after = await focusedHomePosition(tv);
            assert.equal(after.key, before.key);
            assert.equal(after.section, before.section);
            assert.ok(Math.abs(after.top - before.top) <= 1);
            assert.equal(after.scroll, before.scroll + Math.round(height));
        }
        home.sections.shift();
        await refresh();
        assert.deepEqual(await focusedHomePosition(tv), before);

        home.sections.splice(0, 2);
        await refresh();
        const first = await focusedHomePosition(tv);
        assert.equal(first.key, before.key);
        assert.equal(first.section, before.section);
        assert.equal(first.scroll, 0);

        await tv.remote(BACK);
        assert.equal(await tv.focused(), "home");
        home.sections.unshift(inserted);
        await refresh();
        assert.equal(await tv.focused(), "home");
        assert.equal(await viewport.evaluate(el => el.scrollTop), 0);
        await tv.remote(40);
        assert.equal(await tv.focused(), "movie:m0030");
    } finally { await tv.page.context().close(); }
});

test("Home holds a moving card through a row insertion and finishes the original scroll", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const events = new FakeEventsServer();
    const catalog = new FakeHome();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        await pauseTvClock(tv);
        await tv.page.emulateMedia({ reducedMotion: "no-preference" });
        const reads = homeReads(tv);
        const held = tv.fake.hold("/home/sections", true);
        catalog.households.get("p-owner")!.sections.unshift({ id: "extra", title: "Extra", items: ["movie:m0030"] });
        await events.send(tv, rowChange);
        await tv.jump(1000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "row insertion waiting");
        await tv.remote(40);
        await tv.page.clock.runFor(64);
        const moving = await focusedHomePosition(tv);
        assert.equal(moving.section, "recent/12");
        assert.ok(moving.scroll > 0 && moving.offset > 0);
        held.release();
        await tv.eventually(async () => await tv.page.locator('[data-section="extra"]').count() === 1, "repaint during scroll");
        assert.equal(homeReads(tv), reads + 1);
        const repainted = await focusedHomePosition(tv);
        assert.equal(repainted.key, moving.key);
        assert.ok(Math.abs(repainted.top - moving.top) <= 1);
        await tv.page.clock.runFor(160);
        const rested = await focusedHomePosition(tv);
        assert.equal(rested.key, moving.key);
        assert.equal(rested.section, moving.section);
        assert.ok(Math.abs(rested.offset) < 0.5);
        assert.equal(rested.scroll, repainted.scroll + Math.round(repainted.offset));
    } finally { await tv.page.context().close(); }
});

test("preserves card focus, nav focus, open top-bar menu, scroll offsets, and falls back when focused card disappears", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // 1. Focus a scrolled card and verify {zone, key} + scrollTop/scrollLeft survive in-place update.
        const secondRowCard = '[data-section="recent/12"] [data-focus="movie:m0006"]';
        await tv.page.locator(secondRowCard).focus();
        await tv.page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>(".browse > .skyline-content, .browse");
            const row = document.querySelector<HTMLElement>('[data-section="recent/12"] .browse-row');
            if (scroller !== null) scroller.scrollTop = 180;
            if (row !== null) row.scrollLeft = 240;
        });
        const scrollBefore = await tv.page.evaluate(() => ({
            top: document.querySelector<HTMLElement>(".browse > .skyline-content, .browse")?.scrollTop ?? 0,
            left: document.querySelector<HTMLElement>('[data-section="recent/12"] .browse-row')?.scrollLeft ?? 0,
        }));

        const ownerHome = catalog.households.get("p-owner");
        assert.ok(ownerHome !== undefined);
        const cw = ownerHome.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0002", ...cw.items];

        const before1 = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === before1 + 1 && tv.pendingReplies === 0, "scroll/focus refresh");
        await afterPaint(tv);

        assert.equal(await tv.focused(), "movie:m0006");
        assert.equal((await homeCardKeys(tv, "resume/opaque"))[0], "movie:m0002");
        const scrollAfter = await tv.page.evaluate(() => ({
            top: document.querySelector<HTMLElement>(".browse > .skyline-content, .browse")?.scrollTop ?? 0,
            left: document.querySelector<HTMLElement>('[data-section="recent/12"] .browse-row')?.scrollLeft ?? 0,
        }));
        assert.deepEqual(scrollAfter, scrollBefore);

        // 2. Focus top navigation bar & open Profiles menu: menu stays open & focused across refresh.
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('.skyline-selector [data-focus="settings"]').waitFor();
        await tv.page.locator('.skyline-selector [data-focus="settings"]').focus();
        assert.equal(await tv.focused(), "settings");

        cw.items = ["movie:m0003", ...cw.items];
        const before2 = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === before2 + 1 && tv.pendingReplies === 0, "open menu refresh");
        await afterPaint(tv);

        assert.equal(await tv.focused(), "settings", "open top-bar menu keeps focus across Home refresh");
        assert.equal(await tv.page.locator('.skyline-selector [role="menuitem"]').first().isVisible(), true);
        assert.equal((await homeCardKeys(tv, "resume/opaque"))[0], "movie:m0003");
        await tv.remote(BACK);
        assert.equal(await tv.focused(), "profiles");

        // 3. Focused card removed from Continue Watching falls back to neighboring card, then next row when empty.
        await tv.page.locator('[data-section="resume/opaque"] [data-focus="movie:m0003"]').focus();
        assert.equal(await tv.focused(), "movie:m0003");
        cw.items = ["movie:m0001"];

        const before3 = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === before3 + 1 && tv.pendingReplies === 0, "neighbor fallback refresh");
        await afterPaint(tv);
        assert.equal(await tv.focused(), "movie:m0001", "falls back to remaining neighbor in row");

        // Remove entire Continue Watching row while its last card is focused.
        const expectedCard = (await homeCardKeys(tv, "hero/opaque"))[0];
        assert.equal(expectedCard, "movie:m0004");
        ownerHome.sections = ownerHome.sections.filter(s => s.id !== "resume/opaque");
        const before4 = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === before4 + 1 && tv.pendingReplies === 0, "row removal fallback refresh");
        await afterPaint(tv);

        const fallback = await tv.page.evaluate(() => {
            const active = document.activeElement;
            return {
                section: active?.closest("[data-section]")?.getAttribute("data-section") ?? null,
                key: active?.getAttribute("data-focus") ?? null,
            };
        });
        assert.deepEqual(fallback, { section: "hero/opaque", key: expectedCard }, "row removal falls back deterministically to first row card");
        await tv.remote(ENTER);
        await tv.page.locator(`[data-view="item:${expectedCard}"]`).waitFor();
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("failed quiet refresh keeps existing rows visible without spinner or error wall", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        const cardsBefore = await homeCardKeys(tv, "resume/opaque");
        catalog.failNext("/home/sections", problem(500, "internal", "Database busy"));
        const homeBefore = homeReads(tv);

        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === homeBefore + 1 && tv.pendingReplies === 0, "failed quiet refresh landed");
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0, "no error screen on failed quiet refresh");
        assert.equal(await tv.page.locator(".home-loading").count(), 0, "no spinner on failed quiet refresh");
        assert.deepEqual(await homeCardKeys(tv, "resume/opaque"), cardsBefore, "existing Home rows stay rendered");

        // Subsequent recovery event still refreshes Home cleanly.
        const cw = catalog.households.get("p-owner")?.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0002", ...cw.items];
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => (await homeCardKeys(tv, "resume/opaque"))[0] === "movie:m0002", "later refresh succeeds");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("defers refresh while Card Actions or Settings is open and flushes after dismissal", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // 1. Card Actions overlay defers refresh until closed.
        const card = tv.page.locator('[data-section="resume/opaque"] [data-focus="movie:m0001"]');
        await card.focus();
        await tv.down(ENTER);
        await tv.jump(SELECT_HOLD_MS);
        await tv.up(ENTER);
        await tv.page.getByRole("menu").waitFor();

        const cw = catalog.households.get("p-owner")?.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0002", ...cw.items];

        const beforeMenu = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(2000);
        assert.equal(homeReads(tv), beforeMenu, "does not refresh while Card Actions is open");
        assert.equal(await tv.page.getByRole("menu").count(), 1);

        await tv.remote(BACK);
        await tv.eventually(async () => await tv.page.getByRole("menu").count() === 0, "Card Actions closed");
        await tv.eventually(async () => tv.pendingReplies === 0 && (await homeCardKeys(tv))[0] === "movie:m0002", "flushed after Card Actions close");
        assert.equal(homeReads(tv), beforeMenu + 1);

        // 2. Settings overlay defers refresh until closed.
        await tv.page.locator('[data-focus="profiles"]').click();
        await tv.page.locator('.skyline-selector [data-focus="settings"]').click();
        await tv.page.locator(".settings").waitFor();

        cw.items = ["movie:m0003", ...cw.items];
        const beforeSettings = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(2000);
        assert.equal(homeReads(tv), beforeSettings, "does not refresh while Settings is open");

        await tv.remote(BACK);
        await tv.eventually(
            async () => tv.pendingReplies === 0 && (await homeCardKeys(tv))[0] === "movie:m0003",
            "flushed after Settings close",
        );
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.equal(homeReads(tv), beforeSettings + 1);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

for (const withTV of [false, true]) test(`full app defers refresh behind Exit dialog and keeps the socket during video playback${withTV ? " with TV events" : ""}`, async () => {
    const tv = await openTv(browser, { app: "application" });
    const events = new FakeEventsServer();
    try {
        if (withTV) events.advertiseTV(tv);
        const { catalog } = await signInApp(tv, events);
        await settleInitialSubscribe(tv, events, 0, withTV);

        // 1. Exit dialog defers refresh until Cancel / Back closes it (first Back returns to nav, second opens Exit).
        await tv.remote(BACK);
        await tv.remote(BACK);
        await tv.page.locator('[data-focus="cancel-exit"]').waitFor();

        const cw = catalog.households.get("p-owner")?.sections.find(s => s.sectionType === "continue_watching" || s.id === "continue_watching");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0002", ...cw.items];

        const beforeExit = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(2000);
        assert.equal(homeReads(tv), beforeExit, "does not refresh underneath Exit dialog");

        await tv.remote(BACK);
        await tv.eventually(async () => await tv.page.locator('[data-focus="cancel-exit"]').count() === 0, "Exit dialog dismissed");
        await tv.eventually(async () => homeReads(tv) === beforeExit + 1 && tv.pendingReplies === 0, "flushed after Exit dialog");
        assert.equal(await tv.page.locator('[data-view="home"] [data-focus="movie:m0002"]').count() > 0, true);

        // The same subscription spans Continue Watching, playback and the return to Home.
        const cwCard = tv.page.locator('[data-section="continue_watching"] .browse-card[data-focus="movie:m0001"]');
        await cwCard.focus();
        assert.equal(events.lastSocket().closed, false, "Home socket is open immediately before playback takeover");
        const socketCountBeforePlay = events.sockets.length;
        const before = homeReads(tv);
        await tv.remote(MEDIA_PLAY);
        await tv.eventually(() => tv.page.evaluate(() => window.appHarness.avplay.pendingPrepares > 0), "playback takeover");
        assert.equal(events.lastSocket().closed, false);
        await tv.page.evaluate(() => {
            const avplay = window.appHarness.avplay;
            avplay.finishPrepare();
            if (avplay.calls[avplay.calls.length - 1]?.startsWith("seekTo") === true) {
                avplay.finishSeek();
            }
        });
        await tv.eventually(async () => await tv.page.evaluate(() => window.appHarness.avplay.state === "PLAYING"), "playing");
        const focus = await tv.focused();
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        if (withTV) {
            const probe = "/tv/capabilities";
            const probes = () => tv.fake.requests.filter(r => r.path === probe).length;
            const count = probes();
            tv.fake.script(probe, { status: 200, body: fixture("tv_capabilities_available") });
            for (const event of ["tv.guide_changed", "tv.collections_changed", "tv.guide_changed"]) {
                await events.send(tv, { type: "event", channel: "tv", event, data: null });
            }
            await tv.jump(300);
            await tv.eventually(async () => probes() > count && !tv.pendingReplies, "TV checked behind movie");
            assert.equal(probes(), count + 1);
        }
        assert.equal(await tv.focused(), focus);
        await tv.jump(5000);
        // Only the player's On Deck read. Home requests large artwork.
        assert.deepEqual(tv.fake.requests.filter(r => r.path.startsWith("/home/sections")).slice(before).map(r => r.path),
            ["/home/sections?image_size=small"]);
        assert.equal(events.sockets.length, socketCountBeforePlay, "no reconnect while playing");
        assert.equal(await tv.page.locator(".player-overlay-hidden").count(), 1, "controls auto-hid during playback");

        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        assert.equal(events.lastSocket().closed, false);
        assert.equal(events.sockets.length, socketCountBeforePlay);
        assert.equal(events.ticketRequests.length, 1);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("leaving Home and visibilitychange teardown/reconnect plus 404 visibility catch-up fallback", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        const firstSocket = await settleInitialSubscribe(tv, events);

        // 1. Navigating away from Home cancels pending debounce and closes socket.
        await pauseTvClock(tv);
        const readsBeforeLeave = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.page.locator('[data-section="recent/12"] [data-focus="movie:m0004"]').click();
        await tv.page.locator('[data-view="item:movie:m0004"]').waitFor();
        await tv.eventually(async () => firstSocket.closed, "navigating away closes socket");
        await tv.jump(2000);
        assert.equal(homeReads(tv), readsBeforeLeave, "pending Home debounce cancelled on route push");

        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        // An event during catch-up queues an immediate follow-up. Wait for the new rows before testing debounce cancellation.
        const cw = catalog.households.get("p-owner")?.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0004", ...cw.items];
        const secondSocket = await events.acceptSubscribe(tv, 1);
        await tv.jump(1200);
        await tv.eventually(
            async () => tv.pendingReplies === 0 && (await homeCardKeys(tv))[0] === "movie:m0004",
            "reconnect catch-up settled",
        );
        assert.equal(homeReads(tv), readsBeforeLeave + 1);

        // 2. visibilitychange hidden closes socket & cancels timer; visible reconnects & runs catch-up.
        const readsBeforeHide = homeReads(tv);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.eventually(async () => secondSocket.closed, "hidden closes socket");
        await tv.jump(2000);
        assert.equal(homeReads(tv), readsBeforeHide, "pending refresh cancelled while hidden");

        cw.items = ["movie:m0002", ...cw.items];

        // Return visible AND make subsequent ticket return 404 to prove visibility catch-up + silent pull-only fallback.
        events.scriptTicket(problem(404, "not_found", "Events socket disabled"));
        const socketsBeforeReturn = events.sockets.length;
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.jump(1000);
        await tv.eventually(
            async () => tv.pendingReplies === 0 && (await homeCardKeys(tv))[0] === "movie:m0002",
            "visibility return catch-up even when events socket returns 404",
        );
        assert.equal(homeReads(tv), readsBeforeHide + 1);
        await tv.jump(10_000);
        assert.equal(events.sockets.length, socketsBeforeReturn, "404 permanently stops socket attempts without UI error");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0);
        assert.equal((await homeCardKeys(tv, "resume/opaque"))[0], "movie:m0002");

        // Second visibility return still triggers catch-up on pull-only server.
        cw.items = ["movie:m0003", ...cw.items];
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.jump(1000);
        await tv.eventually(async () => (await homeCardKeys(tv, "resume/opaque"))[0] === "movie:m0003", "pull-only visibility catch-up");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("handles access_changed/4001 library & nav update, 4003 rotation, 4004 backoff, and 4002 stop", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        const settings = await signInBrowse(tv, catalog, events);
        const ws1 = await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1);

        // 1. 4001 close immediately refetches Home + libraries (hiding Series when access revokes) and reconnects cleanly.
        settings.profile().set(HIDDEN_KEY, [13, 15]);
        const homeBefore = homeReads(tv);
        const libsBefore = libraryReads(tv);
        await events.close(tv, 4001, "access_changed", 0);

        await tv.eventually(
            async () => homeReads(tv) >= homeBefore + 1 && libraryReads(tv) >= libsBefore + 1 && events.sockets.length >= 2,
            "4001 immediate refetch and reconnect",
        );
        await tv.eventually(async () => await tv.page.locator('[data-focus="series"]').count() === 0, "Series tab removed on access_changed");
        assert.equal(ws1.closed, true);

        const ws2 = await events.acceptSubscribe(tv, 1);
        assert.deepEqual(ws2.protocols, ["silo.events.v2", "silo.ticket.tk_2"]);

        // 2. 4003 rotates immediately with fresh ticket tk_3 (0 backoff), while 4004 backs off 1s before tk_4.
        await events.close(tv, 4003, "lifetime_ended", 1);
        const ws3 = await events.acceptSubscribe(tv, 2);
        assert.deepEqual(ws3.protocols, ["silo.events.v2", "silo.ticket.tk_3"]);

        await pauseTvClock(tv);
        const socketsBefore4004 = events.sockets.length;
        const ticketFailures = await trackReplyBodies(tv, "/events/ws-ticket", 503);
        events.scriptTicket(problem(503, "service_unavailable", "Busy", { "Retry-After": "4" }));
        await events.close(tv, 4004, "authority_unavailable", 2);
        await tv.jump(999);
        assert.equal(events.sockets.length, socketsBefore4004, "4004 waits 1s before minting retry ticket");
        await tv.jump(1);
        await tv.eventually(async () => events.ticketRequests.length >= 4 && tv.pendingReplies === 0 && await ticketFailures() === 1, "Retry-After 503 read");
        await tv.jump(3999);
        assert.equal(events.sockets.length, socketsBefore4004, "honors 4s Retry-After ceiling on 503");
        await tv.jump(1);
        await events.acceptSubscribe(tv, 3);
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0);

        // 3. 4002 stops reconnect attempts cleanly without error UI.
        const ticketsBefore4002 = events.ticketRequests.length;
        await events.close(tv, 4002, "credential_invalid", 3);
        await tv.jump(60_000);
        assert.equal(events.ticketRequests.length, ticketsBefore4002, "4002 stops reconnect loop");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("NativeSession Authority change tears down socket and fences prior profile responses", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        const ownerSocket = await settleInitialSubscribe(tv, events);

        // Give the held p-owner response a unique marker card not present on initial Home.
        catalog.add({ id: "movie:m9999", type: "movie", title: "Stale Owner Marker", libraryId: "12", year: 2026 });
        const ownerCw = catalog.households.get("p-owner")?.sections.find(s => s.id === "resume/opaque");
        assert.ok(ownerCw !== undefined);
        ownerCw.items = ["movie:m9999", ...ownerCw.items];

        // Hold an in-flight Home refresh for p-owner, observe original Browse DOM, then clear profile before it resolves.
        const held = tv.fake.hold("/home/sections", true);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "owner refresh held in flight");

        await tv.page.evaluate(() => {
            Reflect.set(window, "__sawStaleOwnerMarker", false);
            const target = document.querySelector(".browse") ?? document.body;
            const obs = new MutationObserver(() => {
                if (document.querySelector('[data-focus="movie:m9999"]') !== null) {
                    Reflect.set(window, "__sawStaleOwnerMarker", true);
                }
            });
            obs.observe(target, { childList: true, subtree: true, attributes: true });
            Reflect.set(window, "__staleMarkerObs", obs);
        });

        await tv.page.evaluate(() => window.browseHarness.clearProfile());
        await tv.eventually(async () => ownerSocket.closed, "clearProfile immediately closes events socket");
        held.release();
        await tv.eventually(async () => tv.pendingReplies === 0, "held owner reply settled");
        await deliver(tv);
        await afterPaint(tv);

        const sawStaleMarker = await tv.page.evaluate(() => {
            const obs = Reflect.get(window, "__staleMarkerObs") as MutationObserver | undefined;
            obs?.disconnect();
            return Boolean(Reflect.get(window, "__sawStaleOwnerMarker"));
        });
        assert.equal(sawStaleMarker, false, "original Browse must never render stale owner response after clearProfile");
        assert.equal(await tv.page.locator('[data-focus="movie:m9999"]').count(), 0);

        // Switching to p-kid opens a fresh socket under p-kid without leaking p-owner data.
        assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await tv.eventually(async () => events.sockets.length >= 2, "kid profile opens new socket");
        assert.equal(events.ticketRequests.at(-1)?.profileId, "p-kid");
        await tv.eventually(async () => (await tv.page.locator('[data-focus="movie:k1"]').count()) > 0, "kid rows shown");
        assert.equal(await tv.page.locator('[data-focus="movie:m0004"]').count(), 0, "owner rows never leak into kid");
        assert.equal(await tv.page.locator('[data-focus="movie:m9999"]').count(), 0, "stale owner marker never leaks into kid");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("live refresh library failure keeps Home updates and existing tabs intact, then recovers", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        const settings = await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="movies"]').count(), 1);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1);

        // Fail /user/libraries during a catalog refresh: Home rows still update and existing tabs stay visible.
        catalog.add({ id: "movie:m9998", type: "movie", title: "Fresh Despite Library Error", libraryId: "12", year: 2026 });
        const recent = catalog.households.get("p-owner")?.sections.find(s => s.id === "recent/12");
        assert.ok(recent !== undefined);
        recent.items = ["movie:m9998", ...recent.items];
        catalog.failNext("/user/libraries", problem(500, "internal", "Library lookup failed"));

        const homeBefore = homeReads(tv);
        const libsBefore = libraryReads(tv);
        await events.send(tv, { type: "event", channel: "catalog", event: "catalog.item.changed", data: { library_id: "12" } });
        await tv.jump(1000);
        await tv.eventually(
            async () => homeReads(tv) === homeBefore + 1 && libraryReads(tv) === libsBefore + 1 && tv.pendingReplies === 0,
            "catalog refresh with failed library read settled",
        );
        await afterPaint(tv);

        assert.equal((await homeCardKeys(tv, "recent/12"))[0], "movie:m9998", "Home rows still update when /user/libraries fails");
        assert.equal(await tv.page.locator('[data-focus="movies"]').count(), 1, "existing Movies tab stays visible");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1, "existing Series tab stays visible");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0);

        // Subsequent library refresh recovers and applies updated library visibility.
        settings.profile().set(HIDDEN_KEY, [13, 15]);
        await events.send(tv, { type: "event", channel: "catalog", event: "catalog.library.changed", data: { library_id: "13" } });
        await tv.jump(1000);
        await tv.eventually(async () => await tv.page.locator('[data-focus="series"]').count() === 0 && tv.pendingReplies === 0, "subsequent library refresh recovers");

        // A transient hidden-libraries preference error on a later refresh keeps Series hidden instead of unhiding it.
        const hiddenReadsBefore = tv.fake.requests.filter(r => r.path.startsWith("/settings/values/effective")).length;
        catalog.failNext("/settings/values/effective", problem(500, "internal", "Preferences temporarily unavailable"));
        const libsBeforeHiddenError = libraryReads(tv);
        await events.send(tv, { type: "event", channel: "catalog", event: "catalog.library.changed", data: { library_id: "12" } });
        await tv.jump(1000);
        await tv.eventually(
            async () => libraryReads(tv) === libsBeforeHiddenError + 1 && tv.pendingReplies === 0,
            "refresh with failed hidden-libraries read settled",
        );
        await afterPaint(tv);
        assert.equal(
            tv.fake.requests.filter(r => r.path.startsWith("/settings/values/effective")).length > hiddenReadsBefore,
            true,
            "hidden-libraries failure was requested",
        );
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "hidden Series tab stays hidden when preference read fails");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("failed Home sections after 4001 access_changed still removes server-revoked library tabs while keeping existing rows", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1);
        const cardsBefore = await homeCardKeys(tv, "resume/opaque");

        // Revoke Series library server-side on /user/libraries AND fail /home/sections during 4001 access_changed.
        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);
        catalog.failNext("/home/sections", problem(500, "internal", "Sections busy"));

        const homeBefore = homeReads(tv);
        const libsBefore = libraryReads(tv);
        await events.close(tv, 4001, "access_changed", 0);
        await tv.eventually(
            async () => homeReads(tv) >= homeBefore + 1 && libraryReads(tv) >= libsBefore + 1 && tv.pendingReplies === 0,
            "4001 refresh with failed sections settled",
        );
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "server-revoked Series tab removed even when /home/sections fails");
        assert.deepEqual(await homeCardKeys(tv, "resume/opaque"), cardsBefore, "existing Home rows stay rendered while /home/sections fails");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0, "no error wall");
        assert.equal(await tv.page.locator(".home-loading").count(), 0, "no spinner");

        // Once the immediate 4001 reconnect subscribes and /home/sections recovers, server-filtered rows drop the revoked episode.
        const cw = owner.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = cw.items.filter(id => id !== "episode:s1e12");
        await events.acceptSubscribe(tv, 1);
        await tv.jump(1200);
        await tv.eventually(
            async () => !(await homeCardKeys(tv, "resume/opaque")).includes("episode:s1e12") && tv.pendingReplies === 0,
            "reconnect catch-up removes revoked episode once /home/sections recovers",
        );
        assert.deepEqual(await homeCardKeys(tv, "resume/opaque"), ["movie:m0001"]);
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("subscribed during initial Home load defers catch-up until initial load settles and catch-up refreshes library catalog", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        tv.fake.catalog = catalog;
        const settings = new FakeSettings(tv.fake);
        await events.attach(tv);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(
            async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in",
            "signed in",
        );
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));

        // Hold initial /home/sections while mount starts and the events socket subscribes.
        const initialHold = tv.fake.hold("/home/sections", true);
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.eventually(async () => homeReads(tv) === 1 && tv.fake.heldReplies === 1, "initial Home load held");

        // Server state changes while initial Home load is in flight; subscribed arrives before initial load settles.
        const cw = catalog.households.get("p-owner")?.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = ["movie:m0003", ...cw.items];
        settings.profile().set(HIDDEN_KEY, [13, 15]);

        await events.acceptSubscribe(tv, 0);
        await tv.jump(2000);
        assert.equal(homeReads(tv), 1, "catch-up waits until initial Home load settles");

        // Releasing initial Home load applies it first, then flushes the retained catch-up with refreshLibraries=true.
        initialHold.release();
        await tv.eventually(
            async () => homeReads(tv) >= 2 && tv.pendingReplies === 0,
            "retained catch-up flushed after initial load settled",
        );
        await afterPaint(tv);
        assert.equal((await homeCardKeys(tv, "resume/opaque"))[0], "movie:m0003", "retained catch-up applied newer state");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "catch-up refreshed library tabs");

        // Visiting Movies then returning to Home triggers reconnect catch-up, which refreshes libraries and marks Movies stale.
        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"] .browse-card').first().waitFor();
        const movieReadsBefore = tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length;
        const libsBeforeReturn = libraryReads(tv);
        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await settleInitialSubscribe(tv, events, 1);
        assert.equal(libraryReads(tv) >= libsBeforeReturn + 1, true, "reconnect catch-up refreshes user libraries");

        await tv.page.locator('[data-focus="movies"]').click();
        await tv.eventually(
            async () => tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length > movieReadsBefore && tv.pendingReplies === 0,
            "reconnect catch-up marks retained Movies tab stale",
        );
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("routine catalog event invalidates affected item cache while preserving unrelated cached detail snapshots", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // Pre-visit two movie Details pages so both are stored in BrowseCache.
        await tv.page.locator('[data-section="hero/opaque"] [data-focus="movie:m0004"]').click();
        await tv.page.locator('[data-view="item:movie:m0004"] [data-focus="more"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        await settleInitialSubscribe(tv, events, 1);

        await tv.page.locator('[data-section="because/opaque"] [data-focus="movie:m0005"]').click();
        await tv.page.locator('[data-view="item:movie:m0005"] [data-focus="more"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();
        await settleInitialSubscribe(tv, events, 2);

        // Send a routine catalog event targeting movie:m0005 while both /home/sections and /user/libraries fail with 500:
        // catalog invalidation must still evict movie:m0005 and keep unrelated movie:m0004 cached.
        catalog.failNext("/home/sections", problem(500, "internal", "Home busy"));
        catalog.failNext("/user/libraries", problem(500, "internal", "Libraries busy"));
        const homeBefore = homeReads(tv);
        await events.send(tv, {
            type: "event",
            channel: "catalog",
            event: "catalog.item.changed",
            data: { library_id: "12", content_id: "movie:m0005", change: "updated" },
        });
        await tv.jump(1000);
        await tv.eventually(async () => homeReads(tv) === homeBefore + 1 && tv.pendingReplies === 0, "failed selective catalog refresh settled");

        // Cut network: unrelated movie:m0004 opens from cache, while affected movie:m0005 was still evicted despite the 500s.
        await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
        await tv.page.locator('[data-section="hero/opaque"] [data-focus="movie:m0004"]').click();
        await tv.jump(35_000);
        await tv.page.locator('[data-view="item:movie:m0004"] [data-focus="more"]').waitFor();
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"]').waitFor();

        await tv.page.locator('[data-section="because/opaque"] [data-focus="movie:m0005"]').click();
        await tv.jump(35_000);
        await tv.page.locator('[data-focus="retry"]').waitFor();
        assert.equal(await tv.page.locator('[data-focus="more"]').count(), 0, "affected detail was evicted from cache even when refresh returned 500");

        // The active Home screen keeps its rows while the stale Home snapshot was evicted before the failed refresh.
        await tv.remote(BACK);
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await pauseTvClock(tv);
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await jumpUntil(tv, 1000, async () => await tv.page.locator('[data-view="home:failed"]').count() > 0, "stale Home snapshot evicted before failed catalog refresh");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("quiet library refresh aborts stale in-flight foreground library read so old tabs and cache cannot overwrite newer state", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        tv.fake.catalog = catalog;
        new FakeSettings(tv.fake);
        await events.attach(tv);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(
            async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in",
            "signed in",
        );
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));

        // Hold initial foreground /user/libraries (which still includes Series) while /home/sections completes.
        const staleLibHold = tv.fake.hold("/user/libraries", true);
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await tv.eventually(async () => tv.fake.heldReplies === 1, "foreground /user/libraries held");

        // Revoke Series server-side, then let subscribed catch-up run and supersede the older foreground library read.
        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);

        await events.acceptSubscribe(tv, 0);
        await tv.jump(1200);
        await tv.eventually(
            async () => libraryReads(tv) >= 2 && await tv.page.locator('[data-focus="movies"]').count() === 1,
            "catch-up applied newer library list",
        );
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "revoked Series tab absent after catch-up");

        // Releasing the stale foreground library reply must not restore Series or overwrite saved library snapshots.
        staleLibHold.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0 && tv.pendingReplies === 0, "stale foreground reply drained");
        await afterPaint(tv);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "stale foreground library read never restores Series");

        // Prove saved BrowseCache snapshot also kept the newer revoked library list by remounting offline.
        await pauseTvClock(tv);
        await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await jumpUntil(tv, 1000, () => tv.page.evaluate(() => window.browseHarness.cacheOffline()), "offline mount cache fallback");
        assert.equal(await tv.page.locator('[data-focus="movies"]').count(), 1, "offline mount restores Movies tab");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "saved BrowseCache snapshot keeps revoked library list");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("user_state event during reconnect catch-up debounce window still refreshes libraries and marks retained routes stale", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        await tv.page.locator('[data-focus="movies"]').click();
        await tv.page.locator('[data-view="library:12"] .browse-card').first().waitFor();
        const movieReadsBefore = tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length;

        await tv.page.locator('[data-focus="home"]').click();
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await pauseTvClock(tv);

        const libsBefore = libraryReads(tv);
        await events.acceptSubscribe(tv, 1);
        await tv.jump(200);
        await events.send(tv, {
            type: "event",
            channel: "user_state",
            event: "user_state.changed",
            data: { profile_id: "p-owner", change: "progress" },
        }, 1);
        await tv.jump(1000);
        await tv.eventually(
            async () => libraryReads(tv) >= libsBefore + 1 && tv.pendingReplies === 0,
            "merged catch_up + user_state still refreshes libraries",
        );

        await tv.page.locator('[data-focus="movies"]').click();
        await tv.eventually(
            async () => tv.fake.requests.filter(r => r.path.startsWith("/library/12/")).length > movieReadsBefore && tv.pendingReplies === 0,
            "retained Movies tab refetches after merged catch_up + user_state",
        );
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("visibility return while offline preserves saved Home and library snapshots for offline relaunch", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // Go offline, background, and foreground Home to trigger visibility catch-up without network.
        await pauseTvClock(tv);
        let rejected = 0;
        await tv.page.route("**/api/v2/**", route => { rejected++; return route.abort("connectionrefused"); });
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await tv.jump(1000);
        await jumpUntil(tv, 1000, () => tv.page.evaluate(() => window.browseHarness.cacheOffline()), "offline visibility catch-up settled");
        await tv.jump(32);

        assert.equal(rejected > 0, true, "offline catch-up attempted reads");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0, "offline catch-up keeps Home rendered");
        assert.equal(await tv.page.locator('[data-focus="movies"]').count(), 1, "Movies tab stays rendered");

        // Fresh mount while still offline still restores Home rows and library tabs from preserved snapshots.
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await tv.page.locator('[data-view="home"] [data-section]').first().waitFor();
        await jumpUntil(tv, 1000, () => tv.page.evaluate(() => window.browseHarness.cacheOffline()), "offline relaunch settled");
        assert.equal(await tv.page.locator('[data-focus="movies"]').count(), 1, "offline relaunch restores Movies tab");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0, "offline relaunch never hits error wall");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("4001 access_changed invalidates cache immediately even if viewer leaves Home while another refresh is held", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1);

        // Hold both the in-flight user_state refresh and the immediate 4001 refresh so neither finishes before leaving Home.
        const held = tv.fake.hold("/home/sections", true);
        await events.send(tv, { type: "event", channel: "user_state", event: "user_state.changed", data: { profile_id: "p-owner" } });
        await tv.jump(1000);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "watch-state refresh held in flight");

        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);

        const held4001 = tv.fake.hold("/home/sections", true);
        await events.close(tv, 4001, "access_changed", 0);
        await tv.page.locator('[data-section="hero/opaque"] [data-focus="movie:m0004"]').click();
        await tv.page.locator('[data-view="item:movie:m0004"]').waitFor();
        held.release();
        held4001.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0 && tv.pendingReplies === 0, "held refreshes drained");

        // Offline remount must not show the revoked Series tab from cache or remembered tabs.
        await pauseTvClock(tv);
        await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await jumpUntil(tv, 1000, async () => await tv.page.locator('[data-view="home:failed"]').count() > 0, "revoked Home cache evicted");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "revoked Series tab never reappears after 4001 and route leave");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("4001 access_changed aborts an in-flight library refresh so its already-resolved libraries cannot restore revoked tabs", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 1);

        // Start a catalog refresh whose /user/libraries succeeds (with Series) while /home/sections stays held.
        const heldSections = tv.fake.hold("/home/sections", true);
        const libsBefore = libraryReads(tv);
        await events.send(tv, { type: "event", channel: "catalog", event: "catalog.item.changed", data: { library_id: "12" } });
        await tv.jump(1000);
        await tv.eventually(
            async () => tv.fake.heldReplies === 1 && libraryReads(tv) >= libsBefore + 1,
            "catalog refresh fetched old libraries while sections stayed held",
        );

        // Revoke Series and deliver 4001 while the follow-up is offline, then release the old held sections response.
        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);

        await pauseTvClock(tv);
        await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
        await events.close(tv, 4001, "access_changed", 0);
        heldSections.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0, "stale held sections drained");
        await tv.jump(1000);

        // Remounting offline must never restore the revoked Series tab from the aborted pre-4001 refresh.
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await jumpUntil(tv, 1000, async () => await tv.page.locator('[data-view="home:failed"]').count() > 0, "revoked cache stays evicted");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "aborted pre-4001 refresh never restores revoked Series tab");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("leaving Home during catalog debounce still evicts stale Home snapshots", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        await pauseTvClock(tv);
        await events.send(tv, { type: "event", channel: "catalog", event: "catalog.item.changed", data: { library_id: "12" } });
        // Navigate away before the 1000 ms debounce fires.
        await tv.page.locator('[data-section="hero/opaque"] [data-focus="movie:m0004"]').click();
        await tv.page.locator('[data-view="item:movie:m0004"]').waitFor();

        // Offline remount must not restore the stale pre-event Home snapshot.
        await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
        await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
        await jumpUntil(tv, 1000, async () => await tv.page.locator('[data-view="home:failed"]').count() > 0, "stale Home snapshot evicted on catalog arrival");
        await tv.page.unroute("**/api/v2/**");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("4001 access_changed during initial foreground Home load aborts pre-revocation read and renders fresh post-revocation rows", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        tv.fake.catalog = catalog;
        new FakeSettings(tv.fake);
        await events.attach(tv);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(
            async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in",
            "signed in",
        );
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));

        // Hold initial foreground /home/sections (which still contains episode:s1e12).
        const preRevocationHold = tv.fake.hold("/home/sections", true);
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.eventually(async () => homeReads(tv) === 1 && tv.fake.heldReplies === 1, "initial Home load held");
        await events.acceptSubscribe(tv, 0);

        // Revoke Series and drop episode:s1e12 on server, then deliver 4001 before releasing the pre-revocation response.
        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);
        const cw = owner.sections.find(s => s.id === "resume/opaque");
        assert.ok(cw !== undefined);
        cw.items = cw.items.filter(id => id !== "episode:s1e12");

        await events.close(tv, 4001, "access_changed", 0);
        preRevocationHold.release();

        await tv.eventually(
            async () => homeReads(tv) >= 2 && tv.fake.heldReplies === 0 && tv.pendingReplies === 0
                && await tv.page.locator('[data-view="home"] [data-section]').count() > 0,
            "post-4001 Home rendered",
        );
        await afterPaint(tv);
        assert.deepEqual(await homeCardKeys(tv, "resume/opaque"), ["movie:m0001"], "pre-revocation foreground response never paints revoked episode");
        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "revoked Series tab absent");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("4001 during uncached initial Home load shows Try Again instead of hanging on spinner if replacement fails", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        tv.fake.catalog = catalog;
        new FakeSettings(tv.fake);
        await events.attach(tv);
        await tv.page.emulateMedia({ reducedMotion: "reduce" });
        await tv.page.evaluate(() => window.browseHarness.connect());
        await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
        tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
        await tv.jump(5000);
        await tv.eventually(
            async () => await tv.page.evaluate(() => window.browseHarness.loginPhase) === "signed_in",
            "signed in",
        );
        await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));

        const initialHold = tv.fake.hold("/home/sections", true);
        await tv.page.evaluate(() => window.browseHarness.mount());
        await tv.eventually(async () => homeReads(tv) === 1 && tv.fake.heldReplies === 1, "initial Home load held");
        await events.acceptSubscribe(tv, 0);

        // Fail the replacement /home/sections and its retries, and stop reconnect with 404 ticket.
        catalog.failNext(
            "/home/sections",
            problem(500, "internal", "Home unavailable"),
            problem(500, "internal", "Home unavailable"),
            problem(500, "internal", "Home unavailable"),
        );
        events.scriptTicket(problem(404, "not_found", "Events disabled"));

        await pauseTvClock(tv);
        await events.close(tv, 4001, "access_changed", 0);
        initialHold.release();
        await jumpUntil(tv, 1000, async () => await tv.page.locator('[data-view="home:failed"] [data-focus="retry"]').count() > 0, "Try Again shown on failed uncached 4001 replacement");
        assert.equal(await tv.page.locator(".home-loading").count(), 0, "never stuck on loading spinner");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("explicit 403 refusal on quiet Home sections refresh clears revoked cards instead of keeping stale rows", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);
        assert.equal(await tv.page.locator('[data-focus="episode:s1e12"]').count(), 1);

        const owner = catalog.households.get("p-owner");
        assert.ok(owner !== undefined);
        const seriesIdx = owner.libraries.findIndex(lib => lib.id === "13");
        assert.notEqual(seriesIdx, -1);
        owner.libraries.splice(seriesIdx, 1);

        catalog.failNext("/home/sections", problem(403, "forbidden", "Profile access denied"));
        events.scriptTicket(problem(403, "forbidden", "Profile access denied"));

        const homeBefore = homeReads(tv);
        await events.close(tv, 4001, "access_changed", 0);
        await tv.eventually(
            async () => homeReads(tv) >= homeBefore + 1 && tv.pendingReplies === 0,
            "403 refusal landed",
        );
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-focus="series"]').count(), 0, "revoked Series tab removed");
        assert.equal(await tv.page.locator('[data-focus="episode:s1e12"]').count(), 0, "revoked cards cleared on explicit 403 refusal");
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 1, "explicit 403 refusal shows error state");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("pre-4001 artwork upgrade response cannot erase a newer 403 Home refusal", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        const origRoute = catalog.route.bind(catalog);
        catalog.route = (method, path, profile, body) => path !== "/images/capabilities" ? origRoute(method, path, profile, body) : {
            status: 200,
            body: {
                revision: "r1", state: "available", allowed: true, param: "image_size",
                sizes: ["small", "medium", "large", "original"], widths: {}, original_max_width_px: 3840,
                episode_still_provenance: true, episode_parent_artwork: true, extended_item_artwork: true,
                season_list_artwork_param: "include_artwork", storage_backend: "local", delivery: "server",
                slot_width_params: { poster: "poster_width", backdrop: "backdrop_width", logo: "logo_width", still: "still_width", photo: "photo_width" },
            },
        };
        const capHold = tv.fake.hold("/images/capabilities", true);
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // Release capabilities so upgradeHomeArtwork starts a foreground load(home, ...), and hold that artwork read.
        const artworkHold = tv.fake.hold("/home/sections", true);
        const homeBefore = homeReads(tv);
        capHold.release();
        await tv.eventually(async () => homeReads(tv) >= homeBefore + 1 && tv.fake.heldReplies === 1, "artwork upgrade read held");

        // Trigger 4001 whose replacement returns 403; release the older artwork 200 afterward.
        catalog.failNext("/home/sections", problem(403, "forbidden", "Profile access denied"));
        events.scriptTicket(problem(403, "forbidden", "Profile access denied"));
        await events.close(tv, 4001, "access_changed", 0);
        await tv.eventually(async () => await tv.page.locator('[data-view="home:failed"]').count() === 1, "403 error screen rendered");

        artworkHold.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0 && tv.pendingReplies === 0, "stale artwork response drained");
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-view="home:failed"] [data-focus="retry"]').count(), 1, "403 error screen and Try Again survive stale artwork 200");
        assert.equal(await tv.page.locator(".home-loading").count(), 0, "no spinner regression");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

for (const [status, code] of [[403, "forbidden"], [404, "not_found"]] as const) test(`${status} refusal received while Card Actions is open is preserved and applied on dismissal even if later reads return 500`, async t => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // Start a quiet refresh that will be refused while Card Actions is open.
        catalog.failNext("/home/sections", problem(status, code, "Profile access denied"));
        const refusals = await trackReplyBodies(tv, "/home/sections", status);
        const heldRefusal = tv.fake.hold("/home/sections", true);
        const libraries = tv.fake.hold("/user/libraries", true);
        t.after(libraries.release);
        events.scriptTicket(problem(404, "not_found", "Events disabled"));
        await events.close(tv, 4001, "access_changed", 0);
        await tv.eventually(async () => tv.fake.heldReplies === 2, "Home and libraries held in flight");

        const card = tv.page.locator('[data-section="resume/opaque"] [data-focus="movie:m0001"]');
        await card.focus();
        await tv.down(ENTER);
        await tv.jump(SELECT_HOLD_MS);
        await tv.up(ENTER);
        await tv.page.getByRole("menu").waitFor();

        // Release the refusal while the menu is open, and make any subsequent Home read return 500.
        catalog.failNext("/home/sections", problem(500, "internal", "Follow-up 500"));
        heldRefusal.release();
        await tv.eventually(async () => await refusals() === 1 && tv.fake.heldReplies === 1 && tv.pendingReplies === 1, "refusal read before libraries while menu open");
        assert.equal(await tv.page.getByRole("menu").count(), 1, "Card Actions stays open until viewer dismisses it");

        await tv.remote(BACK);
        await tv.eventually(async () => await tv.page.getByRole("menu").count() === 0, "Card Actions closed");
        await afterPaint(tv);

        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 1, "preserved refusal rendered immediately on dismissal");
        libraries.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0 && tv.pendingReplies === 0, "late libraries settled");
        assert.equal(await tv.page.locator('[data-focus="episode:s1e12"]').count(), 0, "stale cards cleared");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});

test("deferred 403 under Card Actions still flushes a queued reconnect catch-up so recovered access loads on dismissal", async () => {
    const tv = await openTv(browser, { app: "browse" });
    const catalog = new FakeHome();
    const events = new FakeEventsServer();
    try {
        await signInBrowse(tv, catalog, events);
        await settleInitialSubscribe(tv, events);

        // 4001 starts a replacement refresh that returns 403 while Card Actions is open, and reconnects on socket #1.
        catalog.failNext("/home/sections", problem(403, "forbidden", "Temporary denial"));
        const held403 = tv.fake.hold("/home/sections", true);
        await events.close(tv, 4001, "access_changed", 0);
        await tv.eventually(async () => tv.fake.heldReplies === 1, "403 quiet refresh held in flight");

        const card = tv.page.locator('[data-section="resume/opaque"] [data-focus="movie:m0001"]');
        await card.focus();
        await tv.down(ENTER);
        await tv.jump(SELECT_HOLD_MS);
        await tv.up(ENTER);
        await tv.page.getByRole("menu").waitFor();

        // Release the 403, then accept reconnect subscribe while the menu is still open so catch-up is queued.
        held403.release();
        await tv.eventually(async () => tv.fake.heldReplies === 0 && tv.pendingReplies === 0, "403 settled while menu open");
        await events.acceptSubscribe(tv, 1);

        // Dismissing Card Actions applies the refusal and flushes the queued catch-up, recovering Home rows.
        const readsBeforeDismiss = homeReads(tv);
        await tv.remote(BACK);
        await tv.eventually(
            async () => homeReads(tv) >= readsBeforeDismiss + 1 && await tv.page.locator('[data-view="home"] [data-section]').count() > 0 && tv.pendingReplies === 0,
            "queued catch-up flushed after refusal and recovered Home",
        );
        assert.equal(await tv.page.locator('[data-view="home:failed"]').count(), 0, "Home recovered from deferred 403");
        assert.deepEqual(tv.console, []);
    } finally {
        await tv.page.context().close();
    }
});
