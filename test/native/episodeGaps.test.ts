import assert from "node:assert/strict";
import { test } from "node:test";
import { operations } from "../../src/api/operations.ts";
import { requestOperations } from "../../src/api/requestOperations.ts";
import { connected, signIn } from "./support/harness.ts";
import { problem } from "./support/fakeSilo.ts";
import { SeriesEpisodes } from "../../src/ui/seriesEpisodes.ts";
import { FakeDetails } from "./support/fakeDetails.ts";
import type { Episode } from "../../src/contracts/v2/catalog.ts";
import { seasonPickerEntries } from "../../src/ui/seasonGaps.ts";
import { EpisodeGaps, seasonCards, upcomingCountdown } from "../../src/ui/episodeGaps.ts";
import { localDateKey } from "../../src/ui/calendarState.ts";

const today = new Date(2026, 11, 26, 0, 15);
function episode(number: number, date = "2026-12-25"): Episode {
    return { id: "ep:" + number, seasonNumber: 1, episodeNumber: number, title: "Episode " + number, runtimeMinutes: 30, stillUrl: undefined, played: false, airDate: date };
}

test("library files win over gaps including spanned episodes, and today starts at local midnight", () => {
    const library = [{ ...episode(1), episodeNumberEnd: 2 }, episode(4)];
    const gaps = [episode(6, "2026-12-27"), episode(2), episode(4), episode(3), episode(3), episode(5, "2026-12-26"), episode(7, "2026-02-30"), episode(8, ""), { ...episode(9), id: "ep:1" }];
    assert.deepEqual(seasonCards(library, gaps, today).map(card => [card.episode.id, card.kind]), [
        ["ep:1", "playable"], ["ep:3", "missing"], ["ep:4", "playable"], ["ep:5", "upcoming"], ["ep:6", "upcoming"],
    ]);
});

test("upcoming countdown uses the viewer's local day", () => {
    assert.equal(upcomingCountdown("2026-12-26", today), undefined, "today is on the pill only");
    assert.equal(upcomingCountdown("2026-12-27", today), "Tomorrow");
    assert.equal(upcomingCountdown("2027-01-02", today), "In 7 days");
});

test("three missing stay separate, four fold up to the next shown card and open with Fold controls", () => {
    const gaps = [1, 2, 3, 5, 6, 7, 8, 10].map(n => episode(n));
    gaps.push(episode(9, "2026-12-26"));
    const cards = seasonCards([episode(4)], gaps, today);
    assert.deepEqual(cards.map(card => card.kind), ["missing", "missing", "missing", "playable", "stack", "upcoming", "missing"]);
    const stack = cards[4]!;
    assert.equal(stack.kind, "stack");
    assert.deepEqual(stack.run.map(item => item.id), ["ep:5", "ep:6", "ep:7", "ep:8"]);
    const opened = seasonCards([episode(4)], gaps, today, new Set([stack.episode.id]));
    assert.equal(opened[4]!.episode.id, stack.episode.id);
    assert.equal(stack.id, "gap-run:ep:5");
    assert.deepEqual(opened.slice(4, 10).map(card => [card.kind, card.id]), [
        ["fold", stack.id], ["missing", "ep:5"], ["missing", "ep:6"], ["missing", "ep:7"], ["missing", "ep:8"], ["fold", "gap-run-end:gap-run:ep:5"],
    ]);
    assert.deepEqual(opened.filter(card => card.kind !== "fold").map(card => card.episode.episodeNumber), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

const offered = {
    media_type: "series", title: "Harbor Lights", tmdb_id: 42, tvdb_id: 59, imdb_id: "tt123",
    year: 2024, poster_path: "/poster", backdrop_path: "/backdrop", overview: "A series",
    seasons: [1], catalog_season_id: "season:1",
};
const requestable = { state: "requestable", season_number: 1, requested_by_viewer: false, following: false, request: offered };

test("only the Server's exact season offer can create a non-replayable Request", () => {
    const decode = operations.seasonRequestState("season:1", 1, "7").decode;
    const offer = decode(requestable);
    assert.ok(offer && offer !== "requested");
    assert.equal(decode({ state: "requested", season_number: 1, requested_by_viewer: true, following: false }), "requested");
    assert.equal(decode({ state: "requested", season_number: 2, requested_by_viewer: true, following: false }), undefined, "another season's answer");
    const spec = requestOperations.create(offer);
    assert.deepEqual([spec.method, spec.path, spec.retry, spec.replayAfterRefresh], ["POST", "/requests", "never", false]);
    assert.deepEqual(spec.body, offered);
    for (const patch of [{ state: "none" }, { state: "unknown" }, { season_number: 2 }, { request: undefined },
        ...[{ media_type: "movie" }, { catalog_season_id: "season:2" }, { seasons: [1, 2] }, { seasons: [] }, { tmdb_id: 0 }, { title: "" }].map(fields => ({ request: { ...offered, ...fields } }))]) {
        assert.equal(decode({ ...requestable, ...patch }), undefined);
    }
});

const capability = "/capabilities/unavailable-episodes";
const available = { status: 200, body: { revision: "1", state: "available", allowed: true } };
const list = "/catalog/items/season%3A1/unavailable-episodes?library_id=7";
const statePath = "/catalog/items/season%3A1/request-state?library_id=7";
const gap = { content_id: "ep:2", season_number: 1, episode_number: 2, title: "The gap", air_date: "2020-03-12", runtime: 21 };

async function rail() {
    const h = await connected();
    await signIn(h);
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner")!;
    h.core.profiles.select(owner);
    const seasons = [1, 2].map(n => ({ id: "season:" + n, seasonNumber: n, episodeCount: 1, title: "", posterUrl: undefined }));
    for (const season of seasons) {
        const n = season.seasonNumber;
        h.fake.script(operations.listSeasonEpisodes("series:1", n).path, { status: 200, body: { items: [{ ...gap, content_id: "file:" + n, season_number: n, episode_number: 1 }] } });
    }
    const series = new SeriesEpisodes(h.core.session, "series:1", seasons, () => undefined, 1, undefined, undefined, "7");
    const settle = async () => { for (let i = 0; i < 8; i++) await h.clock.advance(0); };
    const paths = () => h.fake.requests.filter(r => /unavailable-episodes|unavailable-seasons|request-state|^\/requests$/.test(r.path)).map(r => r.path);
    return { ...h, series, settle, paths };
}

test("the picker folds missing neighbors across numbering gaps but never across upcoming or library seasons", () => {
    const library = [1, 6].map(n => ({ id: "library:" + n, seasonNumber: n, title: "", episodeCount: 1, posterUrl: undefined }));
    const missing = (n: number) => ({ id: "gap:" + n, seasonNumber: n, state: "missing" as const, airedEpisodeCount: 3, posterUrl: undefined, firstAirDate: undefined });
    const extra = [missing(4), missing(2), missing(6), missing(0), { ...missing(2), id: "duplicate" },
        { ...missing(7), state: "unknown" as const }, { ...missing(5), state: "upcoming" as const }, missing(8)];
    assert.deepEqual(seasonPickerEntries([], extra), []);
    const entries = seasonPickerEntries(library, extra);
    assert.deepEqual(entries.map(entry => [entry.kind, entry.id]), [
        ["library", "library:1"], ["run", "season-run:gap:2"], ["unavailable", "gap:5"], ["library", "library:6"], ["unavailable", "gap:8"],
    ]);
    const open = seasonPickerEntries(library, extra, new Set(["season-run:gap:2"]));
    assert.deepEqual(open.map(entry => entry.id), ["library:1", "season-run:gap:2", "gap:2", "gap:4", "season-run-end:gap:2", "gap:5", "library:6", "gap:8"]);
});

test("the combined picker keeps Specials first when unavailable seasons join", () => {
    const library = [
        { id: "specials:0", seasonNumber: 0, title: "", episodeCount: 1, posterUrl: undefined, isSpecials: true },
        ...[1, 6].map(n => ({ id: "library:" + n, seasonNumber: n, title: "", episodeCount: 1, posterUrl: undefined })),
    ];
    const missing = { id: "gap:2", seasonNumber: 2, state: "missing" as const, airedEpisodeCount: 3, posterUrl: undefined, firstAirDate: undefined };
    const entries = seasonPickerEntries(library, [missing]);
    assert.deepEqual(entries.map(entry => [entry.kind, entry.id]), [
        ["library", "specials:0"], ["library", "library:1"], ["unavailable", "gap:2"], ["library", "library:6"],
    ]);
});

test("a scoped picker shares the probe and reads only the selected missing season's gaps and offer", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    const h = await rail();
    t.after(() => h.series.stop());
    const picker = "/catalog/items/series%3A1/unavailable-seasons?today=2026-12-26&library_id=7&image_size=small";
    const episodes = "/catalog/items/gap%3A3/unavailable-episodes?library_id=7";
    const offer = "/catalog/items/gap%3A3/request-state?library_id=7";
    h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(picker, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
    const hold = h.fake.hold(picker);
    h.fake.script(episodes, problem(503, "server_error", "Offline"), { status: 200, body: { items: [gap, { ...gap, season_number: 3, content_id: "gap:3:1" }] } });
    h.fake.script(offer, { status: 200, body: { ...requestable, season_number: 3, state: "requested" } });
    h.series.start(); await h.settle();
    assert.deepEqual(h.series.cards.map(card => card.id), ["file:1", "file:2"]);
    assert.equal(h.fake.heldReplies, 1);
    h.series.select(2); await h.settle();
    hold.release(); await h.settle();
    assert.deepEqual(h.series.pickerEntries.map(entry => entry.id), ["season:1", "season:2", "gap:3"]);
    h.series.select(3); await h.settle();
    assert.equal(h.series.failed, true);
    h.series.retry(); await h.settle();
    assert.equal(h.series.failed, false);
    assert.deepEqual(h.series.cards.map(card => [card.kind, card.id]), [["missing", "gap:3:1"]]);
    assert.equal(h.series.gaps.page(3)?.request, "requested");
    h.series.focus("gap:3:1"); await h.settle();
    assert.deepEqual(h.paths().filter(path => [capability, picker, episodes, offer].includes(path)), [capability, picker, episodes, episodes, offer]);
    assert.deepEqual(h.fake.requests.filter(r => r.path.includes("/seasons/3/episodes")), []);
    assert.equal(h.fake.requests.find(r => r.path === picker)?.headers["x-profile-id"], "p-owner");
});

test("the picker loads while library episodes are pending and rejects a late list after leaving the series or Profile", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    for (const leave of ["series", "profile"] as const) {
        const h = await rail();
        const picker = "/catalog/items/series%3A1/unavailable-seasons?today=2026-12-26&library_id=7&image_size=small";
        const files = h.fake.hold(operations.listSeasonEpisodes("series:1", 1).path);
        const list = h.fake.hold(picker, true);
        h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
        h.fake.script(picker, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
        h.series.start(); await h.settle();
        assert.deepEqual(h.paths(), [capability, picker]);
        assert.equal(h.fake.heldReplies, 2);
        if (leave === "series") h.series.stop();
        else h.core.profiles.clear();
        list.release(); files.release(); await h.settle();
        assert.deepEqual(h.series.pickerEntries.map(entry => entry.id), ["season:1", "season:2"]);
        h.series.stop();
    }
});

test("a failed unavailable-season list retries on a later selection", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    const h = await rail();
    t.after(() => h.series.stop());
    const picker = "/catalog/items/series%3A1/unavailable-seasons?today=2026-12-26&library_id=7&image_size=small";
    h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(picker, problem(503, "server_error", "Offline"));
    h.series.start(); await h.settle();
    const pickerPaths = () => h.paths().filter(path => path === capability || path === picker);
    assert.deepEqual(pickerPaths(), [capability, picker]);
    h.fake.script(picker, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
    h.series.select(2); await h.settle();
    assert.deepEqual(h.series.pickerEntries.map(entry => entry.id), ["season:1", "season:2", "gap:3"]);
    assert.deepEqual(pickerPaths(), [capability, picker, picker]);
});

test("a failed next-day picker read keeps the last successful seasons", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    const h = await rail();
    t.after(() => h.series.stop());
    const pickerPath = (day: string) => `/catalog/items/series%3A1/unavailable-seasons?today=${day}&library_id=7&image_size=small`;
    const nextDay = new Date(2026, 11, 27, 0, 15);
    const first = pickerPath(localDateKey(today));
    const next = pickerPath(localDateKey(nextDay));
    h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(first, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
    h.series.start(); await h.settle();
    assert.deepEqual(h.series.gaps.unavailableSeasons.map(season => season.id), ["gap:3"]);
    h.fake.script(next, problem(503, "server_error", "Offline"));
    t.mock.timers.setTime(nextDay.getTime());
    await h.series.gaps.loadUnavailableSeasons();
    assert.deepEqual(h.series.gaps.unavailableSeasons.map(season => season.id), ["gap:3"]);
});

test("a late previous-day picker reply cannot overwrite the new day's seasons", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    const h = await rail();
    t.after(() => h.series.stop());
    const pickerPath = (day: string) => `/catalog/items/series%3A1/unavailable-seasons?today=${day}&library_id=7&image_size=small`;
    const nextDay = new Date(2026, 11, 27, 0, 15);
    const first = pickerPath(localDateKey(today));
    const next = pickerPath(localDateKey(nextDay));
    h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(first, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
    const stale = h.fake.hold(first, true);
    h.series.start(); await h.settle();
    assert.equal(h.fake.heldReplies, 1);
    h.fake.script(next, { status: 200, body: { items: [{ content_id: "gap:4", season_number: 4, state: "missing" }] } });
    t.mock.timers.setTime(nextDay.getTime());
    await h.series.gaps.loadUnavailableSeasons();
    assert.deepEqual(h.series.gaps.unavailableSeasons.map(season => season.id), ["gap:4"]);
    stale.release(); await h.settle();
    assert.deepEqual(h.series.gaps.unavailableSeasons.map(season => season.id), ["gap:4"], "a late previous-day reply never overwrites the new day");
});

test("a transient probe retries on a later selection, a slow list never delays files, and focus adds no reads", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, problem(503, "server_error", "Offline"), available);
    h.fake.script(list, { status: 200, body: { items: [gap] } });
    h.fake.script(statePath, { status: 200, body: { ...requestable, state: "none" } });
    const hold = h.fake.hold(list);
    h.series.start(); await h.settle();
    assert.deepEqual(h.paths(), [capability]);
    h.series.select(1); await h.settle();
    assert.deepEqual(h.paths(), [capability, capability, list]);
    assert.deepEqual(h.series.railEpisodes?.map(e => e.id), ["file:1", "file:2"]);
    hold.release(); await h.settle();
    assert.deepEqual(h.series.cards.map(c => c.episode.id), ["file:1", "ep:2", "file:2"]);
    h.series.focus("ep:2"); h.series.focus("file:1"); h.series.focus("ep:2"); await h.settle();
    assert.deepEqual(h.paths(), [capability, capability, list, statePath]);
    assert.equal(h.series.gaps.page(h.series.seasonNumber)?.request, undefined);
});

async function offeredRail() {
    const h = await rail();
    h.fake.script(capability, available);
    h.fake.script(list, { status: 200, body: { items: [gap, { ...gap, content_id: "ep:3", episode_number: 3 }] } });
    h.fake.script(statePath, { status: 200, body: requestable });
    h.series.start(); await h.settle();
    return h;
}

test("an episode that becomes missing on an open page is offered on the next selection, never by focus", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 26, 20) });
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    h.fake.script(list, { status: 200, body: { items: [{ ...gap, air_date: "2026-12-26" }] } });
    h.fake.script(statePath, { status: 200, body: requestable });
    h.series.start(); await h.settle();
    assert.equal(h.series.cards.find(card => card.episode.id === "ep:2")?.kind, "upcoming");
    h.series.select(1); await h.settle();
    assert.equal(h.paths().includes(statePath), false, "an upcoming episode has nothing to request");
    t.mock.timers.setTime(new Date(2026, 11, 27, 8).getTime());
    h.series.focus("ep:2"); await h.settle();
    assert.equal(h.series.cards.find(card => card.episode.id === "ep:2")?.kind, "missing");
    assert.equal(h.paths().includes(statePath), false, "focus asks nothing");
    h.series.select(1); await h.settle();
    h.series.select(1); await h.settle();
    assert.equal(h.paths().filter(path => path === statePath).length, 1);
    assert.deepEqual(h.series.gaps.page(1)?.request, offered);
});

test("a season offer is consumed once across cards, including a 401 that refreshes the Account", async t => {
    const h = await offeredRail();
    t.after(() => h.series.stop());
    const offer = h.series.gaps.page(h.series.seasonNumber)?.request;
    assert.ok(typeof offer === "object");
    h.fake.expireAccessTokens();
    h.series.gaps.submit(offer);
    h.series.gaps.submit(offer);
    await h.settle();
    h.series.gaps.submit(offer);
    await h.settle();
    const posts = h.fake.requests.filter(r => r.path === "/requests");
    assert.deepEqual(posts.map(r => [r.method, r.headers["x-profile-id"], r.body]), [["POST", "p-owner", offered]]);
    assert.ok(h.series.gaps.page(1)?.error);
});

test("disabled, disallowed and pre-route Servers keep the original rail without secondary reads", async t => {
    for (const reply of [problem(404, "not_found", "Older Server"), { status: 200, body: { ...available.body, allowed: false } }, { status: 200, body: { ...available.body, state: "disabled" } }]) {
        const h = await rail();
        t.after(() => h.series.stop());
        h.fake.script(capability, reply);
        h.series.start(); await h.settle();
        h.series.select(2); await h.settle();
        assert.deepEqual(h.paths(), [capability]);
        assert.deepEqual(h.series.cards.map(c => c.kind), ["playable", "playable"]);
    }
});

test("season, series and Profile changes cancel reads and discard even late offers", async () => {
    for (const path of [list, statePath]) for (const leave of ["season", "series", "profile"] as const) {
        const h = await rail();
        h.fake.script(capability, available);
        h.fake.script(list, { status: 200, body: { items: [gap] } });
        h.fake.script(statePath, { status: 200, body: requestable });
        const held = h.fake.hold(path, leave === "series");
        h.series.start(); await h.settle();
        assert.equal(h.fake.heldReplies, 1);
        if (leave === "season") h.series.select(2);
        if (leave === "series") h.series.stop();
        if (leave === "profile") h.core.profiles.clear();
        await h.settle();
        if (leave !== "series") assert.equal(h.fake.heldReplies, 0);
        const before = h.series.cards;
        held.release(); await h.settle();
        assert.deepEqual(h.series.cards, before);
        assert.equal(h.series.gaps.page(1)?.request, undefined);
        assert.equal(h.series.cards.some(card => card.kind === "missing"), leave === "season" && path === statePath,
            "a completed list remains in the adjacent season while its cancelled offer does not");
        h.series.stop();
    }
});

test("a failed list leaves playback alone, and an old Profile's confirmed offer cannot submit", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    h.fake.script(list, problem(503, "server_error", "Offline"));
    h.series.start(); await h.settle();
    assert.deepEqual(h.series.cards.map(c => c.episode.id), ["file:1", "file:2"]);
    assert.equal(h.paths().includes(statePath), false);
    const other = await offeredRail();
    t.after(() => other.series.stop());
    const offer = other.series.gaps.page(1)?.request;
    assert.ok(typeof offer === "object");
    other.core.profiles.clear();
    await other.series.gaps.submit(offer);
    assert.equal(other.paths().includes("/requests"), false);
});

test("the rail warms adjacent gaps before crossing seasons and keeps the matching offer without a focus read", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    h.fake.script(list, { status: 200, body: { items: [gap] } });
    h.fake.script(statePath, { status: 200, body: requestable });
    const adjacent = "/catalog/items/season%3A2/unavailable-episodes?library_id=7";
    h.fake.script(adjacent, { status: 200, body: { items: [{ ...gap, season_number: 2, episode_number: 0, content_id: "ep:0", air_date: "2099-12-20" }] } });
    h.series.start(); await h.settle();
    assert.deepEqual(h.series.cards.map(card => card.episode.id), ["file:1", "ep:2", "ep:0", "file:2"]);
    assert.deepEqual(h.paths(), [capability, list, statePath, adjacent]);
    const before = h.fake.requests.length;
    h.series.focus("ep:0");
    assert.equal(h.series.seasonNumber, 2);
    assert.equal(h.series.gaps.page(h.series.seasonNumber)?.request, undefined);
    h.series.focus("ep:2");
    assert.equal(h.series.seasonNumber, 1);
    assert.deepEqual(h.series.gaps.page(h.series.seasonNumber)?.request, offered);
    await h.settle();
    assert.equal(h.fake.requests.length, before);
});

test("a new visit folds an opened run again", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    const page = { status: 200, body: { items: [2, 3, 4, 5].map(n => ({ ...gap, content_id: "ep:" + n, episode_number: n })) } };
    h.fake.script(list, page, page);
    h.series.start(); await h.settle();
    const stack = h.series.cards[1]!;
    assert.equal(stack.kind, "stack");
    h.series.toggleGap(stack);
    assert.equal(h.series.cards[1]!.kind, "fold");
    h.series.stop();
    h.series.start(); await h.settle();
    assert.equal(h.series.cards[1]!.kind, "stack");
    assert.equal(h.series.cards.some(card => card.kind === "fold"), false);
});

test("returning to a cached rail restores gaps beside both the selected and adjacent library pages", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    const upcoming = { ...gap, air_date: "2099-01-02" };
    for (const number of [1, 2]) {
        const page = { status: 200, body: { items: [{ ...upcoming, season_number: number, content_id: "future:" + number }] } };
        h.fake.script("/catalog/items/season%3A" + number + "/unavailable-episodes?library_id=7", page, page);
    }
    for (let visit = 0; visit < 2; visit++) {
        h.series.start(); await h.settle();
        assert.deepEqual(h.series.cards.map(card => card.episode.id), ["file:1", "future:1", "file:2", "future:2"]);
        h.series.stop();
    }
});

test("an interrupted offer is checked again on Select, never by focusing a card", async t => {
    const h = await rail();
    t.after(() => h.series.stop());
    h.fake.script(capability, available);
    h.fake.script(list, { status: 200, body: { items: [gap] } });
    h.fake.script(statePath, { status: 200, body: requestable }, { status: 200, body: requestable });
    const hold = h.fake.hold(statePath, true);
    h.series.start(); await h.settle();
    h.series.focus("file:2"); h.series.focus("ep:2");
    hold.release(); await h.settle();
    assert.equal(h.series.gaps.page(1)?.request, undefined);
    assert.deepEqual(h.paths(), [capability, list, statePath]);
    h.series.select(1); await h.settle();
    assert.deepEqual(h.paths(), [capability, list, statePath, statePath]);
    assert.deepEqual(h.series.gaps.page(1)?.request, offered);
});

test("requesting one season invalidates the other season's offer, even if it arrives late", async t => {
    for (const late of [false, true]) {
        const h = await rail();
        t.after(() => h.series.stop());
        h.fake.script(capability, available);
        h.fake.script(list, { status: 200, body: { items: [gap] } });
        h.fake.script(statePath, { status: 200, body: requestable });
        const second = { ...offered, seasons: [2], catalog_season_id: "season:2" };
        const path = "/catalog/items/season%3A2/request-state?library_id=7";
        h.fake.script("/catalog/items/season%3A2/unavailable-episodes?library_id=7", { status: 200, body: { items: [{ ...gap, content_id: "ep:4", season_number: 2 }] } });
        h.fake.script(path, { status: 200, body: { ...requestable, season_number: 2, request: second } }, { status: 200, body: { state: "requested", season_number: 2, requested_by_viewer: true, following: false } });
        h.fake.script("/requests", { status: 201, body: { ...offered, id: "created", state: "pending", status: "pending", outcome: "active" } });
        const held = late ? h.fake.hold(path, true) : undefined;
        h.series.start(); await h.settle();
        const first = h.series.gaps.page(1)?.request;
        const other = h.series.gaps.page(2)?.request;
        assert.ok(typeof first === "object");
        assert.deepEqual(other, late ? undefined : second);
        if (late) assert.equal(h.fake.heldReplies, 1);
        await h.series.gaps.submit(first);
        held?.release(); await h.settle();
        assert.equal(h.series.gaps.page(1)?.request, "requested");
        assert.equal(h.series.gaps.page(2)?.request, undefined);
        if (typeof other === "object") await h.series.gaps.submit(other);
        assert.equal(h.paths().filter(path => path === "/requests").length, 1);
        h.series.select(2); await h.settle();
        assert.equal(h.paths().filter(asked => asked === path).length, 2, "the dropped offer is asked about again on the next selection");
        assert.equal(h.series.gaps.page(2)?.request, "requested");
    }
});

test("replacing one unavailable season does not discard another season's pending offer", async () => {
    const h = await connected(); await signIn(h);
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner"); assert.ok(owner); h.core.profiles.select(owner);
    const gaps = new EpisodeGaps(h.core.session, "series:1", "7", () => undefined);
    const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await h.clock.advance(0); };
    const picker = operations.unavailableSeasons("series:1", localDateKey(new Date()), "7").path;
    h.fake.script(capability, { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(picker, { status: 200, body: { items: [] } });
    await gaps.loadUnavailableSeasons();
    const oldSeason = { id: "gap:2-old", seasonNumber: 2, state: "missing" as const, airedEpisodeCount: 1, firstAirDate: undefined, posterUrl: undefined };
    const newSeason = { ...oldSeason, id: "gap:2-new" };
    const otherSeason = { id: "gap:1", seasonNumber: 1, state: "missing" as const, airedEpisodeCount: 1, firstAirDate: undefined, posterUrl: undefined };
    const episode = (id: string, seasonNumber: number) => ({ ...gap, content_id: id, season_number: seasonNumber });
    const otherList = operations.unavailableEpisodes(otherSeason.id, "7").path;
    const otherState = operations.seasonRequestState(otherSeason.id, 1, "7").path;
    const oldList = operations.unavailableEpisodes(oldSeason.id, "7").path;
    const oldState = operations.seasonRequestState(oldSeason.id, 2, "7").path;
    const newList = operations.unavailableEpisodes(newSeason.id, "7").path;
    const newState = operations.seasonRequestState(newSeason.id, 2, "7").path;
    h.fake.script(oldList, { status: 200, body: { items: [episode("old:episode", 2)] } });
    h.fake.script(oldState, { status: 200, body: { ...requestable, season_number: 2, request: { ...offered, seasons: [2], catalog_season_id: oldSeason.id } } });
    gaps.load(oldSeason, []); await settle();
    const held = h.fake.hold(otherState, true);
    h.fake.script(otherList, { status: 200, body: { items: [episode("other:episode", 1)] } });
    h.fake.script(otherState, { status: 200, body: { ...requestable, season_number: 1, request: { ...offered, seasons: [1], catalog_season_id: otherSeason.id } } });
    gaps.load(otherSeason, []); await settle();
    assert.equal(h.fake.heldReplies, 1);
    h.fake.script(newList, { status: 200, body: { items: [episode("new:episode", 2)] } });
    h.fake.script(newState, { status: 200, body: { ...requestable, season_number: 2, request: { ...offered, seasons: [2], catalog_season_id: newSeason.id } } });
    gaps.load(newSeason, []);
    held.release(); await settle();
    const first = gaps.page(1)?.request;
    const second = gaps.page(2)?.request;
    assert.ok(first && typeof first === "object");
    assert.ok(second && typeof second === "object");
    assert.equal(first.catalog_season_id, otherSeason.id);
    assert.equal(second.catalog_season_id, newSeason.id);
});

test("a new unavailable season content id drops the cached gap page and posts the new offer", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: today });
    const h = await connected(); await signIn(h);
    const owner = (await h.core.profiles.list()).find(profile => profile.id === "p-owner")!; h.core.profiles.select(owner);
    const catalog = new FakeDetails(); h.fake.catalog = catalog;
    const seasons = [{ id: "season:1", seasonNumber: 1, episodeCount: 1, title: "", posterUrl: undefined }];
    const fileEpisode = { content_id: "episode:fixture", type: "episode", series_id: "series:1", season_number: 1, episode_number: 1, title: "Episode 1", runtime: 30, played: false };
    const day = "2026-12-26", nextDay = "2026-12-27";
    const picker = operations.unavailableSeasons("series:1", day, "7").path;
    const nextPicker = operations.unavailableSeasons("series:1", nextDay, "7").path;
    const oldList = operations.unavailableEpisodes("gap:3", "7").path;
    const newList = operations.unavailableEpisodes("gap:3-new", "7").path;
    const oldState = operations.seasonRequestState("gap:3", 3, "7").path;
    const newState = operations.seasonRequestState("gap:3-new", 3, "7").path;
    const oldOffer = { ...offered, seasons: [3], catalog_season_id: "gap:3" };
    const newOffer = { ...offered, seasons: [3], catalog_season_id: "gap:3-new" };
    h.fake.script("/capabilities/unavailable-episodes", { status: 200, body: { ...available.body, unavailable_seasons: true } });
    h.fake.script(picker, { status: 200, body: { items: [{ content_id: "gap:3", season_number: 3, state: "missing" }] } });
    h.fake.script(oldList, { status: 200, body: { items: [{ ...fileEpisode, content_id: "gap:3:e1", season_number: 3, episode_number: 1, air_date: "2020-01-01" }] } });
    h.fake.script(oldState, { status: 200, body: { ...requestable, season_number: 3, request: oldOffer } });
    h.fake.script(nextPicker, { status: 200, body: { items: [{ content_id: "gap:3-new", season_number: 3, state: "missing" }] } });
    h.fake.script(newList, { status: 200, body: { items: [{ ...fileEpisode, content_id: "gap:3-new:e1", season_number: 3, episode_number: 1, air_date: "2020-01-01" }] } });
    h.fake.script(newState, { status: 200, body: { ...requestable, season_number: 3, request: newOffer } });
    h.fake.script("/requests", { status: 201, body: { ...newOffer, id: "created", state: "pending", status: "pending", outcome: "active" } });
    const series = new SeriesEpisodes(h.core.session, "series:1", seasons, () => undefined, 1, undefined, undefined, "7");
    const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await h.clock.advance(0); };
    series.start(); await settle();
    series.select(3); await settle();
    assert.equal(series.gaps.page(3)?.request && typeof series.gaps.page(3)?.request === "object", true);
    t.mock.timers.setTime(new Date(2026, 11, 27, 8).getTime());
    await series.gaps.loadUnavailableSeasons(); await settle();
    const next = series.gaps.page(3)?.request;
    assert.ok(next && typeof next === "object");
    await series.gaps.submit(next); await settle();
    const post = h.fake.requests.find(request => request.path === "/requests");
    assert.equal(post?.body?.catalog_season_id, "gap:3-new");
    assert.equal(h.fake.requests.filter(request => request.path === oldList).length, 1);
    assert.equal(h.fake.requests.filter(request => request.path === newList).length, 1);
    series.stop();
});
