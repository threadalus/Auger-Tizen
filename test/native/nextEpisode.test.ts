import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import type { RequestSpec } from "../../src/api/http.ts";
import { decodeEpisodes, decodeSeasons, decodeWatchDetail } from "../../src/contracts/v2/catalog.ts";
import { laterEpisodes, nextEpisode, onDeckPlay, onDeckPlays } from "../../src/player/nextEpisode.ts";

const SERIES = "opaque/series+9";
const CURRENT = "unparseable-current";
const NEXT = "opaque-next+?/";
const seasonPath = (season: number): string => `/catalog/series/${encodeURIComponent(SERIES)}/seasons/${season}/episodes`;
const watchPath = (id: string): string => `/watch/${encodeURIComponent(id)}`;
const seasonsPath = `/catalog/series/${encodeURIComponent(SERIES)}/seasons`;

function row(id: string, season: number, number: number, files: unknown[] = [{ file_id: `file-${id}` }]): Record<string, unknown> {
    return { content_id: id, season_number: season, episode_number: number, title: id, runtime: 42, files };
}

function watch(id: string, season: number, number: number, fileId = `file-${id}`): Record<string, unknown> {
    return { content_id: id, type: "episode", title: `Title ${id}`, series_id: SERIES, season_number: season, episode_number: number, user_data: { played: false }, versions: [{ file_id: fileId, duration_seconds: 2500 }] };
}

function rig(season = 1, number = 1): { data: Map<string, unknown>; reads: string[]; read: <T>(spec: RequestSpec<T>) => Promise<T> } {
    const data = new Map<string, unknown>([
        [watchPath(CURRENT), watch(CURRENT, season, number, "effective")],
        [seasonsPath, { items: [{ content_id: "season-opaque", season_number: season, title: "Season", episode_count: 2 }] }],
        [seasonPath(season), { items: [row(NEXT, season, number + 1), row(CURRENT, season, number)] }],
        [watchPath(NEXT), watch(NEXT, season, number + 1)],
    ]);
    const reads: string[] = [];
    return { data, reads, async read<T>(spec: RequestSpec<T>): Promise<T> {
        const path = spec.path.split("?")[0] ?? "";
        reads.push(path);
        const body = data.get(path);
        if (body instanceof Error) throw body;
        assert.ok(body !== undefined, `unexpected read ${path}`);
        return spec.decode(body);
    } };
}

test("next playable episode uses explicit numeric order and a fresh allowed file, ignoring progress hints", async () => {
    const r = rig(1, 9);
    r.data.set(seasonPath(1), { items: [row("later", 1, 12), row(NEXT, 1, 10), row(CURRENT, 1, 9)] });
    r.data.set(watchPath(NEXT), watch(NEXT, 1, 10));
    const result = await nextEpisode(r.read, CURRENT, "effective");
    assert.deepEqual(result, { contentId: NEXT, fileId: `file-${NEXT}`, title: `Title ${NEXT}`, startSeconds: 0, episode: true, seriesId: SERIES, seasonNumber: 1, episodeNumber: 10, watch: { played: false }, runtimeMinutes: 42 });
    assert.equal(r.reads[r.reads.length - 1], watchPath(NEXT));
});

test("later regular seasons are sorted and successful empty or unreadable media are skipped", async () => {
    const r = rig();
    r.data.set(seasonsPath, { items: [10, 3, 2, 1, 0].map(n => ({ content_id: `s${n}`, season_number: n, title: "Season", episode_count: 10, is_specials: n === 0, play_content_id: "wrong-hint" })) });
    r.data.set(seasonPath(1), { items: [row(CURRENT, 1, 1), row("missing", 1, 2, []), row("unreadable", 1, 3, [{ file_id: "bad", unreadable: true }]), row("empty-watch", 1, 4)] });
    r.data.set(watchPath("empty-watch"), { ...watch("empty-watch", 1, 4), versions: [] });
    r.data.set(seasonPath(2), { items: [] });
    r.data.set(seasonPath(3), { items: [row(NEXT, 3, 1)] });
    r.data.set(watchPath(NEXT), watch(NEXT, 3, 1));
    assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.contentId, NEXT);
    assert.equal(r.reads.includes(watchPath("unreadable")), false);
    assert.equal(r.reads.includes(seasonPath(0)), false);
    assert.equal(r.reads.includes(seasonPath(10)), false);
});

test("an exhausted episode sequence has no cross-title fallback", async () => {
    const r = rig();
    r.data.set(seasonPath(1), { items: [row(CURRENT, 1, 1)] });
    assert.equal(await nextEpisode(r.read, CURRENT, "effective"), undefined);
});

test("explicit specials stay within their own season; a regular sequence never enters specials", async () => {
    for (const season of [0, 7]) {
        const r = rig(season);
        r.data.set(seasonsPath, { items: [{ content_id: "specials", season_number: season, title: "Specials", episode_count: 2, is_specials: true }, { content_id: "regular", season_number: season + 1, title: "Regular", episode_count: 3 }] });
        assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.contentId, NEXT);
        r.data.set(seasonPath(season), { items: [row(CURRENT, season, 1)] });
        assert.equal(await nextEpisode(r.read, CURRENT, "effective"), undefined);
        assert.equal(r.reads.includes(seasonPath(season + 1)), false);
    }
});

test("the effective edition's explicit multi-episode range skips every covered number", async () => {
    const r = rig();
    r.data.set(watchPath(CURRENT), { ...watch(CURRENT, 1, 1), versions: [{ file_id: "requested", duration_seconds: 2500 }, { file_id: "effective", duration_seconds: 5000, multi_episode_start: 1, multi_episode_end: 3 }] });
    r.data.set(seasonPath(1), { items: [row("covered3", 1, 3), row(NEXT, 1, 4), row(CURRENT, 1, 1), row("covered2", 1, 2)] });
    r.data.set(watchPath(NEXT), watch(NEXT, 1, 4));
    assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.contentId, NEXT);
    assert.equal(r.reads.some(path => path.includes("covered")), false);
});

test("watched successors are offered from zero; confirmed partial progress uses existing resume semantics", async () => {
    for (const [played, position, duration, expected] of [[true, 120, 2500, 0], [false, 120, 2500, 120], [false, 2496, 2500, 0], [false, 120, 0, 120], [false, 0, 2500, 0]] as const) {
        const r = rig();
        r.data.set(watchPath(NEXT), { ...watch(NEXT, 1, 2), user_data: { played, position_seconds: position }, versions: [{ file_id: `file-${NEXT}`, duration_seconds: duration }] });
        assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.startSeconds, expected);
    }
});

test("request and authorization failures are errors, including an inaccessible intervening season", async () => {
    for (const status of [403, 404, 500]) {
        const r = rig();
        r.data.set(seasonPath(1), new ApiError({ kind: "http", status, retryAfterSeconds: undefined }));
        await assert.rejects(nextEpisode(r.read, CURRENT, "effective"), error => error instanceof ApiError && error.status === status);
    }
});

test("missing current identity, effective edition or current episode row must recover", async () => {
    for (const change of ["id", "file", "row", "series", "type"]) {
        const r = rig();
        const current = watch(CURRENT, 1, 1, "effective");
        if (change === "id") current.content_id = "another";
        if (change === "file") current.versions = [];
        if (change === "series") delete current.series_id;
        if (change === "type") current.type = "unknown";
        if (change === "row") r.data.set(seasonPath(1), { items: [] });
        r.data.set(watchPath(CURRENT), current);
        await assert.rejects(nextEpisode(r.read, CURRENT, "effective"));
        assert.equal(r.reads.includes(watchPath(NEXT)), false);
    }
});

test("the schema permits absent progress; a successful watch read then offers explicit zero without a saved claim", async () => {
    const r = rig();
    const current = watch(CURRENT, 1, 1, "effective");
    const candidate = watch(NEXT, 1, 2);
    delete current.user_data;
    delete candidate.user_data;
    r.data.set(watchPath(CURRENT), current);
    r.data.set(watchPath(NEXT), candidate);
    assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.startSeconds, 0);
});

test("a fresh candidate must match the authorized row and expose a readable permitted version", async () => {
    for (const change of ["id", "series", "season", "episode", "file"]) {
        const r = rig();
        const candidate = watch(NEXT, 1, 2);
        if (change === "id") candidate.content_id = "restricted";
        if (change === "series") candidate.series_id = "another-series";
        if (change === "season") candidate.season_number = 2;
        if (change === "episode") candidate.episode_number = 99;
        if (change === "file") candidate.versions = [{ file_id: "not-permitted-in-row", duration_seconds: 2500 }];
        r.data.set(watchPath(NEXT), candidate);
        if (change === "file") assert.equal(await nextEpisode(r.read, CURRENT, "effective"), undefined);
        else await assert.rejects(nextEpisode(r.read, CURRENT, "effective"));
    }
});

// PlayerViewModel.swift:5095-5124, silo-apple 9cf66a72.
test("an On Deck episode shows its own still, and the series' picture when the season has none or cannot be read", async () => {
    for (const [season, expected] of [
        [{ items: [{ ...row(NEXT, 1, 2), still_url: "/images/still.jpg", still_is_episode_still: true }] }, ["/images/still.jpg", true]],
        [{ items: [row(NEXT, 1, 2)] }, ["/images/series.jpg", false]],
        [new Error("down"), ["/images/series.jpg", false]],
    ] as const) {
        const r = rig();
        r.data.set(watchPath(CURRENT), { ...watch(CURRENT, 1, 1), series_id: "other-series" });
        r.data.set(seasonPath(1), season);
        r.data.set("/home/sections", { sections: [{ id: "next_up", section_type: "next_up", title: "Next Up", items: [
            { content_id: NEXT, type: "episode", title: "Pilot", series_id: SERIES, backdrop_url: "/images/series.jpg", backdrop_is_episode_still: false },
        ] }] });
        const result = await onDeckPlay(r.read, CURRENT);
        assert.deepEqual([result?.backdropUrl, result?.backdropIsEpisodeStill], expected);
    }
});

test("On Deck episodes from one season share a single season read", async () => {
    const r = rig();
    r.data.set(watchPath(CURRENT), { ...watch(CURRENT, 1, 1), series_id: "other-series" });
    r.data.set(watchPath("third"), watch("third", 1, 3));
    r.data.set(seasonPath(1), { items: [NEXT, "third"].map((id, n) => ({ ...row(id, 1, n + 2), still_url: `/images/${id}.jpg`, still_is_episode_still: true })) });
    r.data.set("/home/sections", { sections: [{ id: "next_up", section_type: "next_up", title: "Next Up", items: [NEXT, "third"].map(id =>
        ({ content_id: id, type: "episode", title: id, series_id: SERIES, backdrop_url: "/images/series.jpg", backdrop_is_episode_still: false })) }] });
    const result = await onDeckPlays(r.read, CURRENT);
    assert.deepEqual(result.map(item => item.backdropUrl), [`/images/${NEXT}.jpg`, "/images/third.jpg"]);
    assert.equal(r.reads.filter(path => path === seasonPath(1)).length, 1);
});

test("an On Deck episode keeps the card series title and the fresh season and episode numbers", async () => {
    const current = "episode:here";
    const other = "episode:there";
    const bodies = new Map<string, unknown>([
        [`/watch/${encodeURIComponent(current)}`, { ...watch(current, 1, 2), series_id: "series:here", series_title: "Harbor Lights" }],
        [`/watch/${encodeURIComponent(other)}`, { ...watch(other, 3, 4), series_id: "series:there", series_title: "Stale detail title", title: "Pilot" }],
        ["/home/sections", { sections: [{ id: "continue_watching", section_type: "continue_watching", title: "Continue Watching", items: [
            { content_id: current, type: "episode", title: "Current", series_id: "series:here", series_title: "Harbor Lights", season_number: 1, episode_number: 2 },
            { content_id: other, type: "episode", title: "Pilot", series_id: "series:there", series_title: "Night Shift", season_number: 9, episode_number: 8 },
        ] }] }],
    ]);
    const result = await onDeckPlay(async (spec) => {
        const path = spec.path.split("?")[0] ?? "";
        const body = bodies.get(path);
        assert.ok(body !== undefined, path);
        return spec.decode(body);
    }, current);
    assert.deepEqual(result, {
        contentId: other,
        fileId: `file-${other}`,
        title: "Pilot",
        overview: undefined,
        backdropUrl: undefined,
        startSeconds: 0,
        durationSeconds: 2500,
        episode: true,
        seriesId: "series:there",
        seriesTitle: "Night Shift",
        seasonNumber: 3,
        episodeNumber: 4,
        watch: { played: false },
    });
});

test("consumed malformed members fail visibly; no guessed range aliases or duration units", () => {
    for (const versions of [[{ file_id: "f", duration_seconds: 10, multi_episode_start: 1 }], [{ file_id: "f", duration_seconds: 10, multi_episode_start: 3, multi_episode_end: 1 }], [{ file_id: "f", duration_seconds: -1 }], [{ file_id: "f", duration: 42 }]]) {
        assert.throws(() => decodeWatchDetail({ ...watch(CURRENT, 1, 1), versions }));
    }
    assert.throws(() => decodeEpisodes({ items: [row(CURRENT, 1, 1, [{ file_id: "f", unreadable: "true" }])] }));
    assert.throws(() => decodeSeasons({ items: [{ content_id: "s", season_number: 1, title: "S", episode_count: 1, is_specials: "false" }] }));
});

function twoFiles(id: string, last?: string): Record<string, unknown> {
    return { ...watch(id, 1, 2), user_data: { played: false, ...(last === undefined ? {} : { last_file_id: last }) }, versions: [{ file_id: "uhd", duration_seconds: 2500, resolution: "2160p" }, { file_id: "fhd", duration_seconds: 2500, resolution: "1080p" }] };
}

test("the next episode ranks its files by the Resolution cap, ahead of the last-played file", async () => {
    const r = rig();
    r.data.set(seasonPath(1), { items: [row(CURRENT, 1, 1), row(NEXT, 1, 2, [{ file_id: "uhd" }, { file_id: "fhd" }])] });
    r.data.set(watchPath(NEXT), twoFiles(NEXT, "uhd"));
    assert.equal((await nextEpisode(r.read, CURRENT, "effective", undefined, "1080p"))?.fileId, "fhd");
    assert.equal((await nextEpisode(r.read, CURRENT, "effective"))?.fileId, "uhd", "no cap keeps the last-played file");
});

test("the next episode never picks a file the row marks unreadable, even when it fits the cap", async () => {
    const r = rig();
    r.data.set(seasonPath(1), { items: [row(CURRENT, 1, 1), row(NEXT, 1, 2, [{ file_id: "uhd" }, { file_id: "fhd", unreadable: true }])] });
    r.data.set(watchPath(NEXT), twoFiles(NEXT));
    assert.equal((await nextEpisode(r.read, CURRENT, "effective", undefined, "1080p"))?.fileId, "uhd");
});

test("an On Deck title ranks its files by the Resolution cap", async () => {
    const other = "movie:there";
    const bodies = new Map<string, unknown>([
        [`/watch/${encodeURIComponent(CURRENT)}`, watch(CURRENT, 1, 1)],
        [`/watch/${encodeURIComponent(other)}`, { content_id: other, type: "movie", title: "Heat", user_data: { played: false, last_file_id: "uhd" }, versions: [{ file_id: "uhd", duration_seconds: 6000, resolution: "2160p" }, { file_id: "fhd", duration_seconds: 6000, resolution: "1080p" }] }],
        ["/home/sections", { sections: [{ id: "continue_watching", section_type: "continue_watching", title: "Continue Watching", items: [{ content_id: other, type: "movie", title: "Heat" }] }] }],
    ]);
    const read = async <T>(spec: RequestSpec<T>): Promise<T> => spec.decode(bodies.get(spec.path.split("?")[0] ?? ""));
    assert.equal((await onDeckPlay(read, CURRENT, "1080p"))?.fileId, "fhd");
    assert.equal((await onDeckPlay(read, CURRENT))?.fileId, "uhd");
});

// Apple's PlayerNextUpEpisode takes the overview and still from the episode list it already read (PlayerViewModel.swift:119-135,
// silo-apple main f70e16a), so its card has the synopsis as soon as it has the title, without a second read (#697).
test("the next episode carries the season row's overview and still", async () => {
    const r = rig(1, 9);
    r.data.set(seasonPath(1), { items: [{ ...row(NEXT, 1, 10), overview: "A storm closes the harbor.", still_url: "/images/next-still.jpg" }, row(CURRENT, 1, 9)] });
    r.data.set(watchPath(NEXT), watch(NEXT, 1, 10));
    const result = await nextEpisode(r.read, CURRENT, "effective");
    assert.equal(result?.overview, "A storm closes the harbor.");
    assert.equal(result?.backdropUrl, "/images/next-still.jpg");
});

// PlayerView.episodeMetadataLine (silo-apple 449ba47 PlayerView.swift:1695-1709) reads the row's air date and runtime (#759).
test("the next episode carries the season row's air date and runtime", async () => {
    const r = rig(1, 9);
    r.data.set(seasonPath(1), { items: [{ ...row(NEXT, 1, 10), air_date: "2022-02-18", runtime: 57 }, row(CURRENT, 1, 9)] });
    r.data.set(watchPath(NEXT), watch(NEXT, 1, 10));
    const result = await nextEpisode(r.read, CURRENT, "effective");
    assert.equal(result?.airDate, "2022-02-18");
    assert.equal(result?.runtimeMinutes, 57);
});

test("the season row's still flag reaches the next episode, true or false", async () => {
    for (const flag of [true, false]) {
        const r = rig(1, 9);
        r.data.set(seasonPath(1), { items: [{ ...row(NEXT, 1, 10), still_url: "/images/next-still.jpg", still_is_episode_still: flag }, row(CURRENT, 1, 9)] });
        r.data.set(watchPath(NEXT), watch(NEXT, 1, 10));
        const result = await nextEpisode(r.read, CURRENT, "effective");
        assert.equal(result?.backdropIsEpisodeStill, flag);
    }
});

test("On Deck keeps fallback card progress out of authoritative spoiler watch state (#808)", async () => {
    const other = "episode:other";
    const bodies = new Map<string, unknown>([
        [`/watch/${encodeURIComponent(CURRENT)}`, watch(CURRENT, 1, 1)],
        [`/watch/${encodeURIComponent(other)}`, { content_id: other, type: "episode", title: "Pilot", series_id: "series:other", season_number: 1, episode_number: 1, user_data: { played: false, is_in_progress: false }, versions: [{ file_id: "f1", duration_seconds: 3600 }] }],
        ["/home/sections", { sections: [{ id: "continue_watching", section_type: "continue_watching", title: "Continue Watching", items: [{ content_id: other, type: "episode", title: "Pilot", series_id: "series:other", position_seconds: 300, duration_seconds: 3600 }] }] }],
    ]);
    const read = async <T>(spec: RequestSpec<T>): Promise<T> => spec.decode(bodies.get(spec.path.split("?")[0] ?? ""));
    const item = await onDeckPlay(read, CURRENT);
    assert.deepEqual(item?.watch, { played: false, isInProgress: false });
    assert.equal(item?.thumbnailPositionSeconds, undefined);
});

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
    const result: T[] = [];
    for await (const item of items) result.push(item);
    return result;
}

test("the player row stops at ten playable files across seasons, skipping covered episodes and specials", async () => {
    const r = rig();
    r.data.set(seasonsPath, { items: [3, 2, 1, 0].map(n => ({ content_id: "s" + n, season_number: n, title: "Season", episode_count: 12, is_specials: n === 2 })) });
    r.data.set(watchPath(CURRENT), { ...watch(CURRENT, 1, 1), versions: [{ file_id: "effective", duration_seconds: 5000, multi_episode_start: 1, multi_episode_end: 3 }] });
    r.data.set(seasonPath(1), { items: [row(CURRENT, 1, 1), row("covered", 1, 3), row("missing", 1, 4, []), row("unreadable", 1, 5, [{ file_id: "bad", unreadable: true }]),
        { ...row("pair", 1, 6), episode_number_end: 7, still_thumbhash: "AQID" }, row("second", 1, 7)] });
    r.data.set(watchPath("pair"), watch("pair", 1, 6));
    const episodes = Array.from({ length: 10 }, (_, i) => row("next" + i, 3, i + 1));
    r.data.set(seasonPath(3), { items: episodes.reverse() });
    for (let i = 0; i < 9; i++) r.data.set(watchPath("next" + i), watch("next" + i, 3, i + 1));
    const result = await collect(laterEpisodes(r.read, CURRENT, "effective"));
    assert.deepEqual(result.map(item => item.contentId), ["pair", "next0", "next1", "next2", "next3", "next4", "next5", "next6", "next7", "next8"]);
    assert.equal(result[0]?.backdropThumbhash, "AQID");
    assert.equal(r.reads.filter(path => path.startsWith("/watch/")).length, 11);
});

test("a special has only later specials, and the last one has no episode row", async () => {
    const r = rig(0);
    r.data.set(seasonsPath, { items: [0, 1].map(n => ({ content_id: "s" + n, season_number: n, title: "Season", episode_count: 2 })) });
    assert.deepEqual((await collect(laterEpisodes(r.read, CURRENT, "effective"))).map(item => item.contentId), [NEXT]);
    r.data.set(seasonPath(0), { items: [row(CURRENT, 0, 1)] });
    assert.deepEqual(await collect(laterEpisodes(r.read, CURRENT, "effective")), []);
    assert.equal(r.reads.includes(seasonPath(1)), false);
});
