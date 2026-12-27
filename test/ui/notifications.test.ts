import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { FakeCatalog } from "../native/support/fakeCatalog.ts";
import { problem, type Reply } from "../native/support/fakeSilo.ts";
import { afterPaint, jumpUntil, suiteBrowser, openTv, pauseTvClock, trackReplyBodies, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const list = "/notifications?limit=24&status=all";
const cutoff = "snapshot/opaque+=";
const cursor = "next/opaque+=";
const more = list + "&cursor=" + encodeURIComponent(cursor);
const key = (tv: Tv, id: string) => tv.page.locator(`[data-focus="${id}"]`).last();
const id = (n: number) => "01JE60NVY00000000000" + String(n).padStart(6, "0");
function row(n: number, type: string, extra: Record<string, unknown> = {}) {
    return { id: id(n), type, profile_id: "p-owner", created_at: "2026-01-02T03:00:00Z", read_at: null, ...extra };
}
function page(items: ReturnType<typeof row>[], next?: string): Reply {
    return { status: 200, body: { items, read_cutoff: cutoff, page: { has_more: next !== undefined, next_cursor: next } } };
}
const count = (n: number): Reply => ({ status: 200, body: { count: n } });
function journey(name: string, run: (tv: Tv) => Promise<void>, enabled = true): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "browse" });
        try {
            tv.fake.catalog = new FakeCatalog();
            let unread = 3;
            tv.fake.extraRoutes.push((_method, path, headers) => {
                if (path === "/notifications/capabilities") return { status: 200, body: { in_app: { enabled: enabled && headers["x-profile-id"] === "p-owner" } } };
                if (path === "/notifications/unread-count") return count(unread);
                if (path === "/notifications/read-all") { unread = 0; return { status: 204 }; }
                if (path.startsWith("/notifications/") && path.endsWith("/read")) return { status: 204 };
                return undefined;
            });
            await tv.page.evaluate(() => window.browseHarness.connect());
            await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
            tv.fake.approve([...tv.fake.devices.keys()][0]!);
            await tv.jump(5000);
            await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "sign in");
            await tv.page.evaluate(async () => {
                await window.browseHarness.selectProfile("p-owner");
                window.browseHarness.mount();
            });
            await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
            await key(tv, "profiles").click();
            await run(tv);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}
async function enter(tv: Tv, reply: Reply): Promise<void> {
    tv.fake.script(list, reply);
    await key(tv, "notifications").click();
    await tv.page.locator('[data-view="notifications"]').waitFor();
}

journey("disabled capability leaves Skyline tabs and profile menu without Notifications; no inbox reads", async tv => {
    await key(tv, "settings").waitFor();
    await tv.eventually(async () => tv.fake.paths().includes("GET /notifications/capabilities"), "capability read");
    await afterPaint(tv);
    assert.equal(await key(tv, "notifications").count(), 0);
    assert.deepEqual(tv.fake.paths().filter(path => path.includes("/notifications")), ["GET /notifications/capabilities"]);
}, false);

journey("losing notification access on foreground closes the open inbox and returns to Home", async tv => {
    await enter(tv, page([row(1, "request.fulfilled")]));
    await key(tv, id(1)).waitFor();
    tv.fake.script("/notifications/capabilities", { status: 200, body: { in_app: { enabled: false } } });
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.page.locator('[data-view="home"] .browse-card').first().waitFor();
    await key(tv, "profiles").click();
    await key(tv, "settings").waitFor();
    assert.equal(await key(tv, "notifications").count(), 0);
});

journey("profile badge refreshes on entry and foreground; rich and fallback rows, mark all and exact Back focus", async tv => {
    const menu = key(tv, "notifications");
    await tv.eventually(async () => (await menu.textContent()) === "Notifications3", "initial count");
    assert.equal(await tv.page.locator('.browse-nav [data-focus="notifications"]').count(), 0);
    tv.fake.script("/notifications/unread-count", count(4));
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.eventually(async () => (await menu.textContent()) === "Notifications4", "foreground count");
    const rows = [
        row(1, "episode.available", { series_title: "Harbor Lights", episode_title: "Pilot", season_number: 1, episode_number: 2, poster_url: "/art/poster" }),
        row(2, "request.fulfilled", { poster_url: "/ignored" }), row(3, "webhook.auto_disabled"), row(4, "new.future"),
        row(5, "episode.available", { series_title: "Preview", poster_thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI" }),
    ];
    await enter(tv, page(rows));
    assert.equal(tv.fake.paths().filter(p => p === "GET /notifications/unread-count").length, 3);
    assert.equal(await tv.focused(), "mark-all");
    assert.match(await key(tv, id(1)).innerText(), /Harbor Lights/);
    assert.match(await key(tv, id(1)).innerText(), /S1E2 • Pilot/);
    assert.match(await key(tv, id(1)).locator("img").getAttribute("src") ?? "", /^https?:\/\/[^/]+\/art\/poster$/);
    assert.ok((await key(tv, id(1)).locator(".inbox-time").innerText()).length);
    assert.equal(await key(tv, id(5)).locator("canvas").count(), 1);
    for (const [index, title] of ["Request fulfilled", "Webhook disabled", "Notification"].entries()) {
        assert.match(await key(tv, id(index + 2)).innerText(), new RegExp(title));
        assert.equal(await key(tv, id(index + 2)).locator(".inbox-poster").count(), 0);
    }
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === id(1), "first row takes the vanished action's focus");
    assert.equal(await key(tv, "mark-all").count(), 0);
    assert.equal(await tv.page.locator('.inbox-row[data-unread="true"]').count(), 0);
    const writes = tv.fake.requests.filter(r => r.path === "/notifications/read-all");
    assert.deepEqual(writes.map(r => [r.method, r.body, r.headers["x-profile-id"]]), [["POST", { through: cutoff }, "p-owner"]]);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "notifications");
    assert.equal(await menu.textContent(), "Notifications");
});

journey("single read rolls back after navigation and after a non-navigable notice; Library and Details return to their exact rows", async tv => {
    await enter(tv, page([
        row(1, "episode.available", { series_id: "series:s1", episode_id: "episode:s1e11", series_title: "Harbor Lights" }),
        row(2, "request.fulfilled", { library_id: "12" }), row(3, "future"), row(4, "episode.available", { episode_id: "episode:s1e11" }),
    ]));
    const path = "/notifications/" + id(3) + "/read";
    tv.fake.script(path, problem(422, "write_refused", "Read refused"));
    const held = tv.fake.hold(path);
    await key(tv, id(3)).click();
    assert.equal(await key(tv, id(3)).getAttribute("data-unread"), "false");
    held.release();
    await tv.eventually(async () => await key(tv, id(3)).getAttribute("data-unread") === "true", "unread rollback");
    assert.match(await tv.page.getByRole("alert").innerText(), /Something went wrong while talking to the server\./);
    await tv.remote(10009);
    assert.equal(await key(tv, "notifications").textContent(), "Notifications3");
    await enter(tv, page([row(1, "episode.available", { series_id: "series:s1", episode_id: "episode:s1e11" }), row(2, "request.fulfilled", { library_id: "12" }), row(4, "episode.available", { episode_id: "episode:s1e11" })]));
    const seriesWrite = "/notifications/" + id(1) + "/read";
    tv.fake.script(seriesWrite, problem(422, "write_refused", "Read refused"));
    const delayed = tv.fake.hold(seriesWrite);
    await key(tv, id(1)).click();
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    delayed.release();
    await tv.remote(10009);
    await tv.eventually(async () => await key(tv, id(1)).getAttribute("data-unread") === "true", "covered inbox rollback");
    assert.equal(await tv.focused(), id(1));
    await key(tv, id(2)).click();
    await tv.page.locator('[data-view^="library:12"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), id(2));
    assert.equal(await key(tv, id(2)).getAttribute("data-unread"), "false");
    await key(tv, id(4)).click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path.includes("/catalog/items/episode%3As1e11")), "episode-only destination");
    assert.deepEqual(tv.fake.requests.filter(r => r.path === path).map(r => [r.method, r.body]), [["POST", {}]]);
    assert.equal(tv.fake.requests.some(r => r.method === "POST" && r.path === "/notifications/" + id(2) + "/read"), true, "library row persisted read");
    assert.equal(tv.fake.requests.some(r => r.method === "POST" && r.path === "/notifications/" + id(4) + "/read"), true, "episode row persisted read");
});

journey("reaching the last rows requests the opaque cursor once; Retry preserves rows and the first cutoff", async tv => {
    const rows = Array.from({ length: 24 }, (_, i) => row(i + 1, "request.fulfilled"));
    const menu = key(tv, "notifications");
    await tv.eventually(async () => (await menu.textContent()) === "Notifications3", "initial count");
    const entry = tv.fake.hold("/notifications/unread-count");
    const counts = await trackReplyBodies(tv, "/notifications/unread-count", 200);
    const pageError = tv.fake.hold(more);
    tv.fake.script(more, problem(422, "invalid_request", "Page unavailable"), { status: 200, body: { items: [row(25, "next.type")], read_cutoff: "later-page", page: { has_more: false } } });
    await enter(tv, page(rows, cursor));
    await tv.eventually(async () => tv.fake.heldReplies === 1, "entry count held");
    assert.equal(tv.fake.paths().includes("GET " + more), false);
    await tv.page.emulateMedia({ reducedMotion: "no-preference" });
    await pauseTvClock(tv);
    for (let i = 0; i < rows.length; i++) await tv.remote(40);
    assert.equal(await tv.focused(), id(24));
    const last = key(tv, id(24));
    const start = await last.boundingBox();
    await tv.page.clock.runFor(48);
    const moving = await last.boundingBox();
    assert.ok(start && moving && moving.y < start.y && moving.y > 1080, "row 24 is moving toward the screen");
    assert.equal(tv.fake.paths().includes("GET " + more), false);
    entry.release();
    await tv.eventually(async () => await counts() === 1, "entry count read during scroll");
    const assertLastVisible = async (after: string, ms = 240) => {
        await tv.page.clock.runFor(ms);
        assert.equal(await tv.focused(), id(24));
        const box = await last.boundingBox();
        assert.ok(box && box.y >= 0 && box.y + box.height <= 1080, `row 24 visible after ${after}: ${JSON.stringify(box)}`);
        return box.y;
    };
    // At 48 + 176 ms the original 200 ms scroll has finished, but a restarted one has not.
    const settled = await assertLastVisible("badge refresh", 176);
    await tv.eventually(async () => tv.fake.heldReplies === 1, "cursor request held");
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.eventually(async () => await counts() === 2, "foreground count read after scroll");
    assert.equal(await assertLastVisible("foreground count"), settled);
    assert.equal(tv.fake.paths().filter(p => p === "GET " + list).length, 1);
    pageError.release();
    await key(tv, "retry").waitFor();
    await assertLastVisible("page error");
    await tv.page.clock.resume();
    assert.equal(await tv.page.locator(".inbox-row").count(), 24);
    assert.equal(tv.fake.paths().filter(p => p === "GET " + more).length, 1);
    await key(tv, "retry").click();
    await key(tv, id(25)).waitFor();
    assert.equal(await tv.page.locator(".inbox-row").count(), 25);
    assert.equal(await tv.focused(), id(25));
    await key(tv, "mark-all").click();
    await tv.eventually(async () => tv.fake.paths().includes("POST /notifications/read-all"), "bulk mark");
    assert.deepEqual(tv.fake.requests.find(r => r.path === "/notifications/read-all")?.body, { through: cutoff });
});

journey("initial loading, server error, offline Retry and empty inbox are navigable", async tv => {
    tv.fake.script(list, problem(422, "invalid_request", "Inbox unavailable"));
    const held = tv.fake.hold(list);
    await key(tv, "notifications").click();
    await tv.page.locator('[data-view="notifications:loading"]').waitFor();
    held.release();
    await tv.page.locator('[data-view="notifications:failed"]').waitFor();
    assert.equal(await tv.focused(), "retry");
    await tv.page.route("**/api/v2/notifications?**", route => route.abort("internetdisconnected"));
    await tv.page.keyboard.press("Enter");
    await jumpUntil(tv, 1000, () => tv.page.getByText("Can't reach the server. Check your connection and try again.").isVisible(), "offline state");
    await tv.page.unroute("**/api/v2/notifications?**");
    tv.fake.script(list, page([]));
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("No notifications", { exact: true }).waitFor();
    assert.equal(await tv.focused(), "back");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "notifications");
});

journey("Back and a profile switch discard held inbox responses and the previous profile's badge", async tv => {
    for (const switchProfile of [false, true]) {
        tv.fake.script(list, page([row(1, "episode.available", { series_title: "Private show" })]));
        const held = tv.fake.hold(list, true);
        await key(tv, "notifications").click();
        await tv.page.locator('[data-view="notifications:loading"]').waitFor();
        await tv.eventually(async () => tv.fake.heldReplies > 0, "inbox read held");
        if (switchProfile) {
            assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
            await tv.page.evaluate(() => window.browseHarness.mount());
            await tv.page.locator('[data-view="home"]').waitFor();
            await key(tv, "profiles").click();
        } else await tv.remote(10009);
        held.release();
        await afterPaint(tv);
        assert.equal(await tv.page.getByText("Private show").count(), 0);
        assert.equal(await key(tv, "notifications").isVisible(), !switchProfile);
    }
    assert.equal(tv.fake.requests.filter(r => r.path === "/notifications/unread-count" && r.headers["x-profile-id"] === "p-kid").length, 0);
});

journey("a late open count cannot resurrect the bulk action; a refused bulk write stays retryable", async tv => {
    const held = tv.fake.hold("/notifications/unread-count", true);
    tv.fake.script("/notifications/unread-count", count(99), count(0));
    tv.fake.script("/notifications/read-all", problem(422, "write_refused", "Read refused"), { status: 204 });
    await enter(tv, page([row(1, "future")]));
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("Something went wrong while talking to the server.", { exact: true }).waitFor();
    assert.equal(await tv.focused(), "mark-all");
    assert.equal(await key(tv, id(1)).getAttribute("data-unread"), "true");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === id(1), "bulk retry succeeded");
    held.release();
    await afterPaint(tv);
    assert.equal(await key(tv, "mark-all").count(), 0);
    await tv.remote(10009);
    assert.equal(await key(tv, "notifications").textContent(), "Notifications");
});

journey("sign-out disposes a pending write before its late failure can render", async tv => {
    await enter(tv, page([row(1, "future")]));
    const path = "/notifications/" + id(1) + "/read";
    const held = tv.fake.hold(path, true);
    tv.fake.script(path, problem(422, "write_refused", "Old profile failure"));
    await key(tv, id(1)).click();
    await tv.eventually(async () => tv.fake.heldReplies > 0, "read write awaiting reply");
    await tv.page.evaluate(() => window.browseHarness.logout());
    held.release();
    await afterPaint(tv);
    assert.equal(await tv.page.locator(".browse").count(), 0);
    assert.equal(await tv.page.getByText("Old profile failure").count(), 0);
});

journey("post-cutoff arrivals after Mark all read refresh the badge and inbox with a new cutoff", async tv => {
    const newCutoff = "snapshot-v2";
    await enter(tv, page([row(1, "request.fulfilled")]));
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(list, { status: 200, body: { items: [row(9, "episode.available", { series_title: "Arrived Late" }), { ...row(1, "request.fulfilled"), read_at: "2026-01-02T03:05:00Z" }], read_cutoff: newCutoff, page: { has_more: false } } });
    await tv.page.keyboard.press("Enter");
    await tv.page.getByText("Arrived Late", { exact: true }).waitFor();
    assert.equal(await key(tv, "mark-all").count(), 1);
    await tv.remote(10009);
    assert.equal(await key(tv, "notifications").textContent(), "Notifications1");
});

journey("selecting an unread row while Mark all read is in flight sends single-read if the bulk write fails", async tv => {
    await enter(tv, page([row(1, "episode.available", { series_id: "series:s1", series_title: "Harbor Lights" })]));
    const bulkPath = "/notifications/read-all";
    const singlePath = "/notifications/" + id(1) + "/read";
    tv.fake.script(bulkPath, problem(422, "write_refused", "Bulk refused"));
    const heldBulk = tv.fake.hold(bulkPath);
    await key(tv, "mark-all").click();
    await key(tv, id(1)).click();
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    heldBulk.release();
    await tv.eventually(async () => tv.fake.paths().includes("POST " + singlePath), "queued single read runs after bulk failure");
    await tv.remote(10009);
    assert.equal(await key(tv, id(1)).getAttribute("data-unread"), "false");
});

journey("post-bulk reload Retry retries the first page, navigation resumes an aborted reload, and continuation never restores a spent cutoff", async tv => {
    const newCutoff = "snapshot-v3";
    // S4: Failed post-bulk reload on a one-page inbox makes Retry reload page 1.
    await enter(tv, page([row(1, "episode.available", { series_id: "series:s1", series_title: "Harbor Lights" })]));
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(
        list,
        problem(500, "internal_error", "Reload failed"),
        { status: 200, body: { items: [row(8, "episode.available", { series_id: "series:s1", series_title: "After Retry" })], read_cutoff: newCutoff, page: { has_more: false } } },
    );
    await key(tv, "mark-all").click();
    await key(tv, "retry").waitFor();
    await key(tv, "retry").click();
    await tv.page.getByText("After Retry", { exact: true }).waitFor();
    assert.equal(await key(tv, "mark-all").count(), 1);

    // S5: Navigating to a row while post-bulk reload is in flight resumes the reload on Back.
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(
        list,
        { status: 200, body: { items: [row(9, "episode.available", { series_title: "Fresh After Return" })], read_cutoff: "snapshot-v4", page: { has_more: false } } },
        { status: 200, body: { items: [row(9, "episode.available", { series_title: "Fresh After Return" })], read_cutoff: "snapshot-v4", page: { has_more: false } } },
    );
    const heldReload = tv.fake.hold(list);
    await key(tv, "mark-all").click();
    await tv.eventually(async () => tv.fake.heldReplies > 0, "post-bulk reload held");
    await key(tv, id(8)).click();
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    // Navigating away covers the inbox and aborts the held reload; Back must resume it.
    await tv.remote(10009);
    await tv.page.getByText("Fresh After Return", { exact: true }).waitFor();
    heldReload.release();

    // S1: A continuation response captured before Mark all read never restores the spent cutoff, even if a later foreground refresh fails.
    await tv.remote(10009);
    const rows24 = Array.from({ length: 24 }, (_, i) => row(i + 1, "request.fulfilled"));
    await enter(tv, page(rows24, cursor));
    tv.fake.script(more, { status: 200, body: { items: [row(25, "request.fulfilled")], read_cutoff: cutoff, page: { has_more: false } } });
    const heldPage2 = tv.fake.hold(more);
    for (let i = 0; i < rows24.length; i++) await tv.remote(40);
    await tv.eventually(async () => tv.fake.heldReplies > 0, "page 2 held");
    tv.fake.script("/notifications/unread-count", count(0));
    await key(tv, "mark-all").click();
    await tv.eventually(async () => await key(tv, "mark-all").count() === 0, "bulk cleared cutoff");
    heldPage2.release();
    await key(tv, id(25)).waitFor();
    assert.equal(await key(tv, "mark-all").count(), 0, "continuation cannot restore spent cutoff");
});

journey("overlapping foreground refresh coalesces with post-bulk count and a later positive count reloads a spent-cutoff inbox", async tv => {
    const countRequests = () => tv.fake.requests.filter(r => r.path === "/notifications/unread-count").length;
    const capabilityReads = await trackReplyBodies(tv, "/notifications/capabilities", 200);
    const checkForegroundOverlap = async () => {
        const countRequestsBefore = countRequests();
        const capsBefore = tv.fake.requests.filter(r => r.path === "/notifications/capabilities").length;
        const readsBefore = await capabilityReads();
        await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/notifications/capabilities").length > capsBefore, "foreground probe reached capabilities");
        await tv.eventually(async () => await capabilityReads() > readsBefore, "foreground probe read capabilities");
        await afterPaint(tv);
        assert.equal(countRequests(), countRequestsBefore, "overlapping foreground refresh coalesces");
        return countRequestsBefore;
    };

    // S6: Foreground visibilitychange while post-bulk count is in flight coalesces instead of starting a competing request.
    await enter(tv, page([row(1, "request.fulfilled")]));
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(list, { status: 200, body: { items: [row(11, "episode.available", { series_title: "Coalesced Arrival" })], read_cutoff: "snapshot-v5", page: { has_more: false } } });
    const heldCount = tv.fake.hold("/notifications/unread-count", true);
    await key(tv, "mark-all").click();
    await tv.eventually(async () => tv.fake.heldReplies > 0, "post-bulk count held");
    const countBeforeArrival = await checkForegroundOverlap();
    heldCount.release();
    await tv.page.getByText("Coalesced Arrival", { exact: true }).waitFor();
    assert.equal(countRequests(), countBeforeArrival, "the refreshed inbox used the shared count");
    assert.equal(await key(tv, "mark-all").count(), 1);

    // S7: After post-bulk count returns 0, a later positive foreground count reloads the spent-cutoff inbox with a fresh cutoff.
    tv.fake.script("/notifications/unread-count", count(0), count(1));
    tv.fake.script(list, { status: 200, body: { items: [row(12, "episode.available", { series_title: "Later Foreground Arrival" })], read_cutoff: "snapshot-v6", page: { has_more: false } } });
    const countBeforeS7 = countRequests();
    const countReads = await trackReplyBodies(tv, "/notifications/unread-count", 200);
    await key(tv, "mark-all").click();
    await tv.eventually(async () => await key(tv, "mark-all").count() === 0 && await countReads() === 1, "post-bulk zero count completed");
    await afterPaint(tv);
    assert.equal(countRequests(), countBeforeS7 + 1, "one post-bulk count");
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.page.getByText("Later Foreground Arrival", { exact: true }).waitFor();
    assert.equal(countRequests(), countBeforeS7 + 2, "later foreground refresh requests one new count");
    assert.equal(await key(tv, "mark-all").count(), 1);

    // S8: Pressing Back while a shared post-bulk/foreground count is in flight still updates the profile menu badge.
    tv.fake.script("/notifications/unread-count", count(1));
    const heldAfterBack = tv.fake.hold("/notifications/unread-count", true);
    await key(tv, "mark-all").click();
    await tv.eventually(async () => tv.fake.heldReplies > 0, "second post-bulk count held");
    const countBeforeBack = await checkForegroundOverlap();
    await tv.remote(10009);
    heldAfterBack.release();
    await tv.eventually(async () => (await key(tv, "notifications").textContent()) === "Notifications1", "profile menu badge updates after Back");
    assert.equal(countRequests(), countBeforeBack, "the badge after Back used the shared count");
});

journey("active inbox rejects mismatched profile rows and deduplicates repeated IDs within one page", async tv => {
    tv.fake.script(list, page([{ ...row(1, "episode.available", { series_title: "Foreign Secret" }), profile_id: "p-kid" }]));
    await key(tv, "notifications").click();
    await tv.page.locator('[data-view="notifications:failed"]').waitFor();
    assert.equal(await tv.page.getByText("Foreign Secret").count(), 0);

    tv.fake.script(list, page([row(1, "request.fulfilled"), row(1, "request.fulfilled")]));
    await key(tv, "retry").click();
    await tv.page.locator('[data-view="notifications"]').waitFor();
    assert.equal(await tv.page.locator(".inbox-row").count(), 1, "duplicate IDs within one page collapse to one row");
});

journey("ambiguous write reconciles without rolling back, multi-page foreground refresh preserves focus, and episode notifications preserve season context", async tv => {
    // 1. Ambiguous single-read failure reloads server state instead of prematurely rolling back optimistic read.
    await tv.eventually(async () => (await key(tv, "notifications").textContent()) === "Notifications3", "initial count");
    const countReads = await trackReplyBodies(tv, "/notifications/unread-count", 200);
    await enter(tv, page([row(1, "request.fulfilled"), row(2, "webhook.auto_disabled")], cursor));
    await tv.eventually(async () => await countReads() === 1, "inbox entry count read");
    const listReads = await trackReplyBodies(tv, "/notifications", 200);
    tv.fake.dropNextAnswer(`/notifications/${id(1)}/read`);
    tv.fake.script("/notifications/unread-count", count(2));
    tv.fake.script(list, page([row(1, "request.fulfilled", { read_at: "2026-01-02T03:05:00Z" }), row(2, "webhook.auto_disabled")], cursor));
    await key(tv, id(1)).click();
    await tv.eventually(async () => await key(tv, id(1)).getAttribute("data-unread") === "false"
        && tv.fake.requests.filter(r => r.path === list).length >= 2
        && await listReads() === 1 && await countReads() === 2, "ambiguous read reconciled from server");
    assert.equal(await key(tv, id(1)).getAttribute("data-unread"), "false");

    // 2. Foreground refresh on a multi-page inbox reloads newer deliveries and keeps focus on the surviving row.
    await key(tv, id(2)).focus();
    assert.equal(await tv.focused(), id(2));
    tv.fake.script("/notifications/unread-count", count(4));
    tv.fake.script(list, page([
        row(9, "episode.available", { series_id: "series:s1", episode_id: "episode:s1e22", season_number: 2, episode_number: 2, series_title: "Harbor", episode_title: "Season 2 Finale" }),
        row(1, "request.fulfilled", { read_at: "2026-01-02T03:05:00Z" }),
        row(2, "webhook.auto_disabled"),
    ], cursor));
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.page.getByText("Season 2 Finale", { exact: false }).waitFor();
    assert.equal(await tv.focused(), id(2), "focus stays on surviving row after multi-page foreground refresh");

    // 3. Selecting an episode notification passes season/episode context to series Details.
    await key(tv, id(9)).click();
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    await tv.eventually(
        async () => tv.fake.paths().some(p => p.startsWith("GET /catalog/series/series%3As1/seasons/2/episodes")),
        "series Details opened season 2 for the notified episode",
    );
    await tv.page.locator('[data-focus="episode:s1e22"]').waitFor();

    // 4. Uncertain bulk-write failure reloads and replays queued single reads that are still unread.
    await tv.remote(10009);
    await tv.page.locator('[data-view="notifications"]').waitFor();
    let releaseBulk!: () => void;
    let bulkStarted!: () => void;
    const bulkHeld = new Promise<void>(resolve => { releaseBulk = resolve; });
    const bulkReached = new Promise<void>(resolve => { bulkStarted = resolve; });
    await tv.page.route("**/api/v2/notifications/read-all", async route => {
        bulkStarted();
        await bulkHeld;
        await route.abort("failed");
    }, { times: 1 });
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(list, page([row(1, "request.fulfilled", { read_at: "2026-01-02T03:05:00Z" }), row(2, "webhook.auto_disabled")], cursor));
    await key(tv, "mark-all").click();
    await bulkReached;
    await key(tv, id(2)).click();
    const readPath = `/notifications/${id(2)}/read`;
    const readReplies = await trackReplyBodies(tv, readPath, 204);
    const beforeBulkCount = await countReads();
    const reload = tv.fake.hold(list);
    releaseBulk();
    await tv.eventually(async () => await countReads() === beforeBulkCount + 1, "bulk reconciliation count read before queued write");
    assert.equal(tv.fake.paths().includes(`POST ${readPath}`), false, "queued read waits for the refreshed list");
    reload.release();
    await tv.eventually(
        async () => tv.fake.paths().includes(`POST ${readPath}`) && await key(tv, id(2)).getAttribute("data-unread") === "false" && await readReplies() === 1,
        "queued read replayed after ambiguous bulk failure reload",
    );

    // 5. Starting Mark all read aborts an in-flight snapshot reset so stale reset rows cannot overwrite the bulk result.
    tv.fake.script("/notifications/unread-count", count(5));
    tv.fake.script(list, { status: 200, body: { items: [row(10, "episode.available", { series_title: "Stale Reset Row" })], read_cutoff: "stale-reset", page: { has_more: false } } });
    const heldReset = tv.fake.hold(list, true);
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.eventually(async () => tv.fake.heldReplies > 0, "foreground reset held");
    tv.fake.script("/notifications/unread-count", count(1));
    tv.fake.script(list, { status: 200, body: { items: [row(11, "episode.available", { series_title: "Post-Bulk Authoritative" })], read_cutoff: "fresh-post-bulk", page: { has_more: false } } });
    await key(tv, "mark-all").click();
    heldReset.release();
    await tv.page.getByText("Post-Bulk Authoritative", { exact: true }).waitFor();
    assert.equal(await tv.page.getByText("Stale Reset Row", { exact: true }).count(), 0, "aborted reset cannot overwrite post-bulk state");

    // 6. A foreground probe count dropped during a pending single-read write retains probe provenance on retry and reloads a multi-page inbox.
    await tv.remote(10009);
    await enter(tv, page([row(20, "request.fulfilled"), row(21, "webhook.auto_disabled")], cursor));
    const heldRead = tv.fake.hold(`/notifications/${id(20)}/read`);
    await key(tv, id(20)).click();
    await tv.eventually(async () => tv.fake.heldReplies > 0, "single-read held");
    tv.fake.script("/notifications/unread-count", count(6), count(6));
    tv.fake.script(list, page([row(22, "episode.available", { series_title: "Dropped Probe Arrival" }), row(20, "request.fulfilled", { read_at: "2026-01-02T03:06:00Z" })], cursor));
    const countBeforeDrop = tv.fake.requests.filter(r => r.path === "/notifications/unread-count").length;
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.eventually(async () => tv.fake.requests.filter(r => r.path === "/notifications/unread-count").length > countBeforeDrop, "foreground probe count dropped during write");
    await afterPaint(tv);
    heldRead.release();
    await tv.page.getByText("Dropped Probe Arrival", { exact: true }).waitFor();

    // 7. A count started before a single-read write that lands after the write completes retries once and updates the badge/inbox.
    tv.fake.script("/notifications/unread-count", count(7), count(7));
    tv.fake.script(list, page([row(23, "episode.available", { series_title: "Late Post-Write Arrival" })], cursor));
    const heldLateCount = tv.fake.hold("/notifications/unread-count", true);
    await tv.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tv.eventually(async () => tv.fake.heldReplies > 0, "pre-write count held");
    await key(tv, id(22)).click();
    await tv.eventually(async () => tv.fake.paths().includes(`POST /notifications/${id(22)}/read`), "single-read finished before late count");
    await afterPaint(tv);
    heldLateCount.release();
    await tv.page.getByText("Late Post-Write Arrival", { exact: true }).waitFor();
});
