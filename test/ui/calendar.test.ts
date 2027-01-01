import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser, CDPSession } from "playwright";
import { FakeCalendar } from "../native/support/fakeCalendar.ts";
import { fixture, problem } from "../native/support/fakeSilo.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { HIDDEN_KEY } from "../../src/contracts/v2/settings.ts";
import { suiteBrowser, openTv, type Tv } from "./support/tv.ts";

const browser = suiteBrowser();
const timezoneSessions = new WeakMap<Tv, CDPSession>();
after(async () => { await browser.close(); });

async function start(tv: Tv, catalog = new FakeCalendar(), offerSignOut = false): Promise<FakeCalendar> {
    tv.fake.catalog = catalog;
    const cdp = await tv.page.context().newCDPSession(tv.page);
    timezoneSessions.set(tv, cdp);
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Australia/Melbourne" });
    await tv.page.evaluate(() => window.browseHarness.connect());
    await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
    tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
    await tv.jump(5000);
    await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "sign-in");
    await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
    await tv.page.evaluate(offer => window.browseHarness.mount(offer), offerSignOut);
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="home"] .browse-card').count() > 0, "Home");
    return catalog;
}

test("Calendar root opens a weekly catalog journey by remote", async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        await start(tv);
        if (process.env.CALENDAR_BASELINE) await tv.page.screenshot({ path: process.env.CALENDAR_BASELINE });
        assert.equal(await tv.page.locator('.browse-nav [data-focus="calendar"]').count(), 1, "Skyline exposes the Calendar root destination");
        await tv.page.locator('[data-focus="calendar"]').focus();
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await tv.page.locator('.browse[data-view="calendar"]').count() === 1, "Calendar root");
        // A request leaves the page before the fake records it, so wait for the read before counting it.
        await tv.eventually(async () => tv.fake.requests.some(r => r.path.startsWith("/calendar?")), "the weekly read");
        assert.equal(tv.fake.requests.filter(r => r.path.startsWith("/calendar?")).length, 1, "one weekly read");
        await tv.eventually(async () => await tv.page.locator(".calendar-day").count() === 7, "Monday through Sunday");
    } finally { await tv.page.context().close(); }
});

async function activate(tv: Tv, key: string): Promise<void> {
    await tv.page.evaluate(key => {
        const nodes = Array.from(document.querySelectorAll(".browse [data-focus]"));
        const node = nodes.find(node => node.getAttribute("data-focus") === key);
        if (!(node instanceof HTMLElement)) {
            const state = {
                browse: document.querySelectorAll(".browse").length,
                view: document.querySelector("[data-view]")?.getAttribute("data-view"),
                screen: document.querySelector("[data-screen]")?.getAttribute("data-screen"),
                successor: document.getElementById("successor") !== null,
                targets: nodes.map(candidate => ({ key: candidate.getAttribute("data-focus"), connected: candidate.isConnected })),
            };
            throw new Error(`Missing target ${key}: ${JSON.stringify(state)}`);
        }
        node.focus({ preventScroll: true });
    }, key);
    await tv.page.keyboard.press("Enter");
}
const reads = (tv: Tv) => tv.fake.requests.filter(request => request.path.startsWith("/calendar?"));
async function ready(tv: Tv, count?: number): Promise<void> {
    try {
        await tv.eventually(async () => await tv.page.locator('.browse[data-view="calendar"]').count() === 1 && await tv.page.locator('[data-calendar-busy="false"]').count() === 1 && await tv.page.locator('.calendar-loading').count() === 0 && (count === undefined || await tv.page.locator(".calendar-event").count() === count), "loaded Calendar");
    } catch (error: unknown) {
        const state = await tv.page.evaluate(() => ({
            view: document.querySelector("[data-view]")?.getAttribute("data-view"),
            screen: document.querySelector("[data-screen]")?.getAttribute("data-screen"),
            focus: document.activeElement?.getAttribute("data-focus"),
            events: document.querySelectorAll(".calendar-event").length,
            successor: document.getElementById("successor") !== null,
        }));
        throw new Error(`${String(error)}: ${JSON.stringify(state)}; recent requests: ${JSON.stringify(tv.fake.requests.slice(-8).map(request => ({ method: request.method, path: request.path })))}`);
    }
}
function calendarTest(name: string, body: (tv: Tv, catalog: FakeCalendar) => Promise<void>, startTime?: string, catalog = new FakeCalendar()): void {
    test(name, async () => {
        const tv = await openTv(browser, { app: "browse", ...(startTime === undefined ? {} : { time: Date.parse(startTime) }), ...(process.env.CALENDAR_VIDEO && name.startsWith("Calendar complete") ? { video: process.env.CALENDAR_VIDEO } : {}) });
        try {
            await start(tv, catalog);
            await body(tv, catalog);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}

calendarTest("Calendar week chevrons use semibold symbol geometry inside 64 by 64 buttons", async (tv) => {
    await activate(tv, "calendar");
    await ready(tv, 3);
    for (const [key, label] of [["previous-week", "Previous week"], ["next-week", "Next week"]]) {
        const button = tv.page.locator(`[data-focus="${key}"]`);
        assert.equal(await button.getAttribute("aria-label"), label);
        const geometry = await button.evaluate(node => {
            const box = node.getBoundingClientRect();
            const icon = node.querySelector("svg");
            const path = icon?.querySelector("path");
            const frame = icon?.getBoundingClientRect();
            const ink = path?.getBBox();
            return {
                button: [box.width, box.height], text: node.textContent,
                frame: frame === undefined ? null : [frame.width, frame.height],
                centered: frame !== undefined && frame.x + frame.width / 2 === box.x + box.width / 2 && frame.y + frame.height / 2 === box.y + box.height / 2,
                ink: ink === undefined ? null : [ink.width, ink.height],
                pointsBackward: path === null || path === undefined ? null : path.getPointAtLength(path.getTotalLength() / 2).x < path.getPointAtLength(0).x,
                stroke: path === null || path === undefined ? null : getComputedStyle(path).strokeWidth,
                hidden: icon?.getAttribute("aria-hidden"),
                color: path === null || path === undefined ? null : getComputedStyle(path).stroke,
            };
        });
        assert.deepEqual(geometry, {
            button: [64, 64], text: "", frame: [19, 26], centered: true,
            pointsBackward: key === "previous-week",
            ink: [9, 18], stroke: "3.2px", hidden: "true", color: "rgba(237, 237, 237, 0.7)",
        });
        await button.focus();
        assert.equal(await button.locator("path").evaluate(node => getComputedStyle(node).stroke), "rgb(0, 0, 0)", "symbol inherits the focused button's color");
    }
    await activate(tv, "previous-week");
    await ready(tv, 0);
    await activate(tv, "next-week");
    await ready(tv, 3);
});

calendarTest("Calendar loading focus stays on Apple's blank owner", async (tv) => {
    const held = tv.fake.hold("/calendar", true);
    await activate(tv, "calendar");
    await tv.page.locator(".calendar-loading").waitFor();
    await tv.page.locator(".calendar-day").first().focus();
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "calendar-page", "Down from the strip lands on the loading owner");
    const loading = await tv.page.locator(".calendar-loading").evaluate(node => ({ text: node.textContent ?? "", label: node.getAttribute("aria-label"), outline: getComputedStyle(node).outlineStyle }));
    assert.equal(loading.text, "");
    assert.equal(loading.label, null);
    assert.equal(loading.outline, "none");
    held.release();
});

calendarTest("Calendar Select held on Next week through the week's repaint runs once on release", async (tv) => {
    await activate(tv, "calendar");
    await ready(tv, 3);
    await activate(tv, "next-week");
    await ready(tv, 0);
    const held = tv.fake.hold("/calendar", true);
    await activate(tv, "today");
    await tv.page.locator(".calendar-loading").waitFor();
    const next = tv.page.locator('.browse [data-focus="next-week"]');
    await next.focus();
    const before = await next.elementHandle();
    assert.ok(before);
    await tv.page.keyboard.down("Enter");
    held.release();
    await tv.eventually(() => before.evaluate(node => !node.isConnected), "the week's arrival repaints Next week");
    await ready(tv, 3);
    assert.equal(await tv.focused(), "next-week");
    assert.equal(await next.getAttribute("data-pressed"), "", "the repainted button keeps the press");
    const reads0 = reads(tv).length;
    await tv.page.keyboard.up("Enter");
    await ready(tv, 0);
    assert.equal(reads(tv).length, reads0 + 1, "release runs Next week once");
});

calendarTest("Calendar Today keeps a move made while the week is loading", async (tv) => {
    await activate(tv, "calendar");
    await ready(tv, 3);
    await activate(tv, "next-week");
    await ready(tv, 0);
    const held = tv.fake.hold("/calendar", true);
    await activate(tv, "today");
    await tv.page.locator(".calendar-loading").waitFor();
    assert.equal(await tv.focused(), "filter:following");
    await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.focused(), "filter:trending");
    held.release();
    await ready(tv, 3);
    assert.equal(await tv.focused(), "filter:trending", "the week arriving must not pull focus back to an event");
});

calendarTest("Calendar Down reveals a populated shelf that starts below the page", async (tv, catalog) => {
    catalog.events = [{ content_id: "movie:m0001", type: "movie", title: "Release 1", air_date: "2026-01-04", local_air_date: "2026-01-04", watched: false, badges: [], poster_url: "/art/release-1" }];
    await activate(tv, "calendar");
    await ready(tv, 1);
    await tv.page.locator('[data-focus="day:2026-01-04"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.clock.runFor(500);
    const placed = await tv.page.locator('[data-section="2026-01-04"] .browse-art').first().evaluate(node => {
        const art = node.getBoundingClientRect();
        const port = node.closest(".skyline-content")?.getBoundingClientRect();
        return { focus: document.activeElement?.closest(".calendar-event") === node.parentElement, artTop: art.top, artBottom: art.bottom, portTop: port?.top ?? -1, portBottom: port?.bottom ?? -1 };
    });
    assert.equal(placed.focus, true, "Down from the strip opens the first populated card");
    assert.ok(placed.artTop >= placed.portTop && placed.artBottom <= placed.portBottom, `the poster stays inside the page (${JSON.stringify(placed)})`);
});

calendarTest("Calendar spatial shelf return preserves selection, row and heading", async (tv, catalog) => {
    catalog.events = catalog.events.flatMap(event => event.type === "movie" && event.content_id.startsWith("movie:m") ? [event, { ...event, local_air_date: "2025-12-30", air_date: "2025-12-30" }] : [event]);
    await activate(tv, "calendar"); await ready(tv);
    await activate(tv, "filter:everything"); await ready(tv);
    await activate(tv, "day:2026-01-02");
    await tv.page.locator('[data-section="2025-12-29"] .calendar-event').nth(7).focus();
    await tv.page.keyboard.press("ArrowRight"); await tv.page.clock.runFor(500);
    const key = await tv.focused();
    await tv.page.keyboard.press("ArrowDown"); await tv.page.clock.runFor(500);
    await tv.page.keyboard.press("ArrowUp"); await tv.page.clock.runFor(500);
    assert.equal(await tv.focused(), key, "Up retains the spatial column instead of choosing the first card");
    const section = await tv.page.locator('[data-section="2025-12-29"] h2').boundingBox();
    const viewport = await tv.page.locator('.skyline-content').boundingBox();
    assert.ok(section && viewport && section.y >= viewport.y, "shelf heading stays visible");
    await tv.page.keyboard.press("ArrowUp"); await tv.page.clock.runFor(500);
    assert.equal(await tv.focused(), "day:2026-01-02", "shelf focus does not change the selected date");
    assert.equal(await tv.page.locator('.skyline-content').evaluate(node => node.scrollTop), 0);
});

calendarTest("Calendar tab, shelf column, scroll and top bar match Apple TV", async (tv, catalog) => {
    catalog.events = catalog.events.flatMap(event => {
        if (!event.content_id.startsWith("movie:m")) return [event];
        const movie = event.content_id === "movie:m0002" ? { ...event, title: "A very long title that would fill more than two lines" } : event;
        const days = event.content_id === "movie:m0001" ? ["2025-12-29", "2025-12-30", "2025-12-31"] : ["2025-12-29", "2025-12-30"];
        return days.map(date => ({ ...movie, local_air_date: date, air_date: date }));
    });
    await activate(tv, "calendar"); await ready(tv);
    await activate(tv, "filter:everything"); await ready(tv);
    const weeklyReads = reads(tv).length;
    const firstCardY = await tv.page.locator('[data-section="2025-12-29"] .calendar-event').first().evaluate(node => node.getBoundingClientRect().y);
    assert.ok(Math.abs(firstCardY - 497) <= 1, `the first card stays at y497 (${firstCardY})`);
    await tv.page.locator('[data-focus="filter:trending"]').focus();
    assert.equal(await tv.page.locator('[data-focus="filter:everything"]').getAttribute("aria-pressed"), "true", "moving to another chip does not change the selection");
    await tv.page.locator('[data-section="2025-12-29"] .calendar-event').nth(6).focus();
    await tv.page.locator('[data-focus="calendar"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.focused(), "filter:everything", "Down from the Calendar tab lands on the selected filter, not the last card or the last focused chip");
    assert.equal(await tv.page.locator(".skyline-content:has(.calendar-week)").evaluate(node => node.scrollTop), 0, "entry scrolls to the top before the filter takes focus");

    const thursday = await tv.page.locator('[data-focus="day:2026-01-01"]').evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.left + rect.width / 2;
    });
    await tv.page.locator('[data-focus="day:2026-01-01"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    assert.equal(await tv.page.locator('[data-section="2025-12-29"] .calendar-event').first().evaluate(node => document.activeElement === node), true, "Down from the strip opens the first card");
    // The default test poster is the standard 260×390 card. The settled Apple
    // reading used the compact row: poster 224×335, with captions.
    await tv.page.evaluate(() => {
        document.querySelectorAll(".calendar-shelf .browse-card").forEach(node => {
            if (node instanceof HTMLElement) node.style.width = "224px";
        });
        document.querySelectorAll(".calendar-shelf .browse-art").forEach(node => {
            if (node instanceof HTMLElement) {
                node.style.width = "224px";
                node.style.height = "335px";
            }
        });
    });
    const mondayHeading = await tv.page.locator('[data-section="2025-12-29"] h2').boundingBox();
    const tuesdayHeading = await tv.page.locator('[data-section="2025-12-30"] h2').boundingBox();
    assert.ok(mondayHeading !== null && tuesdayHeading !== null);
    const captions = await tv.page.locator('[data-section="2025-12-30"] .calendar-event').evaluateAll(cards => cards.slice(0, 2).map(card => {
        const art = card.querySelector(".browse-art")!.getBoundingClientRect();
        const title = card.querySelector(".browse-card-title")!.getBoundingClientRect();
        const details = card.querySelector(".browse-card-subtitle")!.getBoundingClientRect();
        return [Math.round(title.top - art.bottom), Math.round(title.height), details.top - title.bottom, Math.round(details.height)];
    }));
    assert.deepEqual(captions, [[16, 33, 2, 26], [16, 66, 2, 26]], "details follow one or two title lines with a 2px gap");
    assert.equal(Math.round(tuesdayHeading.y - mondayHeading.y), 595, "compact shelves with a wrapped title keep the pitch measured on Apple 05753bf");
    const poster = await tv.page.locator('[data-section="2025-12-30"] .browse-art').first().evaluate(node => node instanceof HTMLElement ? { width: node.offsetWidth, height: node.offsetHeight } : null);
    assert.deepEqual(poster, { width: 224, height: 335 }, "the measured row uses a 224×335 poster");
    await tv.page.keyboard.press("ArrowDown");
    await tv.page.clock.runFor(500);
    const tuesdayFirst = await tv.page.locator('[data-section="2025-12-30"] .calendar-event').first().getAttribute("data-focus");
    const tuesdaySecond = await tv.page.locator('[data-section="2025-12-30"] .calendar-event').nth(1).getAttribute("data-focus");
    assert.equal(await tv.focused(), tuesdayFirst, `Down from the first card lands on column 0. Thursday's axis is ${thursday}; the old landing was column 1 (${tuesdaySecond}).`);
    const heading = await tv.page.locator('[data-section="2025-12-30"] h2').boundingBox();
    const row = await tv.page.locator('[data-section="2025-12-30"] .browse-row').boundingBox();
    const card = await tv.page.locator('[data-section="2025-12-30"] .calendar-event').first().boundingBox();
    assert.ok(heading !== null && row !== null && card !== null);
    const placed = await tv.page.locator('[data-section="2025-12-30"]').evaluate(node => {
        const section = node.getBoundingClientRect();
        const port = node.closest(".skyline-content");
        return { scrollTop: port instanceof HTMLElement ? port.scrollTop : null, sectionTop: section.top, sectionBottom: section.bottom, sectionHeight: section.height };
    });
    assert.equal(Math.round(heading.y), 455, `replaced heading y612. next day's heading settles at y455 (card ${Math.round(card.y)}, ${JSON.stringify(placed)}).`);
    assert.equal(Math.round(card.y), 541, `replaced the y612 heading assertion's row. next day's row settles at y541 (heading ${Math.round(heading.y)}, browse-row ${Math.round(row.y)}).`);
    const rowOffset = Math.round(row.y - heading.y);

    for (let index = 0; index < 6; index += 1) await tv.page.keyboard.press("ArrowRight");
    await tv.page.clock.runFor(500);
    const seventhRow = await tv.page.locator('[data-section="2025-12-30"] .browse-row').boundingBox();
    const seventhHeading = await tv.page.locator('[data-section="2025-12-30"] h2').boundingBox();
    assert.equal(await tv.page.locator('[data-section="2025-12-30"] .calendar-event').nth(6).evaluate(node => document.activeElement === node), true, "the seventh card is focused");
    assert.ok(seventhRow !== null && seventhHeading !== null);
    // shelfGainedFocus returns when the day is unchanged, so the seventh card
    // does not scroll. The 36px gap is not the caption alignment (that was ~120px).
    assert.equal(Math.round(seventhRow.y), Math.round(row.y), `seventh card row moved from ${Math.round(row.y)} to ${Math.round(seventhRow.y)}`);
    assert.equal(Math.round(seventhHeading.y - seventhRow.y), -rowOffset, "the seventh card does not change the heading-to-row offset");

    const underBar = await tv.page.evaluate(() => {
        const port = document.querySelector(".skyline-content");
        const bar = document.querySelector(".browse-nav");
        if (!(port instanceof HTMLElement) || !(bar instanceof HTMLElement)) return { ok: false, reason: "missing" };
        const portBox = port.getBoundingClientRect();
        const samples = [".calendar-filters", ".calendar-week", ".calendar-shelf"].flatMap(selector => Array.from(document.querySelectorAll(selector)));
        const hits = samples.flatMap(node => {
            if (!(node instanceof HTMLElement)) return [];
            const rect = node.getBoundingClientRect();
            if (rect.bottom <= 130 || rect.top >= 188 || rect.width < 8) return [];
            const x = Math.min(Math.max(rect.left + 24, 100), 1700);
            const point = Math.min(Math.max(rect.top + 4, 130), Math.min(rect.bottom - 4, 180));
            const hit = document.elementFromPoint(x, point);
            return [{ top: rect.top, bottom: rect.bottom, point, x, painted: hit !== null && (node.contains(hit) || hit.contains(node)), hit: hit instanceof HTMLElement ? hit.className : null }];
        });
        return {
            ok: portBox.top < 188 && portBox.bottom > 1000 && hits.some(hit => hit.painted),
            portTop: portBox.top,
            portBottom: portBox.bottom,
            barBackground: getComputedStyle(bar).backgroundColor,
            hits,
        };
    });
    assert.equal(underBar.barBackground, "rgba(0, 0, 0, 0)", "tvOS PageChromeGlass is empty and the bar draws no background band");
    assert.equal(underBar.ok, true, `scrolled Calendar passes under the bar instead of clipping at y188. ${JSON.stringify(underBar)}`);

    await tv.page.keyboard.press("ArrowDown");
    await tv.page.clock.runFor(500);
    const wednesday = tv.page.locator('[data-section="2025-12-31"]');
    assert.equal(await wednesday.locator(".calendar-event:focus").count(), 1);
    const shortDay = await wednesday.evaluate(node => {
        const shelf = node.getBoundingClientRect();
        const next = node.nextElementSibling!.getBoundingClientRect();
        return { pitch: Math.round(next.top - shelf.top), heading: Math.round(shelf.top), bottom: Math.round(shelf.bottom) };
    });
    assert.deepEqual(shortDay, { pitch: 562, heading: 488, bottom: 1010 }, "a short-only day loses one line and still settles at the bottom");
    await activate(tv, "day:2025-12-30");
    await tv.page.clock.runFor(500);
    assert.equal(await tv.focused(), tuesdayFirst);
    const selectedTop = await tv.page.locator('[data-section="2025-12-30"] h2').evaluate(node => node.getBoundingClientRect().top);
    assert.equal(Math.round(Math.abs(selectedTop)), 0, "selecting a day aligns its heading at the top");
    assert.equal(reads(tv).length, weeklyReads, "moving across cards and selecting a day never reload the week");
});

calendarTest("Calendar native comparison placeholders and captions", async (tv, catalog) => {
    const held = tv.fake.hold("/calendar", true);
    await activate(tv, "calendar");
    await tv.page.locator('.calendar-loading').waitFor();
    assert.equal(await tv.page.locator('.calendar-loading').innerText(), "");
    assert.equal(await tv.page.locator('[data-focus="retry"], [data-focus="back"]').count(), 0);
    held.release(); await ready(tv, 3);
    assert.equal(await tv.page.locator('.calendar-week').evaluate(node => node.getBoundingClientRect().y), 284, `week strip uses CalendarView's 30pt spacing; the old assertion encoded 281. ${JSON.stringify(await tv.page.locator('.calendar-filters').evaluate(node => ({ height: node.getBoundingClientRect().height, margin: getComputedStyle(node).margin, y: node.getBoundingClientRect().y })))}`);
    const card = tv.page.locator('.calendar-event').first();
    assert.deepEqual(await card.locator('.browse-card-title').evaluate(node => [getComputedStyle(node).fontSize, getComputedStyle(node).fontWeight]), ["27.118px", "600"], "Apple's siloCardTitle, 28 pt semibold, times the cap scale");
    assert.equal(await card.locator('.browse-card-subtitle').evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
    await activate(tv, "next-week"); await ready(tv, 0);
    assert.equal(await tv.page.locator('.calendar-empty svg').count(), 1);
    assert.equal(await tv.page.locator('[data-focus="back"]').count(), 0);
    await activate(tv, "empty:trending"); await ready(tv, 0);
    assert.equal(await tv.focused(), "empty:following");
    catalog.calendarFailure = problem(503, "service_unavailable", "Unavailable");
    await activate(tv, "filter:everything");
    await tv.page.getByText("Something went wrong", { exact: true }).waitFor();
    assert.equal(await tv.page.locator('.calendar-failure svg').count(), 1);
    assert.equal(await tv.page.locator('.calendar-failure [data-focus="retry"]').evaluate(node => node.getBoundingClientRect().width), 200);
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
    calendarTest(`Calendar combined week presentation and remote entry (${reducedMotion})`, async tv => {
        await tv.page.emulateMedia({ reducedMotion });
        const held = tv.fake.hold("/calendar", true);
        await activate(tv, "calendar");
        await tv.page.locator('.calendar-loading').waitFor();
        assert.equal(await tv.page.locator('.calendar-day[data-has-events]').count(), 0, "pending days are unknown");
        assert.equal(await tv.page.locator('.calendar-event-dot').count(), 0);
        held.release(); await ready(tv, 3);
        assert.equal(await tv.focused(), "filter:following", "root entry starts on the active scope");
        assert.deepEqual(await tv.page.locator('.calendar-day-number').first().evaluate(node => {
            const style = getComputedStyle(node);
            return [style.fontSize, style.fontWeight];
        }), ["25.181px", "700"], "CalendarWeekStrip numberFont, 26 pt bold, times the cap scale");
        assert.equal(await tv.page.locator('h1').filter({ hasText: /^Calendar$/ }).count(), 0);
        const strip = tv.page.locator('.calendar-week');
        assert.deepEqual(await strip.locator('[data-focus]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-focus'))), ["previous-week", ...["2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"].map(date => `day:${date}`), "next-week"]);
        assert.equal(await tv.page.locator('.calendar-month').textContent(), "January 2026", "Thursday determines the month and year");
        assert.equal(await strip.locator('.calendar-weekday').first().textContent(), "Mon");
        assert.equal(await strip.locator('.calendar-day-number').first().textContent(), "29");
        assert.equal(await strip.locator('.calendar-event-dot').count(), 3);
        assert.equal(await strip.locator('.calendar-day[data-has-events="false"]').count(), 4);
        const digitOffsets = await strip.locator('.calendar-day').evaluateAll(nodes => nodes.map(node => {
            const day = node.getBoundingClientRect();
            const number = node.querySelector(".calendar-day-number")?.getBoundingClientRect();
            return number === undefined ? undefined : Math.round(number.y - day.y);
        }));
        assert.equal(new Set(digitOffsets).size, 1, "dotless days keep the digit at the dotted height");
        const filterBox = await tv.page.locator('.calendar-filters').boundingBox(), stripBox = await strip.boundingBox();
        assert.ok(filterBox && stripBox && filterBox.y + filterBox.height <= stripBox.y);
        const count = reads(tv).length;
        await tv.page.locator('[data-focus="filter:following"]').focus();
        await tv.page.keyboard.press("ArrowDown");
        assert.equal(await tv.focused(), "day:2026-01-02", "enter the strip on the selected day");
        for (let i = 0; i < 5; i++) await tv.page.keyboard.press("ArrowLeft");
        assert.equal(await tv.focused(), "previous-week");
        for (let i = 0; i < 8; i++) await tv.page.keyboard.press("ArrowRight");
        assert.equal(await tv.focused(), "next-week");
        assert.equal(reads(tv).length, count, "moving across the combined strip never fetches");
        await tv.page.keyboard.press("Enter"); await ready(tv, 0);
        assert.equal(await strip.locator('[data-focus="today"]').count(), 1);
        assert.equal(await strip.locator('.calendar-event-dot').count(), 0);
        await strip.locator('[data-focus="today"]').focus();
        assert.equal(await strip.locator('[data-focus="today"]').evaluate(node => getComputedStyle(node).backgroundColor), "rgba(237, 237, 237, 0.94)", "Today keeps the light focus fill");
        await activate(tv, "today"); await ready(tv, 3);
    });
}

calendarTest("Calendar artwork corners carry time, release and watched while captions retain episode identity", async (tv, catalog) => {
    catalog.watchedEpisodes.add("episode:s1e22");
    await activate(tv, "calendar"); await ready(tv, 3);
    const card = tv.page.locator('.calendar-event[data-content-id="episode:s1e22"]');
    assert.equal(await card.locator('.browse-art .calendar-time').textContent(), "8:00 AM");
    assert.equal(await card.locator('.browse-art .calendar-release').textContent(), "FINALE");
    assert.equal(await card.locator('.browse-art .calendar-watched').getAttribute('aria-label'), "Watched");
    assert.equal(await card.locator('.browse-card-subtitle').textContent(), "S2 · E2 · The Crossing");
    assert.equal(await card.getAttribute('aria-label'), "Harbor Lights, S2 · E2, The Crossing, 8:00 AM, FINALE, Watched");
    const art = await card.locator('.browse-art').boundingBox();
    assert.ok(art);
    for (const selector of ['.calendar-time', '.calendar-release', '.calendar-watched']) {
        const box = await card.locator(selector).boundingBox();
        assert.ok(box && box.x >= art.x && box.y >= art.y && box.x + box.width <= art.x + art.width && box.y + box.height <= art.y + art.height, `${selector} stays inside missing-art fallback`);
    }
});

calendarTest("card quick-actions target Calendar episode and season content IDs, with watched-only seasons", async tv => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await activate(tv, "filter:everything"); await ready(tv, 32);
    const episode = tv.page.locator('.calendar-event[data-content-id="episode:s1e22"]');
    await episode.focus(); await tv.down(13); await tv.jump(650); await tv.up(13);
    const panel = tv.page.getByRole("menu");
    const count = reads(tv).length;
    await panel.getByRole("menuitem", { name: "Mark as Watched", exact: true }).click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.method === "POST" && r.path === "/watched/episode%3As1e22"), "episode watched sent");
    assert.equal(tv.fake.requests.filter(r => r.path === "/watched/series%3As1").length, 0);
    await tv.eventually(async () => reads(tv).length === count + 1 && (await episode.getAttribute("aria-label"))?.includes("Watched") === true, "refreshed Calendar decoration");
    const own = "season:s1:2";
    tv.fake.script(`/catalog/items/${encodeURIComponent(own)}?image_size=large`, { status: 200, body: { ...fixture("get_catalog_item_ok"), content_id: own, type: "season", series_id: "series:s1", season_number: 2, user_state: { played: false }, versions: [] } });
    const before = tv.fake.requests.length;
    await tv.page.locator(`.calendar-event[data-content-id="${own}"]`).focus();
    await tv.down(13); await tv.jump(650); await tv.up(13);
    await panel.getByRole("menuitem", { name: "Mark as Watched", exact: true }).waitFor();
    assert.equal(await panel.getByRole("menuitem").count(), 1, "season exposes watched only");
    assert.deepEqual(tv.fake.requests.slice(before).filter(r => /membership|catalog\/items/.test(r.path)).map(r => r.path.split("?")[0]), ["/catalog/items/season%3As1%3A2"]);
});

for (const [kind, label] of [["watched", "Mark as Watched"], ["favorites", "Add to Favorites"], ["watchlist", "Add to Watchlist"]] as const) {
    const rows = new FakeCalendar();
    rows.cardUserState = true;
    calendarTest(`card ${kind} invalidates retained Calendar Following through a Home origin`, async (tv, catalog) => {
        await activate(tv, "calendar"); await ready(tv, 3);
        const count = reads(tv).length;
        await activate(tv, "home");
        await tv.page.locator('[data-section="recently_added"] [data-focus="movie:m0001"]').focus();
        await tv.down(13); await tv.jump(650); await tv.up(13);
        const mutations = catalog.mutations.length;
        await tv.page.getByRole("menu").getByRole("menuitem", { name: label, exact: true }).click();
        await tv.eventually(async () => catalog.mutations.length === mutations + 1, `${kind} sent`);
        await activate(tv, "calendar");
        await tv.eventually(async () => reads(tv).length === count + 1, "stale retained Calendar read");
        await ready(tv);
        assert.equal(new URL(reads(tv).slice(-1)[0]?.path ?? "", "https://fake.invalid").searchParams.get("filter"), "following");
    }, undefined, rows);
}

calendarTest("Calendar complete remote journey retains every event and restores exact scroll and context", async (tv) => {
    if (process.env.CALENDAR_CAPTURE) await tv.page.screenshot({ path: `${process.env.CALENDAR_CAPTURE}/after-home.png` });
    await activate(tv, "calendar"); await ready(tv, 3);
    assert.equal(new URL(reads(tv)[0]?.path ?? "", "https://fake.invalid").searchParams.get("filter"), "following");
    assert.match(reads(tv)[0]?.path ?? "", /timezone=Australia%2FMelbourne/);
    await activate(tv, "filter:everything"); await ready(tv, 32);
    const rowEdge = await tv.page.locator('[data-section="2025-12-29"] .browse-row').evaluate(node => {
        const row = node.getBoundingClientRect();
        const content = node.closest(".skyline-content")?.getBoundingClientRect();
        const seventh = node.querySelectorAll(".calendar-event")[6]?.getBoundingClientRect();
        return { rowRight: row.right, contentRight: content?.right, seventhLeft: seventh?.left, seventhRight: seventh?.right };
    });
    assert.ok((rowEdge.contentRight ?? 0) >= 1919 && rowEdge.rowRight >= 1919, "calendar rows run to the screen edge");
    assert.ok((rowEdge.seventhLeft ?? 0) < 1920 && (rowEdge.seventhRight ?? 0) > 1840, "the seventh card is not clipped at the old 1840 inset");
    const before = reads(tv).length;
    await activate(tv, "day:2025-12-29");
    for (let i = 0; i < 29; i++) await tv.page.keyboard.press("ArrowRight");
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "movie:m0030", "event 30 is reachable without continuation");
    await tv.page.clock.runFor(260);
    const position = () => tv.page.locator(".browse").evaluate(node => ({ top: node.querySelector(".skyline-content")?.scrollTop, left: node.querySelector('[data-section="2025-12-29"] .browse-row')?.scrollLeft }));
    const saved = await position(); assert.ok((saved.left ?? 0) > 0);
    const origin = await tv.focused();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0030"]').count() === 1, "movie Details");
    await tv.remote(10009); await ready(tv, 32); await tv.page.clock.runFor(260);
    assert.equal(await tv.focused(), origin); assert.deepEqual(await position(), saved);
    await activate(tv, "day:2025-12-30");
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "episode:s1e22", "empty day chooses the next populated day");
    await tv.page.clock.runFor(260);
    const episodeScroll = await position(); assert.ok((episodeScroll.top ?? 0) > 0);
    if (process.env.CALENDAR_CAPTURE) { await tv.page.clock.runFor(260); await tv.page.screenshot({ path: `${process.env.CALENDAR_CAPTURE}/after-calendar.png` }); }
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "next-episode", "episode context focuses Apple's primary action");
    await tv.page.locator('[data-focus="season:2"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.details-episodes [data-focus="episode:s1e22"]').waitFor();
    await tv.remote(40);
    assert.equal(await tv.focused(), "episode:s1e21", "explicit season Select resets Calendar entry to the first episode");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.plays.slice(-1)[0]?.contentId === "episode:s1e21"), "direct episode playback");
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.slice(-1)[0]?.contentId), "episode:s1e21");
    await tv.page.evaluate(() => window.browseHarness.resume());
    await tv.eventually(async () => await tv.focused() === "episode:s1e21", "episode return");
    await tv.remote(10009); await ready(tv, 32);
    await tv.page.clock.runFor(260); assert.deepEqual(await position(), episodeScroll, "vertical and shelf scroll survive Details and playback");
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "episode:s1e22");
    const afterReturn = reads(tv).length;
    for (const key of ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowLeft", "ArrowRight"]) await tv.page.keyboard.press(key);
    assert.equal(reads(tv).length, afterReturn, "focus movement performs no reads");
    assert.ok(afterReturn > before, "playback invalidates the current window");
    await tv.remote(10009); assert.equal(await tv.focused(), "calendar");
    await tv.remote(10009); assert.equal(await tv.page.locator('.browse[data-view="home"]').count(), 1);
    await activate(tv, "calendar"); await ready(tv, 32);
    assert.equal(await tv.page.locator('[data-focus="filter:everything"]').getAttribute("aria-pressed"), "true", "filter survives root/session return");
    const card = await tv.page.locator('.calendar-event').first().getAttribute("data-focus");
    await tv.page.locator('[data-focus="filter:trending"]').focus();
    await tv.page.locator('.calendar-event').first().focus();
    await tv.page.locator('[data-focus="calendar"]').focus();
    await tv.page.keyboard.press("ArrowDown");
    // The old assertion encoded the last event card (`card`). TVMenuEntryScroll cancels that
    // hand-down while the bar owns focus, and the next Down opens the selected filter.
    assert.equal(await tv.focused(), "filter:everything", "Down from the Calendar tab lands on the selected filter");
    assert.notEqual(card, "filter:everything");
    await tv.page.evaluate(() => { window.browseHarness.destroy(); window.browseHarness.mount(); });
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="home"]').count() === 1, "Home after remount");
    await activate(tv, "calendar");
    await ready(tv, 32);
    assert.equal(await tv.page.locator('[data-focus="filter:everything"]').getAttribute("aria-pressed"), "true", "a new visit opens on the stored filter");
});

calendarTest("Calendar filters, empty weeks, Today, loading, decode failure and generic 404 recover", async (tv, catalog) => {
    const held = tv.fake.hold("/calendar", true);
    await activate(tv, "calendar");
    await tv.page.locator('.calendar-loading').waitFor();
    assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0); assert.equal(await tv.page.locator('[data-focus="back"]').count(), 0);
    await activate(tv, "filter:trending"); await ready(tv, 2);
    held.release(); await tv.jump(0); assert.equal(await tv.page.locator(".calendar-event").count(), 2);
    await activate(tv, "next-week"); await ready(tv, 0);
    assert.equal(await tv.page.locator(".calendar-day").count(), 7); assert.equal(await tv.page.locator(".calendar-shelf").count(), 0, "empty weeks use the shared empty panel instead of seven stubs");
    await tv.page.getByText("Nothing trending this week").waitFor();
    assert.deepEqual(await tv.page.locator('.calendar-empty-links [data-focus]').allTextContents(), ["Following", "All"]);
    const noReads = reads(tv).length;
    await activate(tv, "day:2026-01-06"); assert.equal(await tv.focused(), "day:2026-01-06"); assert.equal(reads(tv).length, noReads);
    await activate(tv, "today"); await ready(tv, 2);
    assert.equal(await tv.page.locator('[data-focus="today"]').count(), 0);
    assert.equal(await tv.page.locator('.calendar-day[aria-pressed="true"]').getAttribute("aria-current"), "date", "Today selects today");
    assert.match(await tv.focused() ?? "", /^event:/, "Today leaves focus on an event card");
    catalog.calendarFailure = problem(404, "not_found", "Not found");
    await activate(tv, "filter:everything");
    await tv.page.getByText("We couldn't find what you were looking for. It may have been removed or moved.").waitFor();
    assert.equal(await tv.page.getByText(/unsupported/i).count(), 0);
    catalog.calendarFailure = { status: 200, body: { events: null } };
    await activate(tv, "retry"); await tv.page.getByText("The server response was in an unexpected format.").waitFor();
    catalog.calendarFailure = undefined;
    await activate(tv, "retry"); await ready(tv, 32);
    assert.deepEqual(reads(tv).map(r => new URL(r.path, "https://fake.invalid").searchParams.get("filter")).slice(0, 3), ["following", "trending", "trending"]);
});

/** Apple ErrorView.recoveryPlan inside CalendarView: a 401 offers Sign In Again first and Try Again second; a root tab offers no Go Back. */
for (const [status, id, headline, buttons] of [
    [401, "token_invalid", "Session expired", ["Sign In Again", "Try Again"]],
    [403, "forbidden", "Not allowed", ["Try Again"]],
] as const) test(`a ${status} on the Calendar's first read offers ${buttons.join(" then ")}`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new FakeCalendar();
        catalog.calendarFailure = problem(status, id, "Hidden");
        await start(tv, catalog, true);
        await activate(tv, "calendar");
        await tv.page.locator(".calendar-failure").waitFor();
        assert.equal(await tv.page.locator(".calendar-failure .search-state-title").innerText(), headline);
        assert.deepEqual(await tv.page.locator(".calendar-failure .browse-button").allTextContents(), buttons);
        if (status === 401) {
            // The zone is a column, so the buttons are drawn one above the other: Left and Right never need to reach a side-by-side one.
            const boxes = await tv.page.locator(".calendar-failure .browse-button").evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { centre: Math.round((box.left + box.right) / 2), top: Math.round(box.top), bottom: Math.round(box.bottom) }; }));
            assert.ok(Math.abs((boxes[0]?.centre ?? 0) - (boxes[1]?.centre ?? 1e6)) <= 1, JSON.stringify(boxes));
            assert.ok((boxes[1]?.top ?? 0) >= (boxes[0]?.bottom ?? 1), JSON.stringify(boxes));
            // The primary is siloSubheadline, 28 pt semibold (ViewExtensions.swift:416); the secondary is siloBody, 26 pt regular
            // (ErrorView.swift:45). Each is times the cap scale.
            assert.deepEqual(await tv.page.locator(".calendar-failure .browse-button").evaluateAll(nodes => nodes.map(node => [getComputedStyle(node).fontSize, getComputedStyle(node).fontWeight])), [["27.118px", "600"], ["25.181px", "400"]]);
            await activate(tv, "sign-in");
            await tv.eventually(async () => await tv.page.evaluate(() => window.browseHarness.signOutCalls) === 1, "Sign In Again signs out");
        }
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

calendarTest("Calendar held week, filter and timezone replies cannot publish stale data or take menu focus", async (tv) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    const weekA = tv.fake.hold("/calendar", true);
    await activate(tv, "next-week");
    await tv.eventually(async () => reads(tv).length === 2, "held next week");
    await activate(tv, "previous-week"); await ready(tv, 3);
    weekA.release(); await tv.jump(0); assert.equal(await tv.page.locator(".calendar-event").count(), 3);
    const filterA = tv.fake.hold("/calendar", true);
    await activate(tv, "filter:everything");
    await tv.eventually(async () => reads(tv).length === 4, "held filter");
    await activate(tv, "filter:trending"); await ready(tv, 2);
    filterA.release(); await tv.jump(0); assert.equal(await tv.page.locator(".calendar-event").count(), 2);
    const zoneA = tv.fake.hold("/calendar", true);
    await activate(tv, "filter:everything");
    await tv.eventually(async () => reads(tv).length === 6, "held zone");
    const cdp = timezoneSessions.get(tv); assert.ok(cdp);
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Kiritimati" });
    await tv.page.locator('[data-focus="profiles"]').focus(); await tv.jump(300);
    await tv.page.keyboard.press("ArrowDown");
    const focus = await tv.focused(); zoneA.release(); await ready(tv, 32); await tv.jump(0);
    assert.equal(await tv.focused(), focus, "late zone reload preserves the profile menu focus");
    assert.equal(new URL(reads(tv).slice(-1)[0]?.path ?? "", "https://fake.invalid").searchParams.get("timezone"), "Pacific/Kiritimati");
    assert.equal(reads(tv).length, 7, "the old-zone response triggers one replacement query");
});

calendarTest("Calendar authority cancellation, PIN proof and server library restrictions stay coherent", async (tv, catalog) => {
    const held = tv.fake.hold("/calendar", true); await activate(tv, "calendar");
    await tv.eventually(async () => reads(tv).length === 1, "held profile query");
    await tv.page.evaluate(() => window.browseHarness.clearProfile());
    held.release(); await tv.jump(0);
    assert.equal(await tv.page.locator(".browse").count(), 0);
    assert.equal(await tv.page.evaluate(() => window.browseHarness.selectProfile("p-kid", "2468")), "verified");
    await tv.page.evaluate(() => window.browseHarness.mount());
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="home"] .browse-card').count() > 0, "child Home");
    await activate(tv, "calendar"); await ready(tv, 0);
    await activate(tv, "filter:everything"); await ready(tv, 1);
    assert.equal(await tv.page.locator(".calendar-event").getAttribute("data-content-id"), "movie:k1");
    assert.ok(reads(tv).slice(1).every(read => read.headers["x-profile-id"] === "p-kid" && read.headers["x-profile-token"]?.startsWith("pvt-")));
    await tv.page.evaluate(() => window.browseHarness.logout());
    assert.equal(await tv.page.locator(".calendar-event").count(), 0);
    assert.equal(catalog.households.get("p-owner")?.hidden?.includes(15), true);
});

calendarTest("Calendar metadata-only and missing targets retain safe Details and fallback event types open Details", async (tv, catalog) => {
    catalog.events.push({ content_id: "movie:m0002", type: "new_kind", title: "New event type", air_date: "2026-01-04", local_air_date: "2026-01-04", watched: false, badges: ["digital", "physical", "future_badge"] });
    await activate(tv, "calendar"); await ready(tv, 3); await activate(tv, "filter:everything"); await ready(tv, 33);
    assert.equal(await tv.page.locator('[data-focus="day:2025-12-29"]').getAttribute("aria-label"), "Monday, December 29, has events");
    assert.equal(await tv.page.locator('[data-focus="day:2025-12-30"]').getAttribute("aria-label"), "Tuesday, December 30");
    await activate(tv, "day:2026-01-04");
    const fallbackCard = tv.page.locator(":focus");
    assert.equal(await fallbackCard.getAttribute("aria-disabled"), null);
    assert.equal(await fallbackCard.locator(".browse-card-subtitle").count(), 0);
    assert.deepEqual(await fallbackCard.locator(".calendar-release").allInnerTexts(), ["DIGITAL", "PHYSICAL"]);
    assert.equal(await fallbackCard.getAttribute("aria-label"), "New event type, DIGITAL, PHYSICAL");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="more"]').waitFor();
    await tv.remote(10009); await ready(tv, 33);
    catalog.failNext("/catalog/items/movie%3Am0002", { status: 200, body: { ...fixture("get_catalog_item_ok"), content_id: "movie:m0002", versions: [] } });
    await tv.page.locator('.calendar-event[data-content-id="movie:m0002"]').first().focus(); await tv.page.keyboard.press("Enter");
    await tv.page.getByText("This title has no file this TV can play.").waitFor();
    assert.equal(await tv.page.locator('[data-focus="play"]').getAttribute("aria-disabled"), "true", "Play stays in the row, disabled");
    await tv.remote(10009); await ready(tv, 33);
    catalog.removed.add("movie:m0003");
    await tv.page.locator('.calendar-event[data-content-id="movie:m0003"]').focus(); await tv.page.keyboard.press("Enter");
    await tv.page.getByText("We couldn't find what you were looking for. It may have been removed or moved.").waitFor();
    await activate(tv, "go-back"); await ready(tv, 33);
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "movie:m0003");
});

calendarTest("Calendar return revalidates mutations and preserves nearby identity when the origin disappears", async (tv, catalog) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await activate(tv, "day:2025-12-29"); await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="more"]').waitFor();
    await activate(tv, "more");
    const more = tv.page.getByRole("dialog", { name: "More", exact: true });
    await tv.eventually(async () => await more.count() === 1 && await more.isVisible(), "exactly one visible More dialog before waiting for personal actions");
    await tv.eventually(async () => await tv.page.locator('[data-focus="watched"]').count() === 1, "personal actions").catch(async error => {
        const state = await tv.page.evaluate(() => ({ view: document.querySelector(".browse")?.getAttribute("data-view"), focus: document.activeElement?.getAttribute("data-focus"), targets: [...document.querySelectorAll(".browse [data-focus]")].map(node => node.getAttribute("data-focus")), alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent) }));
        throw new Error(JSON.stringify(state), { cause: error });
    });
    await tv.page.getByText("Loading personal actions.", { exact: true }).waitFor({ state: "hidden" });
    await tv.page.locator(".details-related-placeholder").first().waitFor({ state: "hidden" });
    await activate(tv, "watched");
    await activate(tv, "more");
    await tv.eventually(async () => catalog.watched, "watched mutation");
    await tv.remote(10009); await tv.remote(10009); await ready(tv, 3);
    assert.match(await tv.page.locator('.calendar-event[data-content-id="movie:m0001"]').getAttribute("aria-label") ?? "", /Watched/);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0001"]').count() === 1, "details again");
    catalog.events = catalog.events.filter(event => event.content_id !== "movie:m0001");
    await tv.remote(10009); await ready(tv, 2);
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "episode:s1e22", "removed day falls to the next populated shelf");
});

calendarTest("Calendar timezone discovery and formatting failures are recoverable without assuming UTC", async (tv) => {
    await tv.page.evaluate(() => {
        const original = Intl.DateTimeFormat;
        Object.defineProperty(window, "restoreCalendarIntl", { configurable: true, value: () => { Intl.DateTimeFormat = original; } });
        Object.defineProperty(Intl, "DateTimeFormat", { configurable: true, value: function () { throw new Error("timezone unavailable"); } });
    });
    await activate(tv, "calendar");
    await tv.page.getByText(/Could not read this TV’s timezone/).waitFor();
    assert.equal(reads(tv).length, 0, "no implicit UTC request");
    await tv.page.evaluate(() => { const restore = Reflect.get(window, "restoreCalendarIntl") as () => void; restore(); });
    await activate(tv, "retry"); await ready(tv, 3);
    await tv.page.evaluate(() => {
        const original = Intl.DateTimeFormat;
        Object.defineProperty(window, "restoreCalendarIntl", { configurable: true, value: () => { Intl.DateTimeFormat = original; } });
        Object.defineProperty(Intl, "DateTimeFormat", { configurable: true, value: function (locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
            if (locale !== "en" && options?.weekday !== undefined) throw new RangeError("format unavailable");
            return new original(locale, options);
        } });
    });
    const before = reads(tv).length;
    const response = tv.fake.hold("/calendar");
    await activate(tv, "filter:trending");
    await tv.page.getByText("Could not format this TV’s dates. Try again.").waitFor();
    await tv.eventually(async () => reads(tv).length === before + 1, "pending weekly read");
    const retry = await tv.page.locator('[data-focus="retry"]').elementHandle();
    assert.ok(retry);
    response.release();
    await tv.eventually(() => retry.evaluate(node => !node.isConnected), "weekly response repaint");
    await tv.jump(0);
    assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 1);
    await tv.page.evaluate(() => { const restore = Reflect.get(window, "restoreCalendarIntl") as () => void; restore(); });
    await activate(tv, "retry"); await ready(tv, 2);
});

calendarTest("Calendar failed revalidation keeps the current window quiet, as Apple TV does, and the next visit reads it again", async (tv, catalog) => {
    // CalendarViewModel.load (silo-apple main 71a3beb9): a failed load sets its error only while no days are shown (`days.isEmpty`), so a
    // failed refresh over the week's cards shows nothing; the next `.task` run loads the week again.
    await activate(tv, "calendar"); await ready(tv, 3);
    await activate(tv, "day:2025-12-29"); await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0001"]').count() === 1, "Details");
    catalog.calendarFailure = problem(503, "service_unavailable", "Unavailable", { "Retry-After": "30" });
    const before = reads(tv).length;
    await tv.remote(10009); await tv.jump(1000);
    await tv.eventually(async () => reads(tv).length === before + 1, "the failed revalidation read");
    await ready(tv, 3);
    assert.equal(await tv.page.locator(".calendar-event").count(), 3, "the week's cards stay");
    assert.equal(await tv.page.getByRole("alert").count(), 0, "no error note");
    assert.equal(await tv.page.locator('[data-focus="retry"]').count(), 0, "no Try Again");
    assert.equal(await tv.page.getByText("Unavailable", { exact: true }).count(), 0);
    assert.equal(await tv.page.locator(":focus").getAttribute("data-content-id"), "movie:m0001", "focus stays where it was");
    catalog.calendarFailure = undefined;
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0001"]').count() === 1, "Details again");
    const next = reads(tv).length;
    await tv.remote(10009);
    await tv.eventually(async () => reads(tv).length === next + 1, "the next visit reads the week again");
    await ready(tv, 3);
    assert.equal(await tv.page.getByRole("alert").count(), 0);
    await activate(tv, "next-week"); await ready(tv, 0);
    assert.equal(await tv.page.locator(".calendar-event").count(), 0, "no previous-window cache leaks into an empty week");
});

/** CalendarViewModel.load sets its error while `days.isEmpty`, so a refresh that fails over an empty shown week shows the error page, not the empty panel. */
for (const [status, id, headline, buttons] of [
    [403, "forbidden", "Not allowed", ["Try Again"]],
    [401, "token_invalid", "Session expired", ["Sign In Again", "Try Again"]],
] as const) test(`a ${status} refresh over an empty week shows the error page with ${buttons.join(" then ")}, as Apple TV does`, async () => {
    const tv = await openTv(browser, { app: "browse" });
    try {
        const catalog = new FakeCalendar();
        await start(tv, catalog, true);
        await activate(tv, "calendar"); await ready(tv, 3);
        await activate(tv, "next-week"); await ready(tv, 0);
        await tv.page.locator(".calendar-empty").waitFor();
        // History covers the Calendar; Back shows the kept empty week and reads it again quietly.
        await activate(tv, "profiles"); await activate(tv, "history");
        await tv.eventually(async () => await tv.page.locator('.browse[data-view="calendar"]').count() === 0, "History");
        catalog.calendarFailure = problem(status, id, "Hidden");
        const before = reads(tv).length;
        await tv.remote(10009);
        await tv.eventually(async () => reads(tv).length > before, "the refresh read");
        await tv.page.locator(".calendar-failure").waitFor();
        assert.equal(await tv.page.locator(".calendar-empty").count(), 0, "no empty panel under the error");
        assert.equal(await tv.page.locator(".calendar-shelf").count(), 0);
        assert.equal(await tv.page.locator(".calendar-failure .search-state-title").innerText(), headline);
        assert.deepEqual(await tv.page.locator(".calendar-failure .browse-button").allTextContents(), buttons);
        catalog.calendarFailure = undefined;
        await activate(tv, "retry"); await ready(tv, 0);
        await tv.page.locator(".calendar-empty").waitFor();
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});

calendarTest("Calendar library recovery survives Settings Back onto Home and a later Calendar visit", async (tv, catalog) => {
    const settings = new FakeSettings(tv.fake);
    settings.remainingRows = true;
    settings.profile().set(HIDDEN_KEY, [15]);
    tv.fake.extraRoutes.push((method, path) => method === "GET" && path.startsWith("/capabilities/metadata-ai")
        ? { status: 200, body: { revision: "test", allowed: true, state: "available", on_view: "button" } }
        : undefined);
    const routes = tv.fake.catalog; assert.ok(routes);
    tv.fake.catalog = { route: (method, path, profile, body, headers) => {
        const household = catalog.households.get(profile ?? "");
        const hidden = settings.profile(profile).get(HIDDEN_KEY);
        if (household !== undefined && (hidden === null || Array.isArray(hidden))) household.hidden = hidden as number[] | null;
        return routes.route(method, path, profile, body, headers);
    } };
    await activate(tv, "calendar"); await ready(tv, 3); await activate(tv, "filter:everything"); await ready(tv, 32);
    assert.equal(await tv.page.locator('.calendar-event[data-content-id="movie:archived"]').count(), 0);
    await activate(tv, "profiles"); await activate(tv, "settings");
    await tv.page.getByRole("button", { name: /Metadata Language/ }).click();
    await tv.page.getByRole("radio", { name: "fr", exact: true }).click();
    await tv.eventually(async () => settings.profile().get("catalog.metadata_language") === "fr", "metadata language changed");
    await tv.page.locator('[data-focus="metadata-language"]').waitFor();
    await tv.page.getByText("Saving…", { exact: true }).waitFor({ state: "hidden" });
    settings.profile().set(HIDDEN_KEY, []);
    for (let step = 0; step < 3 && await tv.page.locator(".settings").count() > 0; step++) await tv.remote(10009);
    assert.equal(await tv.page.locator('.browse').getAttribute("data-view"), "home");
    assert.equal(await tv.focused(), "home", "Settings Back selects Home");
    await activate(tv, "calendar"); await ready(tv, 33);
    assert.equal(await tv.page.locator('[data-focus="filter:everything"]').getAttribute("aria-pressed"), "true");
    assert.equal(await tv.page.locator('.calendar-event[data-content-id="movie:archived"]').count(), 1, "restored library content is included");
    assert.equal(await tv.page.locator('.browse-nav [data-focus="movies"]').count(), 1, "visibility recovery also updates existing Skyline scopes");
});

calendarTest("Calendar premiere, episode context fallback, badges and distinct events retain server identity", async (tv, catalog) => {
    const episode = catalog.events.find(event => event.content_id === "episode:s1e22"); assert.ok(episode);
    catalog.events.push({ ...episode, air_at: "2026-01-01T22:00:00Z", badges: ["series_premiere", "toString"] });
    await activate(tv, "calendar"); await ready(tv, 4);
    const episodes = tv.page.locator('.calendar-event[data-content-id="episode:s1e22"]');
    assert.equal(await episodes.count(), 2);
    assert.notEqual(await episodes.nth(0).getAttribute("data-focus"), await episodes.nth(1).getAttribute("data-focus"));
    assert.match(await episodes.nth(0).getAttribute("aria-label") ?? "", /S2 · E2.*The Crossing.*8:00 AM.*FINALE/);
    assert.match(await episodes.nth(1).getAttribute("aria-label") ?? "", /9:00 AM.*PREMIERE/);
    assert.doesNotMatch(await episodes.nth(1).textContent() ?? "", /function/);
    await tv.page.locator('.calendar-event[data-content-id="season:s1:2"]').focus(); await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "season:2", "premiere season focus");
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.details-episodes [data-focus="episode:s1e21"]').waitFor();
    await tv.remote(40);
    assert.equal(await tv.focused(), "episode:s1e21", "premiere episode list");
    await tv.remote(10009); await ready(tv, 4);
    catalog.events = catalog.events.map(event => event.type === "episode" ? { ...event, season_number: undefined } : event).map(event => {
        const { season_number, ...rest } = event;
        return season_number === undefined ? rest : { ...rest, season_number };
    });
    await activate(tv, "filter:trending"); await ready(tv, 3);
    // The cached series paints first; the fresh series read, marked by its new extra, resolves the episode's season afterwards.
    catalog.extras = [{ content_id: "extra:1", kind: "featurette", title: "Making Of", duration_seconds: 90 }];
    const lateSeries = tv.fake.hold("/catalog/items/series%3As1");
    await tv.page.locator('.calendar-event[data-content-id="episode:s1e22"]').first().focus(); await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "next-episode", "cached episode context focuses Apple's primary action");
    lateSeries.release();
    await tv.page.locator(".details-extras").waitFor();
    assert.equal(await tv.focused(), "next-episode", "resolved episode context keeps Apple's primary action");
    await tv.page.locator('[data-focus="season:2"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.details-episodes [data-focus="episode:s1e22"]').waitFor();
    await tv.remote(40);
    assert.equal(await tv.focused(), "episode:s1e21", "explicit season Select resets resolved Calendar entry to the first episode");
});

async function openEpisodeFromCalendar(tv: Tv, contentId: string): Promise<void> {
    await activate(tv, "calendar"); await ready(tv, 3);
    await tv.page.locator(`.calendar-event[data-content-id="${contentId}"]`).first().focus(); await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.focused() === "next-episode", "episode context focuses Apple's primary action");
}

async function header(tv: Tv): Promise<{ readonly meta: string; readonly overview: string }> {
    return await tv.page.evaluate(() => ({ meta: document.querySelector(".browse-meta")?.textContent ?? "", overview: document.querySelector(".browse-overview")?.textContent ?? "" }));
}

// TVSeriesDetailView: an episode in the visit's context turns the hero to episode mode, and the season's suggested episode stands in when the season does not list it.
function replaceEpisodeEvent(catalog: FakeCalendar, withSeason: boolean): void {
    const base = catalog.events.find(event => event.content_id === "episode:s1e22"); assert.ok(base);
    const { season_number, ...bare } = base;
    catalog.events = catalog.events.filter(event => event !== base);
    catalog.events.push({ ...(withSeason ? base : bare), content_id: "episode:s1e99", episode_number: 9 });
}

calendarTest("a Calendar episode the season does not list opens Details with the suggested episode in the header", async (tv, catalog) => {
    replaceEpisodeEvent(catalog, true);
    await openEpisodeFromCalendar(tv, "episode:s1e99");
    await tv.eventually(async () => /Season 2.*Episode 1/.test((await header(tv)).meta) && /^Harbor Lights chapter 2\.1/.test((await header(tv)).overview), "episode header");
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').textContent(), "Play S2:E1");
    assert.equal(await tv.focused(), "next-episode");
});

calendarTest("a Calendar episode with no season number the season does not list opens Details with the suggested episode in the header", async (tv, catalog) => {
    replaceEpisodeEvent(catalog, false);
    await openEpisodeFromCalendar(tv, "episode:s1e99");
    await tv.eventually(async () => /Season 1.*Episode 1/.test((await header(tv)).meta) && /^Harbor Lights chapter 1\.1/.test((await header(tv)).overview), "episode header");
    assert.equal(await tv.focused(), "next-episode");
});

calendarTest("a Calendar episode only a neighbouring season lists opens Details with the suggested episode in the header", async (tv, catalog) => {
    catalog.events = catalog.events.map(event => event.content_id === "episode:s1e22" ? { ...event, season_number: 1 } : event);
    await openEpisodeFromCalendar(tv, "episode:s1e22");
    await tv.eventually(async () => /Season 1.*Episode 1/.test((await header(tv)).meta) && /^Harbor Lights chapter 1\.1/.test((await header(tv)).overview), "episode header");
    // The neighbouring season is read in the background; the header must not fall back to the series once it lands.
    await tv.eventually(async () => await tv.page.locator('.details-episodes [data-focus="episode:s1e22"]').count() === 1, "neighbouring season prefetched");
    await tv.jump(2000);
    assert.match((await header(tv)).meta, /Season 1.*Episode 1/);
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').textContent(), "Play S1:E1");
});

class EmptySeasonOneCalendar extends FakeCalendar {
    override route(method: string, path: string, profileId: string | undefined, body?: Record<string, unknown>): ReturnType<FakeCalendar["route"]> {
        const reply = super.route(method, path, profileId, body);
        if (reply?.status === 200 && new URL(path, "https://fake.invalid").pathname === "/catalog/series/series%3As1/seasons/1/episodes") return { ...reply, body: { ...(reply.body as Record<string, unknown>), items: [] } };
        return reply;
    }
}

calendarTest("an empty selected season keeps Play on the Calendar episode a neighbouring season lists", async (tv, catalog) => {
    catalog.events = catalog.events.map(event => event.content_id === "episode:s1e22" ? { ...event, season_number: 1 } : event);
    await openEpisodeFromCalendar(tv, "episode:s1e22");
    await tv.eventually(async () => await tv.page.locator('.details-episodes [data-focus="episode:s1e22"]').count() === 1, "neighbouring season prefetched");
    await tv.jump(2000);
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').textContent(), "Play S2:E2");
}, undefined, new EmptySeasonOneCalendar());

calendarTest("an empty selected season does not keep a Calendar episode nothing lists as the Play target", async (tv, catalog) => {
    replaceEpisodeEvent(catalog, true);
    catalog.events = catalog.events.map(event => event.content_id === "episode:s1e99" ? { ...event, season_number: 1 } : event);
    await openEpisodeFromCalendar(tv, "episode:s1e99");
    await tv.jump(2000);
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').textContent(), "Play S1:E1", "Play falls back to the series' own next episode");
}, undefined, new EmptySeasonOneCalendar());

calendarTest("a Calendar episode the season lists opens Details with its own header", async (tv) => {
    await openEpisodeFromCalendar(tv, "episode:s1e22");
    await tv.eventually(async () => /Season 2.*Episode 2/.test((await header(tv)).meta) && /^Harbor Lights chapter 2\.2/.test((await header(tv)).overview), "episode header");
});

calendarTest("Calendar-origin series refresh preserves a subsequently selected season and episode", async (tv, catalog) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await tv.page.locator('.calendar-event[data-content-id="season:s1:2"]').focus();
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('.details-episodes [data-focus="episode:s1e21"]').waitFor();
    await activate(tv, "season:1");
    await tv.page.locator('.details-episodes [data-focus="episode:s1e11"]').focus();
    await tv.page.evaluate(() => window.browseHarness.openItem("episode:s1e11"));
    await tv.page.locator('[data-view="item:episode:s1e11"]').waitFor();
    await tv.page.locator('[data-focus="more"]').click();
    await tv.page.locator('[data-focus="watched"]').click();
    await activate(tv, "more");
    await tv.eventually(async () => catalog.mutations.length === 1 && await tv.page.getByRole("button", { name: "Mark as Watched", exact: true }).count() === 1, "episode mutation confirmed");
    const refresh = tv.fake.hold("/catalog/items/series%3As1", true);
    await tv.remote(10009); await tv.remote(10009);
    await tv.page.locator('[data-view="item:series:s1"]').waitFor();
    const rail = await tv.page.locator('.details-episodes').elementHandle();
    assert.ok(rail);
    refresh.release();
    await tv.eventually(async () => await rail.evaluate(node => !node.isConnected), "accepted series refresh replaced the cached rail");
    await tv.page.getByText("Loading episodes…", { exact: true }).waitFor({ state: "hidden" });
    await tv.page.getByText("Refreshing episodes…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await tv.page.locator('[data-focus="season:1"]').getAttribute("aria-pressed"), "true", "refresh retains the user's selected season");
    assert.equal(await tv.page.locator('.details-episodes [data-focus="episode:s1e11"]').count(), 1);
    assert.equal(await tv.focused(), "next-episode");
});

calendarTest("cached Calendar series recovery preserves the user's season and focus", async tv => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await tv.page.locator('.calendar-event[data-content-id="season:s1:2"]').click();
    await tv.page.locator('.details-episodes [data-focus="episode:s1e21"]').waitFor();
    await tv.remote(10009);
    await tv.page.route("**/api/v2/**", route => route.abort("connectionrefused"));
    await tv.page.locator('.calendar-event[data-content-id="season:s1:2"]').click();
    await tv.page.locator('[data-focus="season:1"]').waitFor();
    // Arrow keys record that the viewer left Play. A click focuses the season without that record,
    // so the later recovery paint claims next-episode.
    await tv.remote(40);
    await tv.eventually(async () => (await tv.focused())?.startsWith("season:") === true, "season row");
    for (let step = 0; step < 4 && await tv.focused() !== "season:1"; step++) await tv.remote(37);
    await tv.remote(13);
    await tv.jump(35000);
    assert.equal(await tv.page.locator('[data-focus="season:1"]').getAttribute("aria-pressed"), "true");
    assert.equal(await tv.focused(), "season:1");
    await tv.page.unroute("**/api/v2/**");
    await tv.jump(35000);
    await tv.page.locator('.details-episodes [data-focus="episode:s1e11"]').waitFor();
    assert.equal(await tv.focused(), "season:1");
});

calendarTest("Calendar loading status leaves the origin shelf geometry unchanged on return", async (tv) => {
    await activate(tv, "calendar"); await ready(tv, 3); await activate(tv, "day:2025-12-29");
    const shelfTop = () => tv.page.locator('.browse [data-section="2025-12-29"]').evaluate(node => node.getBoundingClientRect().top + (node.closest(".skyline-content")?.scrollTop ?? 0));
    const before = await shelfTop(); await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0001"]').count() === 1, "Details");
    const held = tv.fake.hold("/calendar", true); await tv.remote(10009);
    await tv.page.locator('.calendar-event').first().waitFor();
    assert.equal(await shelfTop(), before, "a refresh status must not move event shelves above restored focus");
    held.release();
});

calendarTest("S-C1 Calendar updates Today across local midnight and a week boundary without moving the viewer", async (tv) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await activate(tv, "filter:everything"); await ready(tv, 32);
    await activate(tv, "day:2025-12-29");
    for (let index = 0; index < 29; index++) await tv.page.keyboard.press("ArrowRight");
    await tv.page.clock.runFor(260);
    const origin = await tv.focused();
    const position = () => tv.page.locator(".browse").evaluate(node => ({ top: node.querySelector(".skyline-content")?.scrollTop, left: node.querySelector('[data-section="2025-12-29"] .browse-row')?.scrollLeft }));
    const saved = await position(), count = reads(tv).length;
    assert.ok((saved.left ?? 0) > 0);
    assert.equal(await tv.page.locator('.calendar-day[aria-current="date"]').getAttribute("data-focus"), "day:2026-01-02");
    for (const day of [3, 5]) {
        await tv.jump(await tv.page.evaluate(day => new Date(2026, 0, day).getTime() - Date.now(), day));
        await tv.page.clock.runFor(260);
        const today = tv.page.locator('.calendar-day[aria-current="date"]');
        assert.equal(await today.count(), day === 3 ? 1 : 0);
        if (day === 3) assert.equal(await today.getAttribute("data-focus"), "day:2026-01-03");
        assert.equal(await tv.page.locator('[data-focus="today"]').count(), day === 3 ? 0 : 1);
        assert.equal(await tv.page.locator(".calendar-day").first().getAttribute("data-focus"), "day:2025-12-29");
        assert.equal(await tv.focused(), origin);
        assert.deepEqual(await position(), saved);
        assert.equal(reads(tv).length, count, "day rollover redraws the existing window without a read");
    }
});

async function homeDetails(tv: Tv, id = "movie:m0001"): Promise<void> {
    await activate(tv, "home");
    await tv.page.locator(`[data-section="recently_added"] [data-focus="${id}"]`).focus();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator(`.browse[data-view="item:${id}"]`).count() === 1
        && await tv.page.locator('[data-focus="watchlist"]').count() === 1
        && await tv.page.getByText("Loading personal actions.", { exact: true }).count() === 0
        && await tv.page.locator(".details-related-placeholder").count() === 0, "Home item Details");
}

calendarTest("S-C2 Calendar re-entry refreshes watched changes made through Home", async (tv, catalog) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    assert.equal(reads(tv).length, 1);
    await homeDetails(tv);
    await activate(tv, "more");
    await activate(tv, "watched");
    await activate(tv, "more");
    await tv.eventually(async () => catalog.watched && await tv.page.getByRole("button", { name: "Mark as Unwatched", exact: true }).count() === 1, "confirmed watched state");
    await tv.remote(10009);
    await tv.remote(10009);
    await activate(tv, "calendar"); await ready(tv, 3);
    assert.equal(reads(tv).length, 2);
    assert.match(await tv.page.locator('.calendar-event[data-content-id="movie:m0001"]').getAttribute("aria-label") ?? "", /Watched/);
});

for (const [action, id, expected] of [["favorites", "movie:m0001", 2], ["watchlist", "series:s1", 1]] as const) {
    calendarTest(`S-C2 Calendar Following re-entry refreshes ${action} changes through Home`, async (tv, catalog) => {
        if (action === "favorites") catalog.progress.delete(id);
        await activate(tv, "calendar"); await ready(tv, 3);
        await homeDetails(tv, id);
        if (action === "favorites") await activate(tv, "more");
        await tv.page.getByRole("button", { name: action === "favorites" ? "Remove from Favorites" : "Remove from watchlist", exact: true }).waitFor();
        await activate(tv, action);
        if (action === "favorites") await activate(tv, "more");
        await tv.eventually(async () => !(action === "favorites" ? catalog.favoriteIds : catalog.watchlistIds).has(id) && await tv.page.getByRole("button", { name: action === "favorites" ? "Add to Favorites" : "Add to watchlist", exact: true }).count() === 1, "confirmed membership removal");
        await tv.remote(10009);
        if (action === "favorites") await tv.remote(10009);
        await activate(tv, "calendar"); await ready(tv);
        assert.equal(reads(tv).length, 2);
        assert.equal(await tv.page.locator(".calendar-event").count(), expected);
    });
}

calendarTest("S-C2 Calendar re-entry refreshes playback completed through Home", async (tv, catalog) => {
    await activate(tv, "calendar"); await ready(tv, 3);
    await homeDetails(tv);
    await activate(tv, "start-over");
    assert.equal(await tv.page.evaluate(() => window.browseHarness.plays.length), 1);
    catalog.watched = true;
    await tv.page.evaluate(() => window.browseHarness.resume());
    await tv.eventually(async () => await tv.page.locator('.browse[data-view="item:movie:m0001"]:not([hidden])').count() === 1, "playback return");
    await tv.remote(10009);
    await activate(tv, "calendar"); await ready(tv, 3);
    assert.equal(reads(tv).length, 2);
    assert.match(await tv.page.locator('.calendar-event[data-content-id="movie:m0001"]').getAttribute("aria-label") ?? "", /Watched/);
});

for (const [start, nextDay, hours] of [["2026-04-04T13:00:00Z", "2026-04-06", 25], ["2026-10-03T14:00:00Z", "2026-10-05", 23]] as const) {
    // Set the date before sign-in: jumping months through pending refreshes tests auth instead of DST.
    calendarTest(`S-C1 Calendar redraw follows the ${hours}-hour Melbourne day`, async tv => {
        await tv.page.clock.pauseAt(await tv.page.evaluate(() => Date.now() + 1000));
        await activate(tv, "calendar"); await ready(tv, 0);
        const timing = await tv.page.evaluate(day => {
            const now = new Date();
            const next = new Date(now.getFullYear(), now.getMonth(), day).getTime();
            return { delay: next - now.getTime(), dayLength: next - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() };
        }, Number(nextDay.slice(-2)));
        assert.equal(timing.dayLength, hours * 60 * 60 * 1000);
        const count = reads(tv).length, origin = await tv.focused();
        await tv.jump(timing.delay - 1);
        assert.equal(await tv.page.locator('.calendar-day[aria-current="date"]').count(), 1);
        await tv.jump(1);
        assert.equal(await tv.page.locator('.calendar-day[aria-current="date"]').count(), 0);
        assert.equal(await tv.page.locator('[data-focus="today"]').count(), 1);
        assert.equal(await tv.focused(), origin);
        assert.equal(reads(tv).length, count);
    }, start);
}

calendarTest("S-C1 Calendar owns one day timer and cancels it on root exit and teardown", async tv => {
    await tv.page.evaluate(() => {
        const set = window.setTimeout, clear = window.clearTimeout;
        const timers = new Set<unknown>();
        Object.defineProperty(window, "setTimeout", { configurable: true, value: (handler: TimerHandler, ms?: number, ...args: unknown[]) => {
            const handle: unknown = Reflect.apply(set, window, [handler, ms, ...args]);
            if (ms !== undefined && ms > 60 * 60 * 1000) timers.add(handle);
            return handle;
        } });
        Object.defineProperty(window, "clearTimeout", { configurable: true, value: (handle: unknown) => {
            timers.delete(handle); Reflect.apply(clear, window, [handle]);
        } });
        Reflect.set(window, "calendarDayTimers", () => timers.size);
    });
    const count = () => tv.page.evaluate(() => (Reflect.get(window, "calendarDayTimers") as () => number)());
    await activate(tv, "calendar"); await ready(tv, 3);
    assert.equal(await count(), 1);
    await activate(tv, "filter:everything"); await ready(tv, 32);
    assert.equal(await count(), 1);
    await activate(tv, "home");
    assert.equal(await count(), 0);
    await activate(tv, "calendar"); await ready(tv, 32);
    assert.equal(await count(), 1);
    await tv.page.evaluate(() => window.browseHarness.destroy());
    assert.equal(await count(), 0);
    await tv.jump(await tv.page.evaluate(() => new Date(2026, 0, 3).getTime() - Date.now()));
    assert.equal(await tv.page.locator(".browse").count(), 0);
});

/** Chromium 108 maps en-GB `hour12: true` to hour cycle h11, so noon is "0:00 pm". This Chromium already resolves en-GB to h12. */
async function emulateChromium108EnglishHour(page: Tv["page"]): Promise<void> {
    await page.addInitScript(() => {
        const Native = Intl.DateTimeFormat;
        function DateTimeFormat(locales: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
            const requested = options === undefined ? undefined : { ...options };
            const localesMissing = locales === undefined || (Array.isArray(locales) && locales.length === 0);
            if (localesMissing && requested?.hour12 === true && requested.hourCycle === undefined && new Native().resolvedOptions().locale.toLowerCase().startsWith("en-gb")) {
                delete requested.hour12;
                requested.hourCycle = "h11";
            }
            return new Native(locales, requested);
        }
        DateTimeFormat.prototype = Native.prototype;
        DateTimeFormat.supportedLocalesOf = Native.supportedLocalesOf.bind(Native);
        Intl.DateTimeFormat = DateTimeFormat as unknown as typeof Intl.DateTimeFormat;
    });
}

for (const locale of ["en-GB", "en-AU"]) {
test(`Calendar air times use the app language under ${locale}`, async () => {
    const tv = await openTv(browser, { app: "browse", locale, prepare: emulateChromium108EnglishHour });
    try {
        const catalog = await start(tv);
        catalog.events.push(
            { content_id: "episode:noon", type: "episode", title: "Harbor Lights", series_id: "series:s1", season_number: 2, episode_number: 3, episode_title: "Noon", air_date: "2026-01-02", local_air_date: "2026-01-02", air_at: "2026-01-02T01:00:00Z", watched: false, badges: [] },
            { content_id: "episode:after-midnight", type: "episode", title: "Harbor Lights", series_id: "series:s1", season_number: 2, episode_number: 4, episode_title: "After midnight", air_date: "2026-01-02", local_air_date: "2026-01-02", air_time: "00:05", watched: false, badges: [] },
            { content_id: "episode:evening", type: "episode", title: "Harbor Lights", series_id: "series:s1", season_number: 2, episode_number: 5, episode_title: "Evening", air_date: "2026-01-02", local_air_date: "2026-01-02", air_time: "19:30", watched: false, badges: [] },
        );
        await activate(tv, "calendar");
        await ready(tv);
        const clock = (value: string): string => value.replace(/\s+/g, " ").trim();
        assert.equal(clock(await tv.page.locator('[data-content-id="episode:noon"] .calendar-time').innerText()), "12:00 PM");
        assert.equal(clock(await tv.page.locator('[data-content-id="episode:after-midnight"] .calendar-time').innerText()), "12:05 AM");
        assert.equal(clock(await tv.page.locator('[data-content-id="episode:evening"] .calendar-time').innerText()), "7:30 PM");
        assert.deepEqual(tv.console, []);
    } finally { await tv.page.context().close(); }
});
}

for (const mismatch of [false, true]) calendarTest(`Calendar keeps the known watched action after a ${mismatch ? "mismatched" : "failed"} item read`, async tv => {
    await activate(tv, "calendar"); await ready(tv, 3);
    const path = "/catalog/items/episode%3As1e22?image_size=large";
    tv.fake.script(path, mismatch ? { status: 200, body: fixture("get_catalog_item_ok") } : problem(404, "not_found", "Not found"));
    const before = tv.fake.requests.length;
    await tv.page.locator('.calendar-event[data-content-id="episode:s1e22"]').focus();
    await tv.down(13); await tv.jump(650); await tv.up(13);
    await tv.eventually(async () => tv.fake.requests.length > before && tv.pendingReplies === 0 && await tv.page.locator(".card-menu-loading").count() === 0, "Calendar item read settled");
    assert.deepEqual(tv.fake.requests.slice(before).filter(r => r.path.startsWith("/catalog/items/")).map(r => r.path), [path]);
    assert.equal(await tv.page.getByRole("alertdialog").count(), 0);
    assert.deepEqual(await tv.page.getByRole("menuitem").allInnerTexts(), ["Mark as Watched"]);
    assert.equal(await tv.focused(), "watched");
});
