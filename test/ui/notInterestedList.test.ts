import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { problem, type Reply } from "../native/support/fakeSilo.ts";
import { card, hold, rows, runTv, startHome } from "./support/notInterestedFake.ts";
import { afterPaint, suiteBrowser, readLive, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

const capability = "/capabilities/not-interested";
const offered = { status: 200, body: { revision: "r1", state: "available", allowed: true } };
const entry = (tv: Tv) => tv.page.locator('.settings-pane [data-focus="not-interested"]');
const reads = (tv: Tv) => tv.fake.requests.filter(r => r.method === "GET" && r.path.startsWith("/not-interested?"));

async function general(tv: Tv): Promise<void> {
    await tv.page.locator('[data-focus="profiles"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="settings"]').click();
    await tv.page.locator(".settings-pane").waitFor();
}

test("General waits for support, hides a refused or unsupported list and retries a failed probe on a later visit", () => runTv(browser, async tv => {
    await startHome(tv);
    tv.fake.script(capability,
        { status: 200, body: { state: "unsupported" } },
        { status: 200, body: { ...offered.body, allowed: false } },
        problem(404, "not_found", "old server"), offered,
    );
    const probes = () => tv.fake.requests.filter(r => r.path === capability);
    for (let visit = 1; visit <= 3; visit++) {
        await general(tv);
        await tv.eventually(async () => probes().length === visit && tv.pendingReplies === 0, "capability answered");
        await afterPaint(tv);
        assert.equal(await entry(tv).count(), 0);
        await tv.remote(40);
        assert.equal(await tv.focused(), "appearance");
        await tv.remote(38);
        assert.equal(await tv.focused(), "general");
        assert.equal(probes().length, visit, "moving through the categories asks nothing");
        await tv.remote(10009);
        await tv.page.locator('[data-view="home"]').waitFor();
    }
    const held = tv.fake.hold(capability, true);
    await general(tv);
    await tv.eventually(async () => probes().length === 4, "retry");
    assert.equal(await entry(tv).count(), 0);
    held.release();
    await entry(tv).waitFor();
    assert.equal(await entry(tv).innerText(), "Not Interested");
    assert.equal(await tv.focused(), "general");
    assert.deepEqual(probes().map(r => r.headers["x-profile-id"]), Array(4).fill("p-owner"));
    assert.equal(reads(tv).length, 0);
    await tv.remote(39);
    const count = await tv.page.locator(".settings-pane button").count();
    for (let i = 0; i < count && await tv.focused() !== "not-interested"; i++) await tv.remote(40);
    assert.equal(await tv.focused(), "not-interested");
    assert.equal(await tv.page.locator(".settings-help-text").innerText(), "Titles kept out of your recommendations");
}));

async function openList(tv: Tv, read: (url: URL, profile?: string) => Reply): Promise<void> {
    tv.fake.extraRoutes.push((method, path, headers) => {
        if (method !== "GET") return;
        if (path === capability) return offered;
        if (path.startsWith("/not-interested?")) return read(new URL(path, "https://fake.test"), headers["x-profile-id"]);
        return;
    });
    await general(tv);
    await entry(tv).waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "Settings settled");
    await afterPaint(tv);
    await entry(tv).focus();
    await tv.page.keyboard.press("Enter");
}

const page = (...ids: string[]) => ({
    status: 200,
    body: { items: ids.map(id => ({ content_id: id, title: id, type: id.split(":")[0], year: 2019 })), page: { has_more: false } },
});

test("a list the server does not have shows an error with Retry, not an empty list", () => runTv(browser, async tv => {
    await startHome(tv);
    await openList(tv, () => problem(404, "not_found", "old server"));
    await tv.eventually(async () => await tv.focused() === "go-back", "the Not found page, whose first action is Go Back");
    assert.equal(await list(tv).locator('[data-focus="retry"]').count(), 1);
    assert.equal(await list(tv).locator('[data-focus="empty"]').count(), 0);
}));

test("opening the list shows loading, a safe read error with Retry, then a focused empty state and Back to General", () => runTv(browser, async tv => {
    await startHome(tv);
    const held = tv.fake.hold("/not-interested", true);
    let reply = problem(422, "invalid", "private server detail");
    await openList(tv, () => reply);
    await tv.eventually(async () => reads(tv).length === 1, "initial read");
    assert.equal(await tv.focused(), "loading");
    assert.equal(await list(tv).locator(".settings-blurb").innerText(), "Titles you marked Not interested stay out of your recommendations, and similar titles rank lower. You can still find and play them anywhere else.");
    assert.equal(reads(tv)[0]?.headers["x-profile-id"], "p-owner");
    held.release();
    await tv.eventually(async () => await tv.focused() === "retry", "retry selected");
    assert.doesNotMatch(await tv.page.locator("body").innerText(), /private server detail/);
    reply = page();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "empty", "empty list");
    assert.equal(await list(tv).locator('[data-focus="empty"]').innerText(), "Nothing yet. Choose Not Interested from a movie or show's menu.");
    const background = () => list(tv).evaluate(node => [getComputedStyle(node).backgroundImage, getComputedStyle(node).backgroundColor]);
    assert.match((await background())[0]!, /radial-gradient/);
    assert.equal((await list(tv).locator(".browse-section-title").boundingBox())!.y, 128);
    await tv.page.evaluate(() => { document.documentElement.dataset.performanceMode = ""; });
    assert.deepEqual(await background(), ["none", "rgb(6, 6, 8)"]);
    await tv.page.evaluate(() => { delete document.documentElement.dataset.performanceMode; });
    assert.equal(reads(tv).length, 2);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "not-interested");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "general");
}));

const list = (tv: Tv) => tv.page.locator('[data-view="settings:not-interested"]');
const titles = (tv: Tv) => list(tv).locator(".not-interested-title").allTextContents();
const select = (tv: Tv) => tv.page.keyboard.press("Enter");

test("movies and series stay in mark order, Up and Down keep the column, and Back from Details returns to the selected title", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    const ids = ["movie:m0005", "series:s2", "movie:m0002"];
    for (const id of ids) catalog.marked.add(id);
    await openList(tv, () => page(ids[0]!, "episode:s1e12", ids[1]!, ids[2]!));
    await tv.eventually(async () => await tv.focused() !== "loading", "page settled");
    assert.deepEqual(await titles(tv), ids);
    assert.equal(await tv.focused(), "movie:m0005");
    assert.equal(await list(tv).getByRole("button", { name: /Show in Recommendations/ }).count(), 3);
    await tv.remote(39);
    await tv.remote(40);
    assert.equal(await tv.focused(), "restore:series:s2");
    assert.match(await list(tv).innerText(), /Show in Recommendations/);
    await tv.remote(37);
    assert.match(await list(tv).innerText(), /2019 · Series/);
    await select(tv);
    await tv.page.locator('[data-view="item:series:s2"] [data-focus="more"]').waitFor();
    await tv.remote(10009);
    assert.equal(await tv.focused(), "series:s2");
    await tv.remote(38);
    assert.equal(await tv.focused(), "movie:m0005");
    assert.equal(reads(tv).length, 1);
}));

test("each title has Apple TV's 140px row, with its whole poster inside and 8px to the next", () => runTv(browser, async tv => {
    await startHome(tv);
    await openList(tv, () => page("movie:1", "movie:2", "series:s2"));
    await tv.eventually(async () => await tv.focused() === "movie:1", "first movie");
    // Measure the layout beneath the 120 ms focus scale. Keep focus on the first title.
    const rows = await readLive(tv, () => Array.from(document.querySelectorAll<HTMLElement>(".not-interested-row")).map(row => {
        const buttons = Array.from(row.querySelectorAll("button"));
        const title = buttons[0]!;
        const art = title.querySelector<HTMLElement>(".browse-art")!;
        const box = row.getBoundingClientRect();
        return { top: box.top, lefts: buttons.map(button => box.left + button.offsetLeft - row.offsetLeft),
            heights: buttons.map(button => button.offsetHeight), poster: [art.offsetTop, title.offsetHeight - art.offsetTop - art.offsetHeight] };
    }), null, value => value.length === 3, "three rows");
    assert.deepEqual(rows.map(row => row.lefts), Array(3).fill([186, 1286]), "the columns start where the Apple TV capture has them");
    assert.equal(await list(tv).locator("h1").evaluate(node => node.getBoundingClientRect().top), 128);
    assert.deepEqual(rows.map(row => row.heights), Array(3).fill([140, 140]));
    assert.deepEqual(rows.map(row => row.poster), Array(3).fill([16, 16]));
    assert.deepEqual([rows[1]!.top - rows[0]!.top, rows[2]!.top - rows[1]!.top], [148, 148]);
}));

test("restore waits for one confirmation and follows the replacement, preceding and final rows back to Home", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    for (const id of ["movie:m0005", "series:s2", "movie:m0002"]) catalog.marked.add(id);
    await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
    await card(tv, "recently_added", "movie:m0005").waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "marked Home");
    await hold(tv, "recently_added", "movie:m0005");
    assert.equal((await rows(tv)).at(-1), "Show in Recommendations");
    await tv.remote(10009);
    await openList(tv, () => page(...catalog.marked));
    await tv.eventually(async () => await tv.focused() === "movie:m0005", "first row");
    await tv.remote(39);
    await tv.remote(40);
    const answer = tv.fake.hold("/not-interested/series%3As2", true);
    await select(tv);
    await select(tv);
    await afterPaint(tv);
    assert.deepEqual(catalog.marks, ["DELETE /not-interested/series%3As2"]);
    assert.equal(await tv.focused(), "restore:series:s2");
    assert.equal((await titles(tv)).length, 3);
    answer.release();
    await tv.eventually(async () => await tv.focused() === "restore:movie:m0002", "next restore");
    assert.deepEqual(await titles(tv), ["movie:m0005", "movie:m0002"]);
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "restore:movie:m0005", "preceding restore");
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "empty", "empty list");
    assert.equal(catalog.marks.length, 3);
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.remote(10009);
    await tv.page.locator('[data-view="home"]').waitFor();
    await hold(tv, "recently_added", "movie:m0005");
    assert.equal((await rows(tv)).at(-1), "Not Interested");
}));

test("a failed clear keeps the row, names the failure and never repeats the write without a new press", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    catalog.marked.add("movie:m0005");
    catalog.markFailure = problem(401, "unauthorized", "private error");
    await openList(tv, () => page(...catalog.marked));
    await tv.eventually(async () => await tv.focused() === "movie:m0005", "movie");
    await tv.remote(39);
    await select(tv);
    await list(tv).getByRole("alert").waitFor();
    await tv.eventually(async () => catalog.marks.length > 0 && tv.pendingReplies === 0, "rejection");
    await afterPaint(tv);
    await tv.jump(5000);
    assert.deepEqual(catalog.marks, ["DELETE /not-interested/movie%3Am0005"]);
    assert.deepEqual(await titles(tv), ["movie:m0005"]);
    assert.equal(await tv.focused(), "restore:movie:m0005");
    assert.match(await list(tv).innerText(), /The item could not be updated/);
    assert.doesNotMatch(await list(tv).innerText(), /private error/);
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "empty", "explicit second attempt");
    assert.equal(catalog.marks.length, 2);
}));

test("a clear from Details updates the covered list without taking focus away from Details", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    for (const id of ["movie:m0005", "movie:m0002", "series:s2"]) catalog.marked.add(id);
    await openList(tv, () => page(...catalog.marked));
    await tv.eventually(async () => await tv.focused() === "movie:m0005", "first row");
    await tv.remote(40);
    await select(tv);
    await tv.page.locator('[data-view="item:movie:m0002"] [data-focus="more"]').click();
    await tv.page.locator('.details-more-popover [data-focus="not-interested"]').click();
    await tv.eventually(async () => catalog.marks.length === 1 && tv.pendingReplies === 0, "cleared in Details");
    await afterPaint(tv);
    assert.deepEqual(catalog.marks, ["DELETE /not-interested/movie%3Am0002"]);
    assert.equal(await tv.focused(), "more");
    await tv.remote(10009);
    assert.deepEqual(await titles(tv), ["movie:m0005", "series:s2"]);
    assert.equal(await tv.focused(), "series:s2");
}));

test("a refused clear from Details still explains the failure when Back beats the answer", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    catalog.marked.add("movie:m0002");
    catalog.markFailure = problem(422, "invalid", "private error");
    await openList(tv, () => page(...catalog.marked));
    await tv.eventually(async () => await tv.focused() === "movie:m0002", "first movie");
    await select(tv);
    await tv.page.locator('[data-view="item:movie:m0002"] [data-focus="more"]').click();
    const answer = tv.fake.hold("/not-interested/movie%3Am0002", true);
    await tv.page.locator('.details-more-popover [data-focus="not-interested"]').click();
    await tv.eventually(async () => catalog.marks.length === 1, "clear started");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "movie:m0002");
    answer.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "refused after Back");
    await afterPaint(tv);
    assert.match(await list(tv).innerText(), /The item could not be updated/);
    assert.equal(await tv.focused(), "movie:m0002");
    assert.deepEqual(catalog.marks, ["DELETE /not-interested/movie%3Am0002"]);
}));

test("approaching the end appends one opaque page, keeping focus and a concurrent restore", () => runTv(browser, async tv => {
    const catalog = await startHome(tv);
    const first = Array.from({ length: 24 }, (_, index) => `movie:m${String(index + 1).padStart(4, "0")}`);
    const cursor = "next+/=";
    await openList(tv, url => url.searchParams.has("cursor") ? page("movie:m0024", "series:s2") : {
        status: 200, body: { ...page(...first).body, page: { has_more: true, next_cursor: cursor } },
    });
    await tv.eventually(async () => await tv.focused() === first[0], "first movie");
    assert.deepEqual(await titles(tv), first);
    await tv.remote(39);
    for (let i = 0; i < 10; i++) await tv.remote(40);
    assert.equal(reads(tv).length, 1, "no eager second page");
    const held = tv.fake.hold("/not-interested", true);
    for (let i = 10; i < 23; i++) await tv.remote(40);
    await afterPaint(tv);
    assert.deepEqual(reads(tv).map(r => r.path), ["/not-interested?limit=24&image_size=small", "/not-interested?limit=24&cursor=next%2B%2F%3D&image_size=small"]);
    assert.equal(await tv.focused(), "restore:movie:m0024");
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "restore:movie:m0023", "previous row while waiting for page two");
    held.release();
    await tv.eventually(async () => (await titles(tv)).includes("series:s2"), "second page");
    assert.deepEqual(await titles(tv), [...first.slice(0, -1), "series:s2"]);
    assert.equal(await tv.focused(), "restore:movie:m0023");
    await tv.remote(40);
    assert.equal(await tv.focused(), "restore:series:s2");
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "restore:movie:m0023", "last-page restore");
    assert.deepEqual(catalog.marks, ["DELETE /not-interested/movie%3Am0024", "DELETE /not-interested/series%3As2"]);
    assert.equal(reads(tv).length, 2);
}));

test("a failed later page keeps existing titles and offers a retry at the end", () => runTv(browser, async tv => {
    await startHome(tv);
    let next = problem(422, "invalid", "private server detail");
    const ids = ["movie:1", "movie:2", "movie:3", "movie:4", "movie:5", "series:s2"];
    await openList(tv, url => url.searchParams.has("cursor") ? next : {
        status: 200, body: { ...page(...ids).body, page: { has_more: true, next_cursor: "two" } },
    });
    await tv.eventually(async () => await tv.focused() === "movie:1", "first movie");
    for (let i = 1; i < ids.length; i++) await tv.remote(40);
    await tv.eventually(async () => reads(tv).length === 2 && tv.pendingReplies === 0, "failed continuation");
    await afterPaint(tv);
    assert.deepEqual(await titles(tv), ids);
    assert.equal(await tv.focused(), "series:s2");
    await tv.remote(40);
    assert.equal(await tv.focused(), "retry");
    next = page("movie:7");
    await select(tv);
    await tv.eventually(async () => (await titles(tv)).length === 7, "retried page");
    assert.deepEqual(await titles(tv), [...ids, "movie:7"]);
    assert.equal(await tv.focused(), "movie:7");
    assert.equal(reads(tv).length, 3);
}));

test("Retry reads the list again when the refresh after playback fails", () => runTv(browser, async tv => {
    await startHome(tv);
    let answer: Reply = page("movie:m0002", "movie:m0005");
    await openList(tv, () => answer);
    await tv.eventually(async () => await tv.focused() === "movie:m0002", "first movie");
    await select(tv);
    await tv.page.locator('[data-view="item:movie:m0002"] [data-focus="play"]').click();
    await tv.page.locator('[data-view="item:movie:m0002"]').waitFor({ state: "hidden" });
    await tv.page.evaluate(() => window.browseHarness.resume());
    await tv.page.locator('[data-view="item:movie:m0002"]').waitFor();
    await tv.eventually(async () => tv.pendingReplies === 0, "Details settled");
    await afterPaint(tv);
    answer = problem(422, "invalid", "private server detail");
    await tv.remote(10009);
    const retry = list(tv).locator('[data-focus="retry"]');
    await retry.waitFor();
    assert.deepEqual(await titles(tv), ["movie:m0002", "movie:m0005"], "the titles stay while the refresh has failed");
    const before = reads(tv).length;
    await retry.focus();
    answer = page("movie:m0005", "movie:m0007");
    await select(tv);
    await tv.eventually(async () => (await titles(tv)).join() === "movie:m0005,movie:m0007", "the list read again from its start");
    assert.equal(reads(tv).length, before + 1);
    assert.equal(await retry.count(), 0);
    assert.ok(["movie:m0005", "movie:m0007"].includes(await tv.focused() ?? ""), `focus lands on a title, not ${await tv.focused()}`);
}));
test("Back and a Profile switch discard pending reads, even when the old server answer arrives last", () => runTv(browser, async tv => {
    await startHome(tv);
    const leaving = tv.fake.hold("/not-interested", true);
    await openList(tv, (_, profile) => profile === "p-kid" ? page("movie:k1") : page("movie:m0002"));
    await tv.eventually(async () => reads(tv).length === 1, "held first visit");
    await tv.remote(10009);
    assert.equal(await tv.focused(), "not-interested");
    const switching = tv.fake.hold("/not-interested", true);
    await select(tv);
    await tv.eventually(async () => reads(tv).length === 2, "held second visit");
    leaving.release();
    await tv.eventually(async () => tv.pendingReplies === 1, "first visit answered");
    await afterPaint(tv);
    assert.equal(await tv.focused(), "loading");
    await tv.page.evaluate(() => window.browseHarness.clearProfile());
    assert.equal(await tv.page.locator(".browse").count(), 0);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.page.locator('[data-view="home"]').waitFor();
    tv.fake.script(capability, offered);
    await general(tv);
    await entry(tv).focus();
    await select(tv);
    await tv.eventually(async () => await tv.focused() === "movie:k1", "new Profile list");
    switching.release();
    await tv.eventually(async () => tv.pendingReplies === 0, "late owner answer");
    await afterPaint(tv);
    assert.deepEqual(await titles(tv), ["movie:k1"]);
    assert.equal(await tv.focused(), "movie:k1");
    assert.deepEqual(reads(tv).map(r => r.headers["x-profile-id"]), ["p-owner", "p-owner", "p-kid"]);
    assert.ok(reads(tv)[2]?.headers["x-profile-token"]?.startsWith("pvt-"));
    assert.deepEqual(tv.fake.requests.filter(r => r.path === capability).map(r => r.headers["x-profile-id"]), ["p-owner", "p-kid"]);
}));
