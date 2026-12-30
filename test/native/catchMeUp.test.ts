// Catch Me Up on a title page against a scripted session: when it is offered, what it may ask for, and what it forgets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import type { AuthorizedSpec, NativeSession } from "../../src/session/session.ts";
import { CatchMeUp, type CatchMeUpTitle } from "../../src/ui/catchMeUp.ts";
import { ManualClock, settle } from "./support/clock.ts";

type Section = Record<string, unknown>;
const http = (status: number, retryAfterSeconds?: number): ApiError => new ApiError({ kind: "http", status, retryAfterSeconds });
const episode = (number: number, season = 1) => ({ id: `e${season}-${number}`, season, number, title: number === 2 ? "Episode 2" : "The Signal" });
const said = (text: string, number: number) => ({ text, episode: episode(number), line: { text: "A line.", start_seconds: 61 } });
const ready = (texts: readonly [string, number][], extra: Section = {}): Section => ({ state: "ready", language: "en", bullets: texts.map(([text, number]) => said(text, number)), ...extra });
const soFar = (text: string, upTo: number, extra: Section = {}): Section => ({ state: "ready", language: "en", up_to_seconds: upTo, exact: true, events: [{ text, line: { text: "Here.", start_seconds: 90 } }], ...extra });
const MISSING: Section = { state: "not_started", language: "en" };
const EMPTY: Section = { state: "empty", reason: "not_a_premiere" };

const EPISODE: CatchMeUpTitle = { contentId: "episode:3", fileId: "42", isMovie: false, season: 1, episode: 3, code: "S01E03", menuCode: "S1·E3", name: "Three", resumeSeconds: 766, savedPositionApplies: true, watched: "766" };
const MOVIE: CatchMeUpTitle = { ...EPISODE, contentId: "movie:1", isMovie: true, season: undefined, episode: undefined, code: undefined, menuCode: undefined };

function rig(first: CatchMeUpTitle | undefined = EPISODE) {
    const clock = new ManualClock();
    const server = {
        capability: { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true } as Section | ApiError,
        target: {} as Section | undefined,
        previously: MISSING, lastSeason: EMPTY, soFar: MISSING as Section | undefined,
        original: undefined as { previously?: Section; soFar?: Section } | ApiError | undefined,
        earlier: { items: [] } as unknown, earlierOriginal: undefined as unknown,
        read: undefined as ApiError | undefined,
        recap: (() => ({ state: "preparing", language: "en" })) as (kind: string) => Section | ApiError,
    };
    const state: { generation: number; title: CatchMeUpTitle | undefined } = { generation: 1, title: first };
    const log: string[] = [], signals: AbortSignal[] = [];
    const gate: { held?: (() => void)[] | undefined } = {};
    const answer = (spec: AuthorizedSpec<unknown>): unknown => {
        const [path = "", query = ""] = spec.path.split("?");
        const give = (body: unknown): unknown => { if (body instanceof ApiError) throw body; return spec.decode(body as never); };
        if (path.startsWith("/capabilities/")) return give(server.capability);
        if (path.endsWith("/recaps")) return give(server.recap((spec.body as Record<string, string>).kind!));
        const original = query.includes("original=true");
        if (path.endsWith("/earlier")) return give(original ? server.earlierOriginal : server.earlier);
        if (server.read !== undefined) throw server.read;
        if (original && server.original instanceof ApiError) throw server.original;
        const as = original && !(server.original instanceof ApiError) ? server.original : undefined;
        const target = server.target === undefined ? {} : { target: { content_id: decodeURIComponent(path.split("/")[2]!), file_id: new URLSearchParams(query).get("file_id"), resume_seconds: 766.5, catch_up_suggested: true, ...server.target } };
        const point = as?.soFar ?? server.soFar;
        return give({ ...target, chip_hidden: false, earlier_available: false, previously: as?.previously ?? server.previously, last_season: server.lastSeason, ...(point === undefined ? {} : { so_far: point }) });
    };
    const session = {
        get authorityGeneration() { return state.generation; },
        async call(spec: AuthorizedSpec<unknown>) {
            const body = spec.body as Record<string, unknown> | undefined;
            log.push(body === undefined ? spec.path : `POST ${JSON.stringify(body)}`);
            if (spec.signal) signals.push(spec.signal);
            if (gate.held !== undefined) await new Promise<void>(resolve => gate.held?.push(resolve));
            return answer(spec);
        },
    } as unknown as NativeSession;
    const events: string[] = [];
    const catchUp: CatchMeUp = new CatchMeUp({
        session, clock, title: () => state.title,
        show: () => { events.push("show"); },
        close: () => { events.push("close"); catchUp.close(); },
        changed: () => { events.push("changed"); },
    });
    return {
        catchUp, clock, server, state, signals, gate, events,
        taken: (): string[] => log.splice(0),
        move(title: CatchMeUpTitle | undefined) { state.title = title; catchUp.follow(); },
        async offer() { catchUp.start(); await clock.advance(350); log.length = 0; },
        async open() { await this.offer(); catchUp.open(); await clock.advance(450); },
    };
}
const posts = (log: readonly string[]): string[] => log.filter(entry => entry.startsWith("POST"));
const post = (kind: string, fileId = "42"): string => `POST ${JSON.stringify({ kind, file_id: fileId, app_language: "en" })}`;
const CAPABILITY = "/capabilities/watch-companion";
const read = (extra = "", id = "episode%3A3", file = "42"): string => `/watch/${id}/companion?file_id=${file}&title_page=true${extra}&app_language=en`;

test("a title page reads once whether to offer Catch Me Up and never asks for a recap", async () => {
    const r = rig();
    r.catchUp.start();
    assert.equal(r.catchUp.offered, false);
    await r.clock.advance(349);
    assert.deepEqual(r.taken(), [CAPABILITY]);
    await r.clock.advance(1);
    assert.deepEqual(r.taken(), [read()]);
    assert.equal(r.catchUp.offered, true);
    for (let again = 0; again < 3; again++) r.catchUp.follow();
    r.catchUp.stop();
    assert.equal(r.catchUp.offered, false);
    r.catchUp.start();
    await r.clock.advance(600_000);
    assert.deepEqual(r.taken(), [CAPABILITY, read()], "returning reads again");
    assert.equal(r.clock.scheduled, 0);
});

test("without a capability, a suggestion or anything to recap the page stays as it was", async () => {
    const available = { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true };
    for (const [change, requests] of [
        [{ capability: http(404) }, 1], [{ capability: http(403) }, 1], [{ capability: { ...available, state: "disabled" } }, 1], [{ capability: { ...available, state: "new" } }, 1],
        [{ capability: { ...available, recaps: false } }, 1], [{ capability: { ...available, allowed: false } }, 1],
        [{ read: http(404) }, 2], [{ read: http(409) }, 2], [{ read: http(422) }, 2],
        [{ previously: { state: "off" }, lastSeason: { state: "off" } }, 2], [{ previously: EMPTY, soFar: { state: "empty", reason: "no_subtitles" } }, 2],
        [{ target: { catch_up_suggested: false } }, 2], [{ target: { file_id: "43" } }, 2], [{ target: { content_id: "episode:4" } }, 2], [{ target: undefined }, 2],
    ] as const) {
        const r = rig();
        Object.assign(r.server, change);
        r.catchUp.start();
        await r.clock.advance(600_000);
        assert.equal(r.catchUp.offered, false, JSON.stringify(change));
        assert.equal(r.taken().length, requests, JSON.stringify(change));
        r.catchUp.open();
        await r.clock.advance(1000);
        assert.deepEqual([r.taken(), r.events], [[], []], JSON.stringify(change));
    }
});

test("a special, and a page that does not know its file, are not read for", async () => {
    for (const title of [undefined, { ...EPISODE, season: 0 }]) {
        const r = rig(title);
        r.state.title = title;
        r.catchUp.start();
        await r.clock.advance(1000);
        assert.deepEqual(r.taken(), [CAPABILITY]);
        assert.equal(r.catchUp.offered, false);
    }
});

test("a server that is down is read again until it answers", async () => {
    const r = rig();
    r.server.capability = http(503, 20);
    r.catchUp.start();
    await r.clock.advance(350);
    assert.deepEqual(r.taken(), [CAPABILITY]);
    r.server.capability = { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true };
    await r.clock.advance(19_649);
    assert.deepEqual(r.taken(), []);
    await r.clock.advance(1);
    assert.deepEqual(r.taken(), [CAPABILITY, read()]);
    assert.equal(r.catchUp.offered, true);
});

test("another episode, version or profile is another question, and a late answer is dropped", async () => {
    const r = rig();
    await r.offer();
    const next = { ...EPISODE, contentId: "episode:4", fileId: "50" };
    r.state.title = next;
    assert.equal(r.catchUp.offered, false, "even before the page says that it changed");
    r.gate.held = [];
    r.catchUp.follow();
    await r.clock.advance(350);
    r.move({ ...next, fileId: "51" });
    assert.ok(r.signals.at(-1)?.aborted);
    for (const release of r.gate.held.splice(0)) release();
    r.gate.held = undefined;
    await settle();
    assert.equal(r.catchUp.offered, false);
    await r.clock.advance(350);
    assert.deepEqual(r.taken(), [read("", "episode%3A4", "50"), read("", "episode%3A4", "51")]);
    assert.equal(r.catchUp.offered, true);
    r.move(EPISODE);
    assert.equal(r.catchUp.offered, true, "a title read before is remembered");
    r.state.generation++;
    assert.equal(r.catchUp.offered, false);
    r.catchUp.stop();
    assert.equal(r.clock.scheduled, 0);
});

test("opening asks once for each recap that is missing and follows it", async () => {
    const movie = rig(MOVIE);
    Object.assign(movie.server, { previously: { state: "empty", reason: "not_an_episode" } });
    await movie.open();
    assert.deepEqual(movie.taken(), [read("", "movie%3A1"), post("so_far")]);
    assert.deepEqual(movie.events, ["changed", "show"]);
    movie.server.soFar = soFar("They ran.", 750);
    await movie.clock.advance(3000);
    assert.deepEqual(movie.catchUp.recap?.stops.map(stop => [stop.kind, stop.summary]), [["current", ["They ran."]]]);
    assert.deepEqual(movie.taken(), [read("", "movie%3A1")]);
    await movie.clock.advance(600_000);
    assert.deepEqual(movie.taken(), []);

    const r = rig();
    await r.open();
    assert.deepEqual(r.taken(), [read("&open=last_season"), post("so_far"), post("previously")]);
    r.catchUp.open();
    await r.clock.advance(1000);
    assert.deepEqual(posts(r.taken()), []);
});

test("stored recaps cost nothing and make the season's timeline", async () => {
    const r = rig();
    r.server.previously = ready([["They left.", 2], ["They met.", 1]]);
    r.server.lastSeason = { state: "ready", range: { season: 0, first_episode: 1, last_episode: 8 }, bullets: [said("Before.", 8)] };
    r.server.soFar = soFar("They ran.", 750);
    r.server.earlier = { items: [{ episode: episode(2), events: [said("They left by boat.", 2)] }, { episode: episode(1), events: [said("They met at dawn.", 1), said("They spoke.", 1)] }] };
    await r.open();
    assert.deepEqual(r.taken(), [read("&open=last_season"), "/watch/episode%3A3/companion/earlier?file_id=42&recapped=true&app_language=en"]);
    const recap = r.catchUp.recap!;
    assert.deepEqual(recap.stops.map(stop => [stop.id, stop.number, stop.name, stop.summary, stop.sentences.length]), [
        ["last-season", undefined, undefined, [], 1], ["e1-1", 1, "The Signal", ["They met."], 2], ["e1-2", 2, "Episode 2", ["They left."], 1], ["current", 3, undefined, ["They ran."], 1],
    ]);
    recap.openStopWith("e1-1");
    assert.equal(recap.openStop?.sentences[0]?.text, "They met at dawn.");
    recap.openStopWith("last-season");
    await r.clock.advance(1000);
    assert.deepEqual(r.taken(), [], "opening a stop reads and asks for nothing");
});

test("Try Again asks for that recap once more", async () => {
    const r = rig();
    r.server.soFar = undefined;
    r.server.recap = () => http(500);
    await r.open();
    assert.deepEqual(posts(r.taken()), [post("previously")]);
    const reader = r.catchUp.recap!.reader;
    assert.equal(reader.status("previously"), "retry");
    for (let again = 0; again < 2; again++) {
        reader.retry("previously");
        await settle();
        assert.deepEqual(posts(r.taken()), [post("previously")]);
    }
    await r.clock.advance(600_000);
    assert.deepEqual(posts(r.taken()), []);
});

test("a position saved on another cut leaves So far out", async () => {
    const r = rig({ ...EPISODE, savedPositionApplies: false, resumeSeconds: undefined });
    r.server.soFar = soFar("They ran.", 750);
    await r.open();
    assert.deepEqual(posts(r.taken()), [post("previously")]);
    assert.deepEqual(r.catchUp.recap?.stops, []);
    const nothing = rig({ ...EPISODE, savedPositionApplies: false });
    nothing.server.previously = EMPTY;
    await nothing.offer();
    assert.equal(nothing.catchUp.offered, false);
});

test("a resume point that moved back takes the text past it away", async () => {
    const r = rig();
    r.server.previously = { state: "preparing" };
    r.server.soFar = soFar("They ran.", 750);
    await r.open();
    r.catchUp.recap!.setReading(r.catchUp.recap!.stops.at(-1));
    r.server.target = { resume_seconds: 60 };
    r.server.soFar = undefined;
    await r.clock.advance(3000);
    assert.deepEqual(r.catchUp.recap?.stops, []);
});

test("another episode or profile closes the recap and drops what still comes", async () => {
    for (const change of [(r: ReturnType<typeof rig>) => r.move({ ...EPISODE, fileId: "43" }), (r: ReturnType<typeof rig>) => { r.state.generation++; r.catchUp.follow(); }, (r: ReturnType<typeof rig>) => r.move(undefined)]) {
        const r = rig();
        await r.offer();
        r.gate.held = [];
        r.catchUp.open();
        await r.clock.advance(450);
        assert.deepEqual(r.events, ["changed", "show"], "a slow server does not hold the panel up");
        change(r);
        assert.deepEqual(r.events, ["changed", "show", "close"]);
        assert.equal(r.catchUp.recap, undefined);
        assert.ok(r.signals.every((signal, index) => index < 2 || signal.aborted));
        for (const release of r.gate.held.splice(0)) release();
        r.catchUp.stop();
        await r.clock.advance(1000);
        assert.deepEqual(posts(r.taken()), []);
        assert.equal(r.clock.scheduled, 0);
    }
    const early = rig();
    await early.offer();
    early.gate.held = [];
    early.catchUp.open();
    await early.clock.advance(100);
    early.move({ ...EPISODE, contentId: "episode:4" });
    early.catchUp.stop();
    await early.clock.advance(1000);
    assert.deepEqual(early.events, ["changed"], "a title that changed meanwhile never opens");
});

test("a recap that turns out to have nothing is not offered again", async () => {
    const r = rig();
    r.server.previously = EMPTY;
    r.server.recap = () => ({ state: "empty", reason: "no_subtitles" });
    await r.open();
    r.server.soFar = { state: "empty", reason: "no_subtitles" };
    r.catchUp.recap!.reader.showOriginal(false);
    await settle();
    r.catchUp.close();
    assert.equal(r.catchUp.offered, false);
    const off = rig();
    await off.offer();
    off.server.read = http(409);
    off.catchUp.open();
    await off.clock.advance(450);
    assert.equal(off.catchUp.recap?.reader.status("previously"), "off");
    off.catchUp.close();
    assert.equal(off.catchUp.offered, false);
    const down = rig();
    await down.offer();
    down.server.read = http(500);
    down.catchUp.open();
    await down.clock.advance(60_000);
    down.catchUp.close();
    assert.equal(down.catchUp.offered, true, "a server that did not answer said nothing about the title");
});

test("Show original switches the whole timeline and keeps each language's text and failure apart", async () => {
    const translation = { state: "ready", language: "en" };
    const r = rig();
    r.server.previously = ready([["They met.", 1]], { language: "fr", translation });
    r.server.soFar = soFar("They ran.", 750, { language: "fr", translation });
    r.server.earlier = { items: [{ episode: episode(1), events: [said("Ils se rencontrent.", 1)], translation: { state: "not_started", language: "en" } }] };
    r.server.original = { previously: ready([["Ils se parlent.", 1]], { language: "fr" }), soFar: soFar("Ils courent.", 750, { language: "fr" }) };
    r.server.earlierOriginal = { items: [{ episode: episode(1), events: [said("Ils se rencontrent.", 1)] }] };
    await r.open();
    const recap = r.catchUp.recap!;
    const texts = () => recap.stops.map(stop => [stop.summary[0], stop.sentences[0]?.text]);
    assert.deepEqual(texts(), [["They met.", "They met."], ["They ran.", "They ran."]], "an untranslated episode reads as the translated recap");
    assert.deepEqual(recap.translatedKinds, ["previously"]);
    recap.reader.showOriginal(true);
    await settle();
    assert.deepEqual(texts(), [["Ils se parlent.", "Ils se rencontrent."], ["Ils courent.", "Ils courent."]]);
    recap.reader.showOriginal(false);
    await settle();
    assert.deepEqual(texts(), [["They met.", "They met."], ["They ran.", "They ran."]]);
    r.server.original = http(500);
    recap.reader.showOriginal(true);
    await settle();
    assert.deepEqual([texts(), recap.reader.originalFailed], [[["Ils se parlent.", "Ils se rencontrent."], ["Ils courent.", "Ils courent."]], false], "an original read before is kept");
    const failing = rig();
    Object.assign(failing.server, { previously: r.server.previously, soFar: r.server.soFar, earlier: r.server.earlier, original: http(500) });
    await failing.open();
    failing.catchUp.recap!.reader.showOriginal(true);
    await settle();
    assert.equal(failing.catchUp.recap!.reader.originalFailed, true);
    assert.deepEqual(failing.catchUp.recap!.stops.map(stop => stop.summary[0]), ["They met.", "They ran."]);
    assert.deepEqual(posts(r.taken()), []);
});

test("episodes that cannot be read leave the recap as it is, and are not asked for without end", async () => {
    const r = rig();
    r.server.previously = ready([["They met.", 1]]);
    r.server.soFar = soFar("They ran.", 750);
    r.server.earlier = http(500);
    await r.open();
    await r.clock.advance(600_000);
    const recap = r.catchUp.recap!;
    assert.deepEqual(recap.stops.map(stop => [stop.id, stop.summary[0], stop.sentences[0]?.text]), [["e1-1", "They met.", "They met."], ["current", "They ran.", "They ran."]]);
    assert.equal(recap.previouslyStatus, undefined);
    assert.equal(r.taken().filter(path => path.includes("/earlier")).length, 4);
    assert.equal(r.clock.scheduled, 0);
    r.catchUp.close();
    assert.equal(r.catchUp.offered, true);
});
