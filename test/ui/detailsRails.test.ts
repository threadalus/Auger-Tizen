// Details seasons, episodes and lower rails against Apple TV (silo-apple 85679e7, tvOS); issue #398.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Browser } from "playwright";
import { CARD_PRESENTATION_KEY } from "../../src/contracts/v2/settings.ts";
import { shiftDay } from "../../src/ui/calendarState.ts";
import { FakeDetails } from "../native/support/fakeDetails.ts";
import { FakeSettings } from "../native/support/fakeSettings.ts";
import { afterPaint, suiteBrowser, openTv, pauseTvClock, readLive, type Tv } from "./support/tv.ts";
import { assertPressedLook } from "./support/pressed.ts";

const browser = suiteBrowser();
after(async () => { await browser.close(); });

function railTest(name: string, body: (tv: Tv, details: FakeDetails) => Promise<void>, size?: "compact" | "standard" | "large"): void {
    test(name, async () => {
        // en-AU, as on the TV and in the Apple TV capture ("16 Oct 2018").
        const tv = await openTv(browser, { app: "browse", locale: "en-AU" });
        const details = new FakeDetails();
        tv.fake.catalog = details;
        if (size !== undefined) new FakeSettings(tv.fake).profile().set(CARD_PRESENTATION_KEY, { poster_size: size, caption: "title_metadata" });
        try {
            await tv.page.evaluate(() => window.browseHarness.connect());
            await tv.eventually(async () => tv.fake.devices.size > 0, "device code");
            tv.fake.approve([...tv.fake.devices.keys()][0] ?? "");
            await tv.jump(5000);
            await tv.eventually(() => tv.page.evaluate(() => window.browseHarness.loginPhase === "signed_in"), "login");
            await tv.page.evaluate(() => window.browseHarness.selectProfile("p-owner"));
            await tv.page.evaluate(() => window.browseHarness.mount());
            await body(tv, details);
            assert.deepEqual(tv.console, []);
        } finally { await tv.page.context().close(); }
    });
}

const SERIES = '[data-section="recently_added"] [data-focus="series:s1"]';
const MOVIE = '[data-section="recently_added"] [data-focus="movie:m0001"]';

/** Replaces the series' seasons and gives each season five episodes. */
async function routeSeasons(tv: Tv, details: FakeDetails, seasons: readonly { number: number; title: string; played?: boolean }[], episode: (number: number, index: number) => Record<string, unknown> = () => ({})): Promise<void> {
    const listed = details.route("GET", "/catalog/series/series%3As1/seasons", "p-owner")?.body as { items: Record<string, unknown>[] };
    const episodes = details.route("GET", "/catalog/series/series%3As1/seasons/1/episodes", "p-owner")?.body as { items: Record<string, unknown>[] };
    await tv.page.route("**/api/v2/catalog/series/series%3As1/seasons?**", route => route.fulfill({ json: { items: seasons.map(season => ({ ...listed.items[0], content_id: `season:${season.number}`, season_number: season.number, title: season.title, episode_count: 5, user_data: { played: season.played === true } })) } }));
    await tv.page.route("**/api/v2/catalog/series/series%3As1/seasons/*/episodes?**", route => {
        const number = Number(/seasons\/(\d+)\/episodes/.exec(route.request().url())?.[1]);
        return route.fulfill({ json: { items: Array.from({ length: 5 }, (_, index) => ({ ...episodes.items[0], content_id: `episode:rail:${number}:${index}`, season_number: number, episode_number: index + 1, ...episode(number, index) })) } });
    });
}

railTest("season pills match Apple TV's text, padding and spacing", async (tv, details) => {
    await routeSeasons(tv, details, Array.from({ length: 8 }, (_, index) => ({ number: index + 1, title: `Season ${index + 1}` })));
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
    const pills = await tv.page.locator(".details-season-chips .browse-button").evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect(), style = getComputedStyle(node);
        return { left: box.left, right: box.right, height: box.height, color: style.color, size: style.fontSize, weight: style.fontWeight, border: style.borderTopWidth };
    }));
    assert.equal(pills.length, 8);
    // Apple TV capture, The Rookie: Season 1 to Season 8 spans x100 to x1297.
    assert.ok(Math.abs(pills[0]!.left - 100) <= 2, `first pill starts at ${pills[0]!.left}`);
    assert.ok(Math.abs(pills[7]!.right - 1297) <= 2, `last pill ends at ${pills[7]!.right}`);
    for (const pill of pills) {
        assert.equal(pill.height, 52);
        assert.equal(pill.border, "0px");
        assert.equal(pill.size, "21.307px");
        assert.equal(pill.color, "rgb(255, 255, 255)");
    }
    assert.deepEqual(pills.map(pill => pill.weight), ["600", "500", "500", "500", "500", "500", "500", "500"]);
    for (let index = 1; index < pills.length; index++) assert.ok(Math.abs(pills[index]!.left - pills[index - 1]!.right - 12) < 0.5, "12pt between pills");
});

railTest("episode captions use Apple TV's code, date line, still and watched styling", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }], (_number, index) => ({ title: index === 1 ? "" : `Episode ${index + 1}`, air_date: "2018-10-16", runtime: 43, user_data: { played: index === 2 } }));
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:rail:1:4"]').waitFor();
    await tv.jump(500);
    const card = (index: number) => tv.page.locator(`[data-focus="episode:rail:1:${index}"]`);
    // EpisodeCardCaption.railTitle: just the code when the episode has no title.
    assert.equal(await card(1).locator(".browse-card-title").innerText(), "S01E02");
    assert.equal(await card(3).locator(".browse-card-title").innerText(), "S01E04 · Episode 4");
    const meta = await card(3).locator(".details-episode-meta").evaluate(node => {
        const style = getComputedStyle(node), range = document.createRange();
        range.selectNodeContents(node);
        return { text: node.textContent, size: style.fontSize, weight: style.fontWeight, space: style.whiteSpace, width: range.getBoundingClientRect().width };
    });
    assert.equal(meta.text, "16 Oct 2018  ·  43m");
    assert.deepEqual([meta.size, meta.weight, meta.space], ["16.4645px", "500", "pre"]);
    // The Apple TV capture draws "16 Oct 2018  ·  43m" 150-152px wide.
    assert.ok(Math.abs(meta.width - 151) <= 2, `date line is ${meta.width}px wide`);
    const still = await card(2).locator(".browse-art").evaluate(node => {
        const dim = node.querySelector(".details-episode-dim"), badge = node.querySelector(".browse-watched");
        const box = node.getBoundingClientRect(), badgeBox = badge?.getBoundingClientRect();
        return { radius: getComputedStyle(node).borderTopLeftRadius, shadow: getComputedStyle(node).boxShadow, dim: dim === null ? null : getComputedStyle(dim).backgroundColor, inset: badgeBox === undefined ? null : [box.right - badgeBox.right, badgeBox.top - box.top] };
    });
    assert.deepEqual(still, { radius: "18px", shadow: "none", dim: "rgba(0, 0, 0, 0.35)", inset: [9, 9] });
    assert.equal(await card(3).locator(".details-episode-dim").count(), 0, "an unwatched still is not dimmed");
});

railTest("a loading season holds the rail with Apple TV's four skeleton cards", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    let release: (() => Promise<void>) | undefined;
    await tv.page.route("**/api/v2/catalog/series/series%3As1/seasons/1/episodes?**", route => { release = () => route.fallback(); });
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator(".details-episodes-placeholder").waitFor();
    // The removed sentence was a status line; the Play button may still read "Loading episodes…" until its target lands.
    assert.equal(await tv.page.locator(".browse-text", { hasText: "Loading episodes…" }).count(), 0, "no loading sentence under the pills");
    const skeleton = await tv.page.evaluate(() => {
        const row = document.querySelector<HTMLElement>(".details-episodes-placeholder");
        if (row === null) throw new Error("missing episode placeholder");
        const box = (node: Element | null) => { const rect = node?.getBoundingClientRect(); return rect === undefined ? null : [rect.width, rect.height]; };
        const card = row.querySelector(".details-episode-placeholder"), still = card?.querySelector(".details-episode-placeholder-still");
        const second = row.querySelectorAll(".details-episode-placeholder")[1];
        return {
            cards: row.querySelectorAll(".details-episode-placeholder").length,
            height: row.getBoundingClientRect().height,
            hidden: row.getAttribute("aria-hidden"),
            still: box(still ?? null), radius: still === null || still === undefined ? null : getComputedStyle(still).borderTopLeftRadius, fill: still === null || still === undefined ? null : getComputedStyle(still).backgroundColor,
            left: still?.getBoundingClientRect().left, spacing: (second?.getBoundingClientRect().left ?? 0) - (card?.getBoundingClientRect().right ?? 0),
            title: box(card?.querySelector(".details-episode-placeholder-title") ?? null), titleFill: getComputedStyle(card!.querySelector(".details-episode-placeholder-title")!).backgroundColor,
            meta: box(card?.querySelector(".details-episode-placeholder-meta") ?? null), metaFill: getComputedStyle(card!.querySelector(".details-episode-placeholder-meta")!).backgroundColor,
        };
    });
    // TVEpisodeRailPlaceholder at the standard size: 360x200 stills 40 apart, radius 18, siloSurfaceElevated, at horizontalInset 100.
    assert.deepEqual(skeleton, { cards: 4, height: 298, hidden: "true", still: [360, 200], radius: "18px", fill: "rgb(21, 23, 28)", left: 100, spacing: 40, title: [112, 15], titleFill: "rgba(255, 255, 255, 0.22)", meta: [84, 13], metaFill: "rgba(255, 255, 255, 0.16)" });
    const railHeight = () => tv.page.evaluate(() => document.querySelector<HTMLElement>(".details-series-rail")?.getBoundingClientRect().height ?? null);
    let reserved: number | undefined;
    await tv.eventually(async () => {
        const height = await railHeight();
        if (height === 298) reserved = height;
        return reserved !== undefined;
    }, "reserved rail layout");
    await release?.();
    await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
    assert.equal(await tv.page.locator(".details-episodes-placeholder").count(), 0);
    await tv.eventually(async () => (await railHeight()) === reserved, "reserved rail remains stable");
    assert.equal(await railHeight(), reserved, "the reserved height keeps the rails below still");
});

railTest("an empty season reads No episodes available in the reserved rail height", async (tv, details) => {
    // A loaded empty season is crossed, so only a window with no episodes at all is empty (SeriesEpisodeWindow).
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    await tv.page.route("**/api/v2/catalog/series/series%3As1/seasons/1/episodes?**", route => route.fulfill({ json: { items: [] } }));
    await tv.page.locator(SERIES).first().click();
    const empty = tv.page.locator(".details-episodes-empty");
    await empty.waitFor();
    assert.equal(await tv.page.getByText("This season has no episodes yet.", { exact: true }).count(), 0);
    // Trailers and ratings can repaint Details between finding the message and measuring it.
    const shown = await readLive(tv, () => {
        const node = document.querySelector(".details-episodes-empty");
        if (!node) return null;
        const style = getComputedStyle(node), box = node.getBoundingClientRect();
        return { text: node.textContent, size: style.fontSize, color: style.color, height: box.height, left: box.left + parseFloat(style.paddingLeft) };
    }, undefined, value => value.height > 0, "the empty season message");
    assert.deepEqual(shown, { text: "No episodes available", size: "21.307px", color: "rgba(237, 237, 237, 0.6)", height: 298, left: 100 });
});

railTest("a series without seasons keeps the pill row and reads No episodes available", async (tv, details) => {
    await routeSeasons(tv, details, []);
    await tv.page.locator(SERIES).first().click();
    const empty = tv.page.locator(".details-episodes-empty");
    await empty.waitFor();
    assert.equal(await tv.page.getByText("This series has no seasons yet.", { exact: true }).count(), 0);
    // Loaded and empty, Apple's four placeholder pills keep their 60pt row at opacity 0.
    assert.deepEqual(await tv.page.locator(".details-season-placeholders").evaluate(row => ({ height: row.getBoundingClientRect().height, visibility: getComputedStyle(row).visibility, pills: [...row.children].map(pill => { const box = pill.getBoundingClientRect(); return [box.width, box.height, getComputedStyle(pill).borderTopLeftRadius]; }) })),
        { height: 60, visibility: "hidden", pills: Array.from({ length: 4 }, () => [170, 48, "10px"]) });
});

railTest("season pills sort by number with Specials last and fall back to Apple's labels", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 0, title: "" }, { number: 2, title: "" }, { number: 1, title: "Pilot Season" }, { number: 2, title: "Duplicate" }]);
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="season:1"]').waitFor();
    assert.deepEqual(await tv.page.locator(".details-season-chips .browse-button").allInnerTexts(), ["Pilot Season", "Season 2", "Specials"]);
});

railTest("a focused season pill takes Apple's shadow and an unselected one turns white after 70ms", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }, { number: 2, title: "Season 2" }]);
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
    const style = (season: number) => tv.page.locator(`[data-focus="season:${season}"]`).evaluate(node => { const computed = getComputedStyle(node); return { shadow: computed.boxShadow, delay: computed.transitionDelay }; });
    // Read in the same task as the focus: the 70ms season activation selects the pill soon after.
    assert.equal(await tv.page.locator('[data-focus="season:2"]').evaluate(node => { (node as HTMLElement).focus(); return node.getAttribute("aria-pressed") === "false" ? getComputedStyle(node).transitionDelay : "selected"; }), "0.07s");
    await tv.eventually(async () => (await style(2)).shadow === "rgba(0, 0, 0, 0.28) 0px 4px 20px 0px", "TVSeriesModeTabStyle focused shadow");
    await tv.page.locator('[data-focus="season:2"][aria-pressed="true"]').waitFor();
    assert.equal((await style(2)).delay, "0s", "the selected pill paints white at once");
    assert.equal((await style(1)).shadow, "none");
});

const LOCAL_TRAILER = { content_id: "extra:1", title: "Official Trailer", kind: "trailer", duration: 90 };
const BOX_SET = {
    id: "1241", library_id: "12", title: "Harry Potter Collection", overview: "Wizards.", poster_url: "/art/potter.svg", movie_count: 2, played_count: 0, first_year: 2001, last_year: 2002,
    items: [{ content_id: "movie:m0001", type: "movie", title: "Philosopher's Stone", year: 2001, poster_url: "/art/hp1.svg" }, { content_id: "movie:m0002", type: "movie", title: "Chamber of Secrets", year: 2002, poster_url: "/art/hp2.svg" }],
};

/** The Last Signal with a local trailer, a box set and the given cast. */
async function routeMovie(tv: Tv, details: FakeDetails, change: (body: Record<string, unknown>) => Record<string, unknown> = body => body): Promise<void> {
    details.searchCapabilities = { ...details.searchCapabilities, box_sets: true };
    const body = details.route("GET", "/catalog/items/movie%3Am0001", "p-owner")?.body as Record<string, unknown>;
    await tv.page.route("**/api/v2/catalog/items/movie%3Am0001?**", route => route.fulfill({ json: change({ ...body, extras: [LOCAL_TRAILER] }) }));
    await tv.page.route("**/api/v2/catalog/items/movie%3Am0001/box-set?**", route => route.fulfill({ json: { box_set: BOX_SET } }));
}

const headings = (tv: Tv): Promise<string[]> => tv.page.locator(".browse > .browse-section-title, .details-facts > .browse-section-title").allInnerTexts();

railTest("movie sections follow Apple TV's order and lower-rail radii", async (tv, details) => {
    await routeMovie(tv, details);
    await tv.page.locator(MOVIE).first().click();
    await tv.page.locator('.box-set-row [data-focus="box-set-explore"]').waitFor();
    await tv.page.locator('[data-detail-section="related"] .browse-card').first().waitFor();
    assert.deepEqual(await headings(tv), ["Cast & Crew", "Trailers & More", "Harry Potter Collection", "Related Movies", "Details"]);
    // A late answer repaints the rails; a style read of a node that has just been replaced reports an empty value, so read until it holds one.
    const radius = async (selector: string): Promise<string> => {
        let value = "";
        await tv.eventually(async () => { value = await tv.page.locator(selector).first().evaluate(node => getComputedStyle(node).borderTopLeftRadius).catch(() => ""); return value !== ""; }, `${selector} radius`);
        return value;
    };
    assert.equal(await radius(".box-set-row .browse-card:not(.skyline-explore) .browse-art"), "12px");
    assert.equal(await radius(".box-set-row .skyline-explore .browse-art"), "12px");
    await tv.page.locator(".details-facts-table").focus();
    assert.equal(await tv.page.locator(".details-facts-table").evaluate(node => getComputedStyle(node, "::before").borderTopLeftRadius), "8px");
});

for (const [size, width] of [["compact", 189.2], ["large", 264]] as const) railTest(`the box set row scales its cards at the ${size} card size`, async (tv, details) => {
    await routeMovie(tv, details);
    await tv.page.locator(MOVIE).first().click();
    await tv.page.locator('.box-set-row [data-focus="box-set-explore"]').waitFor();
    // Later answers (watchlist and favorites membership, settings) repaint Details and replace the row. locator.evaluateAll
    // finds the cards and measures them in separate browser turns, so a repaint between the two measures detached cards
    // as 0 px. Find and measure them in one turn.
    const boxes = await tv.page.evaluate(() => [...document.querySelectorAll(".box-set-row .browse-art")].map(node => { const box = node.getBoundingClientRect(); return [box.width, box.height]; }));
    // TVMediaCard.artworkSize: 220 times 0.86 or 1.2, with a 2:3 poster; Explore all takes the same size.
    assert.equal(boxes.length, 3);
    for (const [w, h] of boxes) { assert.ok(Math.abs(w! - width) < 0.05, `card ${w}px wide`); assert.ok(Math.abs(h! - width * 1.5) < 0.25, `card ${h}px tall`); }
}, size);

// CardWatchStatus sizes from the poster it sits on (CardWatchStatus.swift:29-30, :58): 22 and 8 points at 185 wide.
// TVBoxSetRow draws 220-wide TVMediaCards scaled by the card size (TVBoxSetRow.swift:20,48); the box set page's grid
// is 220 wide (BoxSetDetailView.swift:246) and does not scale here (browse.css box-set-grid).
railTest("the box set row and page size the watched check from their own posters", async (tv, details) => {
    await routeMovie(tv, details);
    const watched = { ...BOX_SET, items: BOX_SET.items.map(item => ({ ...item, user_state: { played: item.content_id === "movie:m0002" } })) };
    await tv.page.route("**/api/v2/catalog/items/movie%3Am0001/box-set?**", route => route.fulfill({ json: { box_set: watched } }));
    await tv.page.route("**/api/v2/catalog/box-sets/1241?**", route => route.fulfill({ json: watched }));
    const measure = (scope: string) => tv.page.evaluate(scope => {
        const art = document.querySelector(`${scope} [data-focus="movie:m0002"] .browse-art`), mark = art?.querySelector(".card-watch-status-played");
        if (art === null || art === undefined || mark === null || mark === undefined) return undefined;
        const a = art.getBoundingClientRect(), m = mark.getBoundingClientRect();
        return { poster: a.width, size: m.width, inset: a.right - m.right };
    }, scope);
    await tv.page.locator(MOVIE).first().click();
    await tv.page.locator('.box-set-row [data-focus="movie:m0002"] .card-watch-status-played').waitFor();
    const row = await measure(".box-set-row");
    assert.ok(row !== undefined && Math.abs(row.poster - 264) < 0.05, `row poster ${row?.poster}`);
    assert.ok(Math.abs(row.size - 22 * 264 / 185) < 0.05, `row check ${row.size}px`);
    assert.ok(Math.abs(row.inset - 8 * 264 / 185) < 0.05, `row inset ${row.inset}px`);
    await tv.page.locator('.box-set-row [data-focus="box-set-explore"]').click();
    await tv.page.locator('.box-set-grid [data-focus="movie:m0002"] .card-watch-status-played').waitFor();
    const page = await measure(".box-set-grid");
    assert.ok(page !== undefined && page.poster === 220, `page poster ${page?.poster}`);
    assert.ok(Math.abs(page.size - 22 * 220 / 185) < 0.05, `page check ${page.size}px`);
    assert.ok(Math.abs(page.inset - 8 * 220 / 185) < 0.05, `page inset ${page.inset}px`);
}, "large");

railTest("an empty facts list keeps the Details header, and a credit without a character has no role line", async (tv, details) => {
    await routeMovie(tv, details, body => ({ ...body, cast: [{ person_id: "7", name: "River Vale", character: "Alex", order: 0 }, { name: "Morgan Lane", character: "", order: 1 }], crew: [], studios: [], countries: [], original_language: undefined, genres: [], release_date: undefined, premiere_date: undefined, year: undefined }));
    await tv.page.locator(MOVIE).first().click();
    await tv.page.locator('.box-set-row [data-focus="box-set-explore"]').waitFor();
    assert.equal(await tv.page.locator(".details-facts > .browse-section-title").innerText(), "Details");
    assert.deepEqual(await tv.page.locator(".details-people .browse-card").evaluateAll(cards => cards.map(card => card.querySelectorAll(".browse-card-subtitle").length)), [1, 0]);
});

/** Opens the movie with its box set and Related loaded, then focuses the first Trailers & More card. */
async function focusTrailers(tv: Tv, details: FakeDetails): Promise<void> {
    await routeMovie(tv, details);
    await tv.page.locator(MOVIE).first().click();
    await tv.page.locator('.box-set-row [data-focus="box-set-explore"]').waitFor();
    await tv.page.locator('[data-detail-section="related"] .browse-card').first().waitFor();
    await tv.page.evaluate(() => document.fonts.ready);
    await tv.page.locator(".details-extras [data-focus]").first().focus();
    await tv.jump(500);
}

const boxSetPlace = (tv: Tv) => tv.page.evaluate(() => {
    const page = document.querySelector<HTMLElement>(".browse"), row = document.querySelector(".box-set-row");
    return { heading: row?.previousElementSibling?.getBoundingClientRect().top ?? NaN, scroll: page?.scrollTop ?? NaN, focused: row?.contains(document.activeElement) === true };
});

// TVMovieDetailView.swift:111-115,140-143 and TVDetailFocusScroll.swift:81 centre the box set section like Related:
// the same header, spacing and 12pt-padded rail of 220-wide TVMediaCards (TVBoxSetRow.swift:20-27,67), so the same heading.
for (const size of ["compact", "standard", "large"] as const) railTest(`Down into the box set row centres its section like Apple TV at the ${size} card size`, async (tv, details) => {
    const growth = 330 * ({ compact: 0.86, standard: 1, large: 1.2 })[size] - 330 * 0.86;
    await focusTrailers(tv, details);
    await tv.remote(40); await tv.jump(500);
    const landed = await boxSetPlace(tv);
    assert.ok(landed.focused, "Down enters the box set row");
    assert.equal(await tv.focused(), "movie:m0001", "on the film on screen");
    assert.ok(Math.abs(landed.heading - (321 - growth / 2)) <= 2, `heading ${landed.heading} target ${321 - growth / 2}`);
    // onChange(of: focusedPosterRailId) fires once per rail entry; moving along the row does not scroll again or fetch.
    const reads = tv.fake.requests.length;
    await tv.remote(39); await tv.jump(500);
    assert.equal(await tv.focused(), "movie:m0002");
    assert.equal((await boxSetPlace(tv)).scroll, landed.scroll);
    assert.equal(tv.fake.requests.length, reads, "horizontal focus does not fetch");
    // Up from Related enters the box set again and takes the same centred place.
    await tv.remote(40); await tv.jump(500);
    await tv.remote(38); await tv.jump(500);
    const back = await boxSetPlace(tv);
    assert.ok(back.focused, "Up from Related enters the box set row");
    assert.ok(Math.abs(back.heading - (321 - growth / 2)) <= 2, `Up heading ${back.heading}`);
}, size);

// TVDetailFocusScroll.swift:57,102-104: withAnimation(.easeInOut(duration: 0.45)) { scrollTo(id, anchor: .center) }.
railTest("the box set centring scroll takes Apple's 0.45 s ease-in-out", async (tv, details) => {
    await focusTrailers(tv, details);
    await pauseTvClock(tv);
    const from = (await boxSetPlace(tv)).scroll;
    await tv.remote(40);
    await tv.page.clock.runFor(225);
    const middle = (await boxSetPlace(tv)).scroll;
    await tv.page.clock.runFor(300);
    const to = (await boxSetPlace(tv)).scroll;
    assert.ok(to - from > 100, `scrolled from ${from} to ${to}`);
    // easeInOut is symmetric, so half the duration is half the distance; a 0.2 s ease-out would already be done.
    const fraction = (middle - from) / (to - from);
    assert.ok(Math.abs(fraction - 0.5) <= 0.06, `halfway fraction ${fraction}`);
});

railTest("Cast and Related always enter on their first card", async (tv, details) => {
    await routeMovie(tv, details);
    await tv.page.locator(MOVIE).first().click();
    const people = tv.page.locator(".details-people [data-focus]");
    await people.nth(1).waitFor();
    await tv.page.locator('[data-detail-section="related"] .browse-card').nth(2).waitFor();
    // A late answer reorders or replaces the rails, so the first card read below would not be the one a press lands on; wait for them to settle.
    await tv.eventually(async () => tv.pendingReplies <= tv.fake.heldReplies, "Details answers delivered");
    await afterPaint(tv);
    await people.nth(1).focus();
    await tv.remote(38);
    assert.equal(await tv.page.locator(".details-people :focus").count(), 0, "Up leaves the cast rail");
    await tv.remote(40);
    assert.equal(await tv.focused(), await people.first().getAttribute("data-focus"), "Down re-enters the cast rail on the first person");
    const related = tv.page.locator('[data-detail-section="related"] .browse-card');
    await related.nth(2).focus();
    await tv.remote(38);
    assert.equal(await tv.page.locator('[data-detail-section="related"] :focus').count(), 0, "Up leaves the related rail");
    await tv.remote(40);
    assert.equal(await tv.focused(), await related.first().getAttribute("data-focus"), "Down re-enters the related rail on the first title");
});

railTest("Related loads behind four 220x330 placeholders and then shows twelve titles", async (tv, details) => {
    let release: (() => Promise<void>) | undefined, limit: string | null = null;
    await tv.page.route("**/api/v2/recommendations/similar/**", route => {
        limit = new URL(route.request().url()).searchParams.get("limit");
        release = () => route.fulfill({ json: { items: Array.from({ length: 15 }, (_, index) => index === 3 ? { content_id: "movie:m0001", type: "movie", title: "The Last Signal" } : { content_id: `movie:r${index}`, type: "movie", title: `Related ${index}` }) } });
    });
    await tv.page.locator(MOVIE).first().click();
    const placeholders = tv.page.locator(".details-related-placeholder");
    await placeholders.first().waitFor();
    assert.equal(await tv.page.getByText("Loading related titles.", { exact: true }).count(), 0, "no loading sentence");
    // One read in the page: a repaint can replace the placeholders between a locator query and its evaluation.
    const read = () => tv.page.evaluate(() => [...document.querySelectorAll(".details-related-placeholder")].map(node => { const box = node.getBoundingClientRect(), style = getComputedStyle(node); return [box.width, box.height, style.borderTopLeftRadius, style.backgroundColor]; }));
    await tv.eventually(async () => (await read()).length === 4 && (await read()).every(([width]) => width === 220), "four laid-out placeholders");
    assert.deepEqual(await read(), Array.from({ length: 4 }, () => [220, 330, "12px", "rgb(21, 23, 28)"]));
    assert.equal(limit, "12", "TVSimilarRail asks for 12");
    await release?.();
    await tv.page.locator('[data-detail-section="related"] .browse-card').first().waitFor();
    // TVSimilarRail keeps the server's first 12, including the title on screen.
    assert.deepEqual(await tv.page.locator('[data-detail-section="related"] .browse-card').evaluateAll(cards => cards.map(card => card.getAttribute("data-focus"))),
        Array.from({ length: 12 }, (_, index) => index === 3 ? "movie:m0001" : `movie:r${index}`));
}, "large");

railTest("a related pick replaces a page a related pick opened, so Back skips it", async (tv) => {
    // Each movie's similar list: the title on screen, the movie under it, then two others.
    const similar: Record<string, string[]> = { "movie%3Am0001": ["movie:m0004", "movie:m0005"], "movie%3Am0004": ["movie:m0004", "movie:m0001", "movie:m0005"], "movie%3Am0005": ["movie:m0006"], "movie%3Am0006": ["movie:m0004"] };
    await tv.page.route("**/api/v2/recommendations/similar/**", route => {
        const id = /similar\/([^?]+)/.exec(route.request().url())?.[1] ?? "";
        return route.fulfill({ json: { items: (similar[id] ?? []).map(content => ({ content_id: content, type: "movie", title: content })) } });
    });
    const view = () => tv.page.evaluate(() => document.querySelector(".browse")?.getAttribute("data-view") ?? null);
    const showing = (name: string) => tv.eventually(async () => await view() === name, `the ${name} view`);
    const pick = async (id: string) => { const card = tv.page.locator(`[data-detail-section="related"] [data-focus="${id}"]`); await card.waitFor(); await card.click(); };
    await tv.page.locator(MOVIE).first().click();
    await showing("item:movie:m0001");
    // A to B to C: Back from C returns to A.
    await pick("movie:m0005");
    await showing("item:movie:m0005");
    await pick("movie:m0006");
    await showing("item:movie:m0006");
    await tv.remote(10009);
    await showing("item:movie:m0001");
    // From B, the title already showing opens nothing, and A goes back to A.
    await pick("movie:m0004");
    await showing("item:movie:m0004");
    await pick("movie:m0004");
    await tv.jump(500);
    assert.equal(await view(), "item:movie:m0004");
    await pick("movie:m0001");
    await showing("item:movie:m0001");
    await tv.remote(10009);
    await tv.eventually(async () => !(await view() ?? "").startsWith("item:"), "Back from A leaves Details: B was not kept under it");
});

railTest("holding Select on a season pill offers only Mark Season Watched or Unwatched", async (tv, details) => {
    await tv.page.locator(SERIES).first().click();
    const pill = tv.page.locator('[data-focus="season:1"]');
    await tv.page.locator('[data-focus^="episode:"]').first().waitFor();
    await pill.focus();
    await tv.page.keyboard.down("Enter");
    await tv.jump(400);
    await tv.down(13, false);
    await tv.jump(250);
    await tv.page.keyboard.up("Enter");
    const menu = tv.page.getByRole("menu");
    await menu.getByRole("menuitem", { name: "Mark Season Unwatched", exact: true }).waitFor();
    assert.deepEqual(await menu.locator(".card-menu-label").allInnerTexts(), ["Mark Season Unwatched"]);
    await tv.remote(10009);
    await tv.eventually(async () => await menu.count() === 0, "Back dismisses the menu");
    assert.equal(await tv.focused(), "season:1");
    await pill.focus(); await tv.down(13); await tv.jump(650); await tv.up(13);
    const before = details.mutations.length;
    await menu.getByRole("menuitem", { name: "Mark Season Unwatched", exact: true }).click();
    await tv.eventually(async () => await menu.count() === 0, "choosing the row closes the menu");
    await tv.eventually(async () => details.mutations.length > before, "season watched change sent");
});

railTest("a related episode keeps its season when it replaces a related page, and is not the series on screen", async (tv) => {
    const episode = { content_id: "episode:s1e21", type: "episode", series_id: "series:s1", season_number: 2, episode_number: 1, title: "Harbor Lights chapter 2.1" };
    const similar: Record<string, Record<string, unknown>[]> = { "movie%3Am0001": [{ content_id: "series:s1", type: "series", title: "Harbor Lights" }], "series%3As1": [episode] };
    await tv.page.route("**/api/v2/recommendations/similar/**", route => route.fulfill({ json: { items: similar[/similar\/([^?]+)/.exec(route.request().url())?.[1] ?? ""] ?? [] } }));
    const view = () => tv.page.evaluate(() => document.querySelector(".browse")?.getAttribute("data-view") ?? null);
    await tv.page.locator(MOVIE).first().click();
    const series = tv.page.locator('[data-detail-section="related"] [data-focus="series:s1"]');
    await series.waitFor();
    await series.click();
    await tv.eventually(async () => await view() === "item:series:s1", "series from Related");
    const related = tv.page.locator('[data-detail-section="related"] .browse-card').first();
    await related.waitFor();
    await related.click();
    // An episode of the series on screen opens that series in its season: a different title, so it replaces the page.
    await tv.page.locator('[data-focus="season:2"][aria-pressed="true"]').waitFor();
    await tv.remote(10009);
    await tv.eventually(async () => await view() === "item:movie:m0001", "Back returns to the movie the rail started from");
});

// silo-apple dce56e3c, tvOS only. TVSeriesModeTabStyle (TVSeriesDetailView.swift:1291): 0.98, snapped, no focus scale.
// TVAnchoredEpisodeButtonStyle (TVEpisodeRail.swift:477-481): opacity 0.96 over easeOut 0.12 s; it takes no 0.97 art scale
// (`tvCardLift(isFocused:)` is called without isPressed, TVEpisodeRail.swift:~506, TVCardFocusStyle.swift:158).
for (const reduced of [false, true]) {
    railTest(`a season pill snaps to 0.98 on held Select (reduced motion: ${reduced})`, async (tv, details) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }, { number: 2, title: "Season 2" }]);
        await tv.page.locator(SERIES).first().click();
        await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
        await assertPressedLook(tv, tv.page.locator('[data-focus="season:2"]'), { focusScale: 1, heldScale: 0.98, heldOpacity: 1 }, reduced);
    });
    railTest(`an anchored episode card dims to 0.96 on held Select and keeps its lift (reduced motion: ${reduced})`, async (tv, details) => {
        await tv.page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
        await tv.page.locator(SERIES).first().click();
        await tv.page.locator('[data-focus="episode:rail:1:1"]').waitFor();
        await tv.jump(500);
        const lift = reduced ? 1 : 1.05;
        await assertPressedLook(tv, tv.page.locator('[data-focus="episode:rail:1:1"]'), { focusScale: lift, heldScale: lift, heldOpacity: 0.96, face: ".browse-art", animates: "opacity" }, reduced);
    });
}

/** Season 1 of series:s1 as the given rows, and the series detail changed by `change`. */
async function routeEpisodes(tv: Tv, details: FakeDetails, rows: readonly Record<string, unknown>[], change: (body: Record<string, unknown>) => Record<string, unknown> = body => body): Promise<void> {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    const episodes = details.route("GET", "/catalog/series/series%3As1/seasons/1/episodes", "p-owner")?.body as { items: Record<string, unknown>[] };
    await tv.page.route("**/api/v2/catalog/series/series%3As1/seasons/*/episodes?**", route => route.fulfill({ json: { items: rows.map(row => ({ ...episodes.items[0], season_number: 1, ...row })) } }));
    const series = details.route("GET", "/catalog/items/series%3As1", "p-owner")?.body as Record<string, unknown>;
    await tv.page.route("**/api/v2/catalog/items/series%3As1?**", route => route.fulfill({ json: change({ ...series }) }));
}

const FOLDED = { content_id: "episode:e1", episode_number: 1, episode_number_end: 2, title: "Aliens of London", overview: "First part.", air_date: "2018-10-16", runtime: 90, user_data: { played: false }, spanned_episodes: [{ content_id: "episode:e2", episode_number: 2, title: "World War Three", overview: "Second part." }] };
const AFTER = { content_id: "episode:e3", episode_number: 3, title: "The Long Game", overview: "Third.", air_date: "2018-10-23", runtime: 45, user_data: { played: false } };

railTest("an overflowing series description opens with the series facts and gives way to a short episode", async (tv, details) => {
    const overview = "The harbor's night shift investigates a mystery. ".repeat(10).trim();
    await routeEpisodes(tv, details, [FOLDED, AFTER], body => ({ ...body, overview, networks: ["Coastal TV", "Harbor One"], first_air_date: "2018-10-16" }));
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:e1"]').waitFor();
    const opener = tv.page.locator('[data-focus="synopsis"]');
    assert.equal(await opener.count(), 1);
    await tv.page.locator('[data-focus="watchlist"]').focus();
    await tv.remote(38);
    assert.equal(await tv.focused(), "synopsis");
    await tv.page.keyboard.press("Enter");
    const reader = tv.page.getByRole("dialog", { name: "About" });
    await reader.waitFor();
    assert.equal(await reader.getByText(overview, { exact: true }).count(), 1);
    assert.match(await reader.innerText(), /Coastal TV/);
    assert.doesNotMatch(await reader.innerText(), /Harbor One/, "TVDescriptionView names the first network only");
    assert.match(await reader.innerText(), /16 October 2018/);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "synopsis");
    await tv.page.locator('[data-focus="episode:e3"]').focus();
    await tv.page.getByText("The Long Game · Third.", { exact: true }).waitFor();
    assert.equal(await opener.count(), 0);
});

railTest("a multi-episode video is one rail card with its range code and episode count (silo-apple 45978a13)", async (tv, details) => {
    await routeEpisodes(tv, details, [FOLDED, AFTER]);
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:e3"]').waitFor();
    assert.deepEqual(await tv.page.locator(".details-series-rail .browse-card-title").allInnerTexts(), ["S01E01–E02 · Aliens of London", "S01E03 · The Long Game"], "the folded episode has no card of its own");
    const range = tv.page.locator('[data-focus="episode:e1"] .details-episode-range');
    assert.equal(await range.innerText(), "2 episodes");
    assert.equal(await range.locator(".details-episode-range-icon").count(), 1);
    assert.equal(await tv.page.locator('[data-focus="episode:e3"] .details-episode-range').count(), 0);
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').innerText(), "Play S1·E1–E2");
});

railTest("switching episode parts remeasures the synopsis and the reader uses only the selected part's facts", async (tv, details) => {
    const overview = "News of the invasion spreads across the world. ".repeat(10).trim();
    const second = { ...FOLDED.spanned_episodes[0], overview, machine_translated_fields: ["overview"] };
    await routeEpisodes(tv, details, [{ ...FOLDED, spanned_episodes: [second] }, AFTER], body => ({ ...body, overview: "Series description." }));
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:e1"]').focus();
    const opener = tv.page.locator('[data-focus="synopsis"]');
    await tv.page.locator('[data-focus="part:episode:e1"]').focus();
    assert.equal(await opener.count(), 0);
    await tv.remote(39);
    await tv.page.getByText("World War Three · " + overview, { exact: true }).waitFor();
    assert.equal(await opener.count(), 1);
    await tv.remote(40);
    assert.equal(await tv.focused(), "synopsis");
    await tv.page.keyboard.press("Enter");
    const reader = tv.page.getByRole("dialog", { name: "About" });
    await reader.waitFor();
    assert.equal(await reader.getByRole("heading", { name: "World War Three" }).count(), 1);
    assert.match(await reader.innerText(), /S1 · E2/);
    assert.doesNotMatch(await reader.innerText(), /16 October 2018|First part\./);
    assert.equal(await reader.getByText(overview, { exact: true }).count(), 1);
    assert.equal(await reader.getByText("Translated by AI", { exact: true }).count(), 1);
    assert.equal(await reader.getByText("Series description.", { exact: true }).count(), 1);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "synopsis");
    await tv.remote(38);
    assert.equal(await tv.focused(), "part:episode:e2");
    await tv.remote(37);
    await tv.page.getByText("Aliens of London · First part.", { exact: true }).waitFor();
    assert.equal(await opener.count(), 0);
});

railTest("the hero's episode tabs sit above the action row, and focus on a tab shows that episode's synopsis", async (tv, details) => {
    await routeEpisodes(tv, details, [FOLDED, AFTER]);
    await tv.page.locator(SERIES).first().click();
    // The hero names the rail's focused episode (TVSeriesDetailView.displayedEpisode), so the tabs follow focus on the E1–E2 card.
    await tv.page.locator('[data-focus="episode:e1"]').focus();
    const tabs = tv.page.locator(".details-episode-parts .browse-button");
    await tabs.first().waitFor();
    assert.deepEqual(await tabs.allInnerTexts(), ["E1", "E2"]);
    assert.equal(await tv.page.locator(".details-episode-parts.browse-row").count(), 0, "conditional hero part tabs must not carry .browse-row or they shift FocusHost rail scroll indices");
    assert.deepEqual(await tabs.evaluateAll(nodes => nodes.map(node => [node.getAttribute("aria-label"), node.getAttribute("aria-pressed")])), [["Episode 1, Aliens of London", "true"], ["Episode 2, World War Three", "false"]]);
    const overview = tv.page.locator(".details-overview-with-parts");
    assert.equal(await overview.innerText(), "Aliens of London · First part.");
    await tv.page.locator('[data-focus="next-episode"]').focus();
    await tv.remote(38); await tv.jump(100);
    await tv.eventually(() => tv.page.evaluate(() => document.activeElement?.getAttribute("data-focus") === "part:episode:e1"), "Up from Play lands on the selected tab");
    await tv.remote(39); await tv.jump(100);
    await tv.eventually(async () => await overview.innerText() === "World War Three · Second part.", "focus selects the second episode's synopsis");
    assert.equal(await tv.page.locator('[data-focus="part:episode:e2"]').getAttribute("aria-pressed"), "true");
    await tv.remote(40); await tv.jump(100);
    await tv.eventually(() => tv.page.evaluate(() => document.activeElement?.getAttribute("data-focus") === "next-episode"), "Down returns to the action row");
});

railTest("a multi-episode video whose parts share one synopsis shows no tabs", async (tv, details) => {
    await routeEpisodes(tv, details, [{ ...FOLDED, spanned_episodes: [{ content_id: "episode:e2", episode_number: 2, title: "World War Three", overview: "First part." }] }, AFTER]);
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:e3"]').waitFor();
    assert.equal(await tv.page.locator(".details-episode-parts").count(), 0);
    assert.equal(await tv.page.locator(".details-overview-with-parts").count(), 0);
});

railTest("a date-labeled series names its episodes by title and air date, never by synthetic numbers (silo-apple 5495cdfc)", async (tv, details) => {
    const games = [
        { content_id: "episode:g1", season_number: 2026, episode_number: 296, title: "Lakers vs Celtics", air_date: "2026-11-20", runtime: 150, user_data: { played: false } },
        { content_id: "episode:g2", season_number: 2026, episode_number: 297, title: "", air_date: "2026-11-21", runtime: 150, user_data: { played: false } },
    ];
    await routeEpisodes(tv, details, games, body => ({ ...body, episode_labels: "air_date" }));
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:g2"]').waitFor();
    assert.deepEqual(await tv.page.locator(".details-series-rail .browse-card-title").allInnerTexts(), ["Lakers vs Celtics", "21 Nov 2026"]);
    assert.equal(await tv.page.locator('[data-focus="next-episode"]').innerText(), "Play 20 Nov 2026");
    assert.equal(await tv.page.getByText(/S2026|E296/).count(), 0, "no synthetic number on the page");
});

railTest("a folded run in a date-labeled series is named by its dates, never by synthetic numbers", async (tv, details) => {
    const game = { season_number: 1, runtime: 150, user_data: { played: false } };
    await routeEpisodes(tv, details, [{ ...game, content_id: "episode:g1", episode_number: 290, title: "Lakers vs Celtics", air_date: "2020-11-01" }], body => ({ ...body, episode_labels: "air_date" }));
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [...[296, 297, 298, 299].map((number, index) =>
        ({ ...game, content_id: `gap:${number}`, episode_number: number, title: index === 0 ? "" : `Game ${number}`, air_date: `2020-11-2${index}` })),
        { ...game, content_id: "gap:300", episode_number: 300, title: "", air_date: "2099-01-17" }] } });
    const request = { media_type: "series", title: "Harbor Lights", tmdb_id: 42, catalog_season_id: "season:1", seasons: [1] };
    tv.fake.script("/catalog/items/season%3A1/request-state", { status: 200, body: { state: "requestable", season_number: 1, request, following: false, requested_by_viewer: false } });
    await tv.page.locator(SERIES).first().click();
    const card = tv.page.locator('[data-focus="gap-run:gap:296"]');
    await card.waitFor();
    assert.equal(await card.locator(".browse-card-title").innerText(), "Aired 20 Nov 2020 – 23 Nov 2020");
    await card.focus();
    await afterPaint(tv);
    assert.equal(await tv.page.getByText(/S01E|E29\d/).count(), 0, "no synthetic number on the page");
    await tv.eventually(async () => await tv.page.locator('[data-focus="request-season"]').innerText() === "Request", "request without a synthetic season number");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await tv.page.locator('[data-gap="fold"]').count() === 2, "two date-labelled Fold controls");
    for (const id of ["gap-run:gap:296", "gap:296", "gap-run-end:gap-run:gap:296", "gap:300"]) {
        await tv.page.locator(`[data-focus="${id}"]`).focus();
        await afterPaint(tv);
        assert.doesNotMatch(await tv.page.locator(".details-series-scene").innerText(), /S01E|E29\d|Episode (29\d|300)|Request Season/);
        if (id === "gap:296" || id === "gap:300") {
            assert.deepEqual(await tv.page.locator(".details-hero .details-source").allInnerTexts(), []);
            assert.equal(await tv.page.locator(".details-hero .browse-overview").innerText(), id === "gap:296" ? "20 Nov 2020" : "17 Jan 2099");
        }
    }
});

railTest("the page's Request button sends the focused missing episode's season once", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER]);
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [{ ...AFTER, season_number: 1, episode_number: 5, content_id: "gap:5", title: "Chapter 5" },
        { ...AFTER, season_number: 1, episode_number: 6, content_id: "gap:6", air_date: "2099-01-01" }] } });
    const request = { media_type: "series", title: "Harbor Lights", tmdb_id: 42, catalog_season_id: "season:1", seasons: [1] };
    tv.fake.script("/catalog/items/season%3A1/request-state", { status: 200, body: { state: "requestable", season_number: 1, request, following: false, requested_by_viewer: false } });
    tv.fake.script("/requests", { status: 201, body: { ...request, id: "request-1", state: "pending", status: "pending", outcome: "active" } });
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('.details-episodes [data-focus="gap:5"]').focus();
    const button = tv.page.locator('[data-focus="request-season"]');
    await tv.eventually(async () => await button.count() === 1 && await button.innerText() === "Request Season 1", "the offer reaches the buttons");
    await tv.remote(39);
    assert.equal(await tv.focused(), "gap:6");
    await tv.page.keyboard.press("Enter");
    await afterPaint(tv);
    assert.equal(tv.fake.requests.filter(r => r.path === "/requests").length, 0, "an upcoming card cannot use a missing episode's offer");
    await tv.remote(37);
    assert.equal(await tv.focused(), "gap:5");
    await button.click();
    const posts = () => tv.fake.requests.filter(r => r.path === "/requests");
    await tv.eventually(async () => await button.count() === 1 && await button.innerText() === "Requested", "season requested");
    assert.equal(await button.getAttribute("aria-disabled"), "true");
    await button.click({ force: true });
    await afterPaint(tv);
    assert.deepEqual(posts().map(r => [r.method, r.headers["x-profile-id"], r.body]), [["POST", "p-owner", request]]);
});

function localDay(tv: Tv): Promise<string> {
    return tv.page.evaluate(() => {
        const now = new Date();
        return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, "0")).join("-");
    });
}

const seasonSupport = { status: 200, body: { state: "available", allowed: true, unavailable_seasons: true } };
const missingSeason = (number: number) => ({ content_id: `missing:${number}`, season_number: number, state: "missing", aired_episode_count: 1 });
const pickerPath = (day: string) => `/catalog/items/series%3As1/unavailable-seasons?today=${day}&image_size=small`;

railTest("a late season picker keeps focus, opens a run in place and returns from its disappearing end Fold", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    const today = await localDay(tv);
    const path = pickerPath(today);
    tv.fake.script("/capabilities/unavailable-episodes", seasonSupport);
    tv.fake.script(path, { status: 200, body: { items: [missingSeason(2), missingSeason(3)] } });
    tv.fake.script(pickerPath(shiftDay(today, 1)), { status: 200, body: { items: [missingSeason(2), missingSeason(3), missingSeason(4)] } });
    const held = tv.fake.hold(path);
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
    await tv.page.locator('[data-focus="season:1"]').focus();
    await tv.eventually(async () => tv.fake.heldReplies === 1, "season picker request held");
    held.release();
    const pills = tv.page.locator(".details-season-chips button");
    await tv.eventually(async () => await pills.count() === 2, "late missing run appears");
    assert.equal(await tv.focused(), "season:1");
    await tv.remote(39);
    const run = "season:season-run:missing:2";
    assert.equal(await tv.focused(), run);
    await tv.jump(100);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await pills.count() === 5, "unfolded picker");
    assert.deepEqual(await pills.allTextContents(), ["Season 1", "Fold", "Season 2", "Season 3", "Fold"]);
    assert.equal(await tv.focused(), run);
    await pills.last().focus();
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => await pills.count() === 2, "end Fold closes the run");
    assert.deepEqual(await pills.allTextContents(), ["Season 1", "Seasons 2–3"]);
    assert.equal(await tv.focused(), run);
    await tv.jump(24 * 60 * 60 * 1000);
    await tv.eventually(async () => await pills.last().textContent() === "Seasons 2–4", "same run ID updates its range");
    assert.equal(await tv.focused(), run);
    await tv.remote(40);
    assert.equal(await tv.focused(), "episode:rail:1:0");
    await tv.remote(38);
    assert.equal(await tv.focused(), run, "Up returns to the run even though Season 1 is selected");
    assert.equal(tv.fake.requests.filter(r => r.path.includes("/missing%3A")).length, 0, "a run never selects its first season");
    tv.fake.script("/catalog/items/missing%3A4/unavailable-episodes", { status: 200, body: { items: [{ ...AFTER, content_id: "gap:4:1", season_number: 4 }] } });
    await tv.page.keyboard.press("Enter");
    await tv.page.locator('[data-focus="season:missing:4"]').click();
    await tv.page.locator('[data-focus="gap:4:1"]').waitFor();
    await pills.last().click();
    await tv.eventually(async () => await pills.count() === 2, "fold the selected season");
    assert.equal(await pills.last().getAttribute("aria-pressed"), "true");
    assert.equal(await tv.focused(), run);
    await tv.remote(40);
    assert.equal(await tv.focused(), "gap:4:1");
    await tv.remote(38);
    assert.equal(await tv.focused(), run);
});

railTest("a missing season shows only gap cards, restores its pill and falls back when it disappears", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    const today = await localDay(tv);
    const upcoming = { ...missingSeason(3), state: "upcoming", first_air_date: "2099-01-07", aired_episode_count: 0 };
    tv.fake.script("/capabilities/unavailable-episodes", seasonSupport);
    tv.fake.script(pickerPath(today), { status: 200, body: { items: [{ ...missingSeason(2), poster_url: "/art/missing-season.svg" }, upcoming] } });
    tv.fake.script(pickerPath(shiftDay(today, 1)), { status: 200, body: { items: [upcoming] } });
    const list = "/catalog/items/missing%3A2/unavailable-episodes";
    tv.fake.script(list, { status: 200, body: { items: [{ ...AFTER, content_id: "gap:2:1", season_number: 2, episode_number: 1 }] } });
    const files: string[] = [];
    tv.page.on("request", request => { if (request.url().includes("/seasons/2/episodes")) files.push(request.url()); });
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="episode:rail:1:0"]').waitFor();
    const missing = tv.page.locator('[data-focus="season:missing:2"]');
    await missing.click();
    await tv.page.locator('[data-focus="gap:2:1"]').waitFor();
    assert.match(await tv.page.locator('[data-focus="gap:2:1"] img').getAttribute("src") ?? "", /\/art\/missing-season\.svg/);
    assert.equal(await missing.getAttribute("aria-pressed"), "true");
    assert.equal(await tv.page.locator(".details-episodes button").count(), 1);
    assert.equal(await tv.page.locator('[data-focus="play"], [data-focus="next-episode"], [data-focus="resume"]').count(), 0);
    await tv.remote(40);
    assert.equal(await tv.focused(), "gap:2:1");
    await tv.remote(38);
    assert.equal(await tv.focused(), "season:missing:2");
    assert.equal(await missing.getAttribute("aria-label"), "Season 2, missing. 1 episode aired.");
    assert.match(await tv.page.locator('[data-focus="season:missing:3"]').innerText(), /7 Jan 2099/);
    await tv.jump(24 * 60 * 60 * 1000);
    await tv.eventually(async () => await missing.count() === 0, "midnight removed missing season");
    assert.deepEqual(await tv.page.locator(".details-season-chips button").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus"))), ["season:1", "season:missing:3"]);
    assert.equal(await tv.focused(), "season:1");
    assert.equal(await tv.page.locator('[data-focus="season:1"]').getAttribute("aria-pressed"), "true");
    assert.equal(await tv.page.locator('[data-focus="episode:rail:1:0"]').count(), 1);
    assert.equal(tv.fake.requests.filter(r => r.path === list).length, 1);
    assert.deepEqual(files, []);
});

railTest("removing the selected missing season keeps focus on an action outside the picker", async (tv, details) => {
    await routeSeasons(tv, details, [{ number: 1, title: "Season 1" }]);
    const today = await localDay(tv);
    tv.fake.script("/capabilities/unavailable-episodes", seasonSupport);
    tv.fake.script(pickerPath(today), { status: 200, body: { items: [missingSeason(2)] } });
    tv.fake.script(pickerPath(shiftDay(today, 1)), { status: 200, body: { items: [] } });
    tv.fake.script("/catalog/items/missing%3A2/unavailable-episodes", { status: 200, body: { items: [] } });
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="season:missing:2"]').click();
    await tv.page.locator(".details-episodes-empty").waitFor();
    await tv.page.locator('[data-focus="watchlist"]').focus();
    await tv.jump(24 * 60 * 60 * 1000);
    await tv.page.locator('[data-focus="season:1"][aria-pressed="true"]').waitFor();
    assert.equal(await tv.focused(), "watchlist");
});

railTest("an upcoming episode becomes missing when the page is still open after its day", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER]);
    const today = await localDay(tv);
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [{ ...AFTER, season_number: 1, episode_number: 5, content_id: "gap:5", title: "Tonight", air_date: shiftDay(today, 2) }] } });
    await tv.page.locator(SERIES).first().click();
    const card = tv.page.locator('.details-episodes [data-focus="gap:5"]');
    await card.waitFor();
    await card.focus();
    for (const countdown of ["In 2 days", "Tomorrow", undefined]) {
        await afterPaint(tv);
        assert.equal(await card.getAttribute("data-gap"), "upcoming");
        assert.equal(await tv.focused(), "gap:5");
        assert.deepEqual(await card.locator(".details-episode-meta > span").allInnerTexts(), countdown ? ["UPCOMING", countdown] : ["UPCOMING"]);
        if (!countdown) assert.equal(await card.locator(".details-gap-pill").innerText(), "Airs today");
        assert.equal(await tv.page.locator(".details-hero .details-fact").last().innerText(), countdown ?? "Upcoming");
        await tv.jump(24 * 60 * 60 * 1000);
    }
    await tv.eventually(async () => await card.getAttribute("data-gap") === "missing", "midnight while still focused");
    assert.equal(await tv.page.locator(".details-hero .details-fact").last().innerText(), "Missing");
    assert.equal(await tv.page.locator('[data-focus="airs"]').count(), 0);
    assert.equal(tv.fake.requests.filter(r => r.path.endsWith("/request-state")).length, 0);
    await tv.page.locator('[data-focus="episode:e3"]').focus();
    await card.focus();
    await tv.eventually(async () => await card.getAttribute("data-gap") === "missing", "the card follows the new day");
    assert.equal(await tv.focused(), "gap:5");
});

railTest("midnight keeps focus on a gap that joins a new stack", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER]);
    const today = await localDay(tv);
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    const items = [4, 5, 6, 7].map(n => ({ ...AFTER, season_number: 1, episode_number: n, content_id: "gap:" + n, air_date: n === 7 ? today : shiftDay(today, -1) }));
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items } });
    await tv.page.locator(SERIES).first().click();
    await tv.page.locator('[data-focus="gap:7"]').focus();
    await afterPaint(tv);
    assert.equal(await tv.page.locator(":focus .details-gap-pill").innerText(), "Airs today");
    await tv.jump(24 * 60 * 60 * 1000);
    await tv.eventually(async () => await tv.focused() === "gap-run:gap:4", "the new stack regains focus");
    assert.deepEqual(await tv.page.locator(".details-hero .details-source").allInnerTexts(), ["Missing", "Season 1", "S01E04–E07"]);
    assert.equal(tv.fake.requests.filter(r => r.path === "/requests").length, 0);
});

railTest("gap cards show the local air date and preview without Play or a detail read", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER]);
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [
        { ...AFTER, season_number: 1, episode_number: 4, content_id: "gap:4", air_date: "2099-01-17", title: "The future", overview: "Next winter." },
        { ...AFTER, season_number: 1, episode_number: 2, content_id: "gap:2", title: "The past", overview: "Last summer.", still_url: "/art/past.svg" },
    ] } });
    tv.fake.script("/catalog/items/season%3A1/request-state", { status: 200, body: { state: "none", season_number: 1, following: false, requested_by_viewer: false } });
    await tv.page.locator(SERIES).first().click();
    await tv.eventually(async () => tv.fake.requests.some(r => r.path.endsWith("/request-state")), "season Request state");
    const row = tv.page.locator(".details-episodes");
    await tv.eventually(async () => await row.locator(".browse-card").count() === 3, "ordered gap cards");
    assert.deepEqual(await row.locator(".browse-card-title").allInnerTexts(), ["S01E02 · The past", "S01E03 · The Long Game", "S01E04 · The future"]);
    for (const [id, label, preview] of [["gap:4", "17 Jan 2099", "Next winter."], ["gap:2", "Missing", "Last summer."]] as const) {
        const card = row.locator(`[data-focus="${id}"]`);
        assert.ok((await card.textContent())?.includes(label));
        await card.focus();
        await tv.jump(200);
        await tv.eventually(async () => (await tv.page.locator(".details-editorial .browse-overview").textContent())?.includes(preview) === true, "gap preview");
        const missing = id === "gap:2";
        const tag = card.locator(".details-gap-tag");
        assert.equal(await tag.innerText(), missing ? "MISSING" : "UPCOMING");
        const accent = missing ? "rgb(245, 158, 11)" : "rgb(237, 237, 237)";
        assert.deepEqual(await tag.evaluate(node => {
            const style = getComputedStyle(node);
            return [style.borderStyle, style.borderTopColor, style.color];
        }), ["solid", accent, accent]);
        assert.equal(await card.locator(".details-gap-pill").evaluate(node => getComputedStyle(node).backgroundColor), accent);
        assert.equal(await card.locator(".details-gap-pill [data-symbol]").getAttribute("data-symbol"), missing ? "exclamationmark.circle" : "calendar");
        assert.deepEqual(await tv.page.locator(".details-editorial .details-source").allInnerTexts(), [missing ? "S01E02" : "S01E04"]);
        const facts = await tv.page.locator(".details-editorial .details-fact").allInnerTexts();
        const airs = tv.page.locator('[data-focus="airs"]');
        if (missing) {
            assert.deepEqual(facts, ["23 Oct 2018", "Missing"]);
            assert.equal(await airs.count(), 0);
        } else {
            assert.equal(facts[0], "17 Jan 2099");
            assert.match(facts[1]!, /^In [\d,]+ days$/);
            assert.equal(await card.locator(".details-episode-meta > span").last().innerText(), facts[1]);
            assert.equal(await tv.page.locator(".details-editorial .browse-actions button").first().getAttribute("data-focus"), "airs");
            assert.equal(await airs.innerText(), "Airs 17 Jan 2099");
            assert.equal(await airs.isDisabled(), true);
            assert.deepEqual(await airs.evaluate(node => [getComputedStyle(node).opacity, getComputedStyle(node).width]), ["0.45", "340px"]);
            await tv.remote(38);
            await tv.remote(38);
            assert.equal(await tv.focused(), "watchlist");
            await tv.remote(40);
            await tv.remote(40);
            assert.equal(await tv.focused(), id);
        }
        if (id === "gap:2") {
            assert.match(await card.locator("img").getAttribute("src") ?? "", /\/art\/past\.svg$/);
            assert.match(await tv.page.locator(".details-hero img.skyline-backdrop").getAttribute("src") ?? "", /\/art\/past\.svg$/);
        }
        assert.equal(await tv.page.locator('[data-focus="next-episode"], [data-focus="request-season"]').count(), 0);
        await tv.page.keyboard.press("Enter");
        assert.equal(await tv.focused(), id);
    }
    assert.deepEqual(tv.fake.requests.filter(r => r.path.includes("gap%3A") || r.path === "/requests" || r.path.includes("/playback/")), []);
    assert.equal(tv.fake.requests.filter(r => /unavailable-episodes|request-state/.test(r.path)).length, 3);
    await row.locator('[data-focus="episode:e3"]').focus();
    await tv.page.locator('[data-focus="next-episode"]').waitFor();
});

railTest("a missing episode's long description opens with its own facts, not those of the episode played before it", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER], body => ({ ...body, overview: "A short series text." }));
    const overview = "The harbor lights fail one by one. ".repeat(14).trim();
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [
        { ...AFTER, season_number: 1, episode_number: 2, content_id: "gap:2", title: "The past", overview, air_date: "2018-10-20", runtime: 33 },
    ] } });
    await tv.page.locator(SERIES).first().click();
    const row = tv.page.locator(".details-episodes");
    await row.locator('[data-focus="gap:2"]').waitFor();
    await row.locator('[data-focus="episode:e3"]').focus();
    await tv.page.locator('[data-focus="next-episode"]').waitFor();
    await tv.jump(1000);
    await tv.eventually(async () => tv.pendingReplies === 0, "the playable episode's detail");
    await row.locator('[data-focus="gap:2"]').focus();
    await tv.page.locator('[data-focus="synopsis"]').click();
    const reader = tv.page.getByRole("dialog", { name: "About" });
    await reader.waitFor();
    const text = await reader.innerText();
    assert.equal(await reader.getByText(overview, { exact: true }).count(), 1);
    assert.equal(await reader.getByRole("heading", { name: "The past" }).count(), 1);
    assert.match(text, /20 October 2018/);
    assert.match(text, /33m/);
    assert.doesNotMatch(text, /The Long Game|45m/);
    await tv.remote(10009);
    assert.equal(await tv.focused(), "synopsis");
});

railTest("gap cards unfold in place and Select requests the season only once for the active Profile", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER, { ...AFTER, content_id: "episode:e8", episode_number: 8 }]);
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    const gaps = [5, 6, 4, 7].map(number => ({ ...AFTER, season_number: 1, episode_number: number, content_id: "gap:" + number, title: "Chapter " + number }));
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: gaps } });
    const request = { media_type: "series", title: "Harbor Lights", tmdb_id: 42, tvdb_id: 23, imdb_id: "tt123", catalog_season_id: "season:1", seasons: [1], overview: "Series synopsis", year: 2018, poster_path: "/poster", backdrop_path: "/backdrop" };
    tv.fake.script("/catalog/items/season%3A1/request-state", { status: 200, body: { state: "requestable", season_number: 1, request, following: false, requested_by_viewer: false } });
    tv.fake.script("/requests", { status: 201, body: { ...request, id: "request-1", state: "pending", status: "pending", outcome: "active" } });
    const hold = tv.fake.hold("/requests");
    await tv.page.locator(SERIES).first().click();
    const row = tv.page.locator(".details-episodes");
    const keys = () => row.locator(".browse-card").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-focus")));
    const start = "gap-run:gap:4", end = "gap-run-end:gap-run:gap:4";
    await row.locator(`[data-focus="${start}"]`).focus();
    assert.deepEqual(await keys(), ["episode:e3", start, "episode:e8"]);
    assert.match(await row.innerText(), /4 missing episodes/);
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => (await keys()).length === 8, "all four missing episodes and two controls");
    assert.deepEqual(await keys(), ["episode:e3", start, "gap:4", "gap:5", "gap:6", "gap:7", end, "episode:e8"]);
    assert.equal(await tv.focused(), start);
    const posts = () => tv.fake.requests.filter(r => r.path === "/requests");
    assert.equal(posts().length, 0);
    await tv.remote(39);
    assert.equal(await tv.focused(), "gap:4");
    await tv.remote(39);
    assert.equal(await tv.focused(), "gap:5");
    await tv.eventually(async () => (await row.locator(":focus").textContent())?.includes("Request Season 1") === true, "season offer");
    await tv.page.keyboard.press("Enter");
    await tv.eventually(async () => posts().length === 1, "first create");
    await tv.page.keyboard.press("Enter");
    hold.release();
    await tv.eventually(async () => await row.getByText("Requested", { exact: true }).count() === 4, "season requested");
    await tv.page.keyboard.press("Enter");
    assert.equal(await tv.focused(), "gap:5");
    assert.deepEqual(posts().map(r => [r.method, r.headers["x-profile-id"], r.body]), [["POST", "p-owner", request]]);
});

railTest("both Fold controls preserve the summary, remote focus and a late offer redraw", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER, { ...AFTER, content_id: "episode:e8", episode_number: 8 }]);
    const gaps = [4, 5, 6, 7].map(n => ({ ...AFTER, season_number: 1, episode_number: n, content_id: "gap:" + n, air_date: "2018-10-2" + n }));
    const request = { media_type: "series", title: "Harbor Lights", tmdb_id: 42, catalog_season_id: "season:1", seasons: [1] };
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: gaps } });
    const offer = "/catalog/items/season%3A1/request-state";
    tv.fake.script(offer, { status: 200, body: { state: "requestable", season_number: 1, request, following: false, requested_by_viewer: false } });
    const held = tv.fake.hold(offer);
    await tv.page.locator(SERIES).first().click();
    const start = "gap-run:gap:4", end = "gap-run-end:gap-run:gap:4";
    const row = tv.page.locator(".details-episodes");
    const stack = row.locator('[data-gap="stack"]');
    await stack.focus();
    const summary = async () => {
        await afterPaint(tv);
        assert.deepEqual(await tv.page.locator(".details-hero .details-source").allInnerTexts(), ["Missing", "Season 1", "S01E04–E07"]);
        assert.deepEqual(await tv.page.locator(".details-hero .details-fact").allInnerTexts(), []);
        assert.equal(await tv.page.locator(".details-hero .browse-overview").innerText(), "4 missing episodes · Aired 24 Oct 2018 – 27 Oct 2018");
    };
    await summary();
    assert.equal(await stack.locator(".details-gap-pill").innerText(), "4 missing episodes");
    assert.equal(await stack.locator(".details-gap-pill-detail").innerText(), "Aired 24 Oct 2018 – 27 Oct 2018");
    assert.deepEqual(await stack.locator(".details-gap-edges").evaluate(node => {
        return ["::before", "::after"].map(side => {
            const style = getComputedStyle(node, side);
            return [Math.round(parseFloat(style.width) * 100 / node.clientWidth), style.height, style.borderBottomWidth];
        });
    }), [[92, "7px", "2px"], [84, "7px", "2px"]]);
    const toggle = async (opening: boolean) => {
        await tv.page.keyboard.press("Enter");
        await tv.eventually(async () => await row.locator('[data-gap="fold"]').count() === (opening ? 2 : 0), "toggle the run");
        assert.equal(await tv.focused(), start);
        await summary();
    };
    await toggle(true);
    assert.deepEqual(await row.locator(".details-gap-fold-label").allInnerTexts(), ["Fold", "Fold"]);
    assert.deepEqual(await row.locator(":focus .details-gap-fold-art").evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]), ["rgb(245, 158, 11)", "rgb(0, 0, 0)"]);
    await tv.remote(37);
    assert.equal(await tv.focused(), "episode:e3");
    for (const id of [start, "gap:4", "gap:5", "gap:6", "gap:7", end, "episode:e8"]) {
        await tv.remote(39);
        assert.equal(await tv.focused(), id);
    }
    await tv.remote(37);
    assert.equal(await tv.focused(), end);
    held.release();
    await tv.eventually(async () => await row.locator(".details-gap-request").count() === 4, "late offer redraws the row");
    assert.equal(await tv.focused(), end);
    await summary();
    assert.equal(await tv.page.locator('[data-focus="request-season"]').count(), 0);
    await toggle(false);
    assert.equal(await tv.page.locator('[data-focus="request-season"]').count(), 1);
    await toggle(true);
    await toggle(false);
    assert.equal(tv.fake.requests.filter(r => r.path === "/requests").length, 0);
});

railTest("a late offer and midnight leave focus on the page's buttons", async (tv, details) => {
    await routeEpisodes(tv, details, [AFTER]);
    const today = await localDay(tv);
    const gap = (n: number, day: string) => ({ ...AFTER, season_number: 1, episode_number: n, content_id: "gap:" + n, air_date: day });
    const request = { media_type: "series", title: "Harbor Lights", tmdb_id: 42, catalog_season_id: "season:1", seasons: [1] };
    tv.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { revision: "1", state: "available", allowed: true } });
    tv.fake.script("/catalog/items/season%3A1/unavailable-episodes", { status: 200, body: { items: [...[4, 5, 6, 7].map(n => gap(n, "2018-10-2" + n)), gap(8, shiftDay(today, 2))] } });
    const offer = "/catalog/items/season%3A1/request-state";
    tv.fake.script(offer, { status: 200, body: { state: "requestable", season_number: 1, request, following: false, requested_by_viewer: false } });
    const held = tv.fake.hold(offer);
    await tv.page.locator(SERIES).first().click();
    const row = tv.page.locator(".details-episodes");
    await row.locator('[data-gap="stack"]').focus();
    await tv.page.keyboard.press("Enter");
    const end = row.locator('[data-focus="gap-run-end:gap-run:gap:4"]');
    await end.waitFor();
    await end.focus();
    await afterPaint(tv);
    await tv.remote(38);
    await tv.remote(38);
    assert.equal(await tv.focused(), "watchlist");
    held.release();
    await tv.eventually(async () => await row.locator(".details-gap-request").count() === 4, "late offer redraws the row");
    assert.equal(await tv.focused(), "watchlist");
    await tv.jump(24 * 60 * 60 * 1000);
    await tv.eventually(async () => await row.locator('[data-focus="gap:8"] .details-gap-note').innerText() === "Tomorrow", "midnight redraws the row");
    assert.equal(await tv.focused(), "watchlist");
});
