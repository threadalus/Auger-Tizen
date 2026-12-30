// The player's Watch Companion against a scripted session: what it asks for, when it may spend, and what it forgets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { decodeWatchCompanion, decodeWatchCompanionCapability, decodeWatchCompanionEarlier, decodeWatchDialogueLines, decodeWatchRecapReceipt } from "../../src/contracts/v2/watchCompanion.ts";
import type { AuthorizedSpec, NativeSession } from "../../src/session/session.ts";
import { WatchCompanion, type WatchCompanionPlayback } from "../../src/player/watchCompanion.ts";
import { ManualClock, settle } from "./support/clock.ts";

type Section = Record<string, unknown>;
interface Server {
    capability: Record<string, unknown> | ApiError;
    previously: Section;
    /** Previously on as written, when it is not in the viewer's language. */
    original: Section | ApiError | undefined;
    lastSeason: Section;
    soFar: Section | undefined;
    earlierAvailable: boolean;
    earlier: unknown;
    lines: unknown;
    read: ApiError | undefined;
    recap: (body: Record<string, unknown>) => Section | ApiError;
}

const episode = (number: number, season = 1) => ({ id: `e${season}-${number}`, season, number, title: `Episode ${number}` });
const ready = (text: string, extra: Section = {}): Section => ({ state: "ready", language: "en", bullets: [{ text, episode: episode(2), line: { text: "A line.", start_seconds: 61 } }], ...extra });
const soFarText = (text: string, upTo: number, extra: Section = {}): Section => ({ state: "ready", language: "en", up_to_seconds: upTo, exact: true, events: [{ text, line: { text: "Here.", start_seconds: 90 } }], ...extra });
const http = (status: number, retryAfterSeconds?: number): ApiError => new ApiError({ kind: "http", status, retryAfterSeconds });

function rig(over: Partial<WatchCompanionPlayback> = {}) {
    const clock = new ManualClock();
    const server: Server = {
        capability: { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true },
        previously: { state: "not_started", language: "en" }, original: undefined, lastSeason: { state: "empty", reason: "not_a_premiere" }, soFar: { state: "not_started", language: "en", up_to_seconds: 300, exact: true },
        earlierAvailable: false, earlier: { items: [], page: { has_more: false } }, lines: { state: "ready", lines: [], fallback: false }, read: undefined,
        recap: () => ({ state: "preparing", language: "en" }),
    };
    const log: string[] = [];
    const signals: AbortSignal[] = [];
    /** Set to hold every answer until released. */
    const gate: { held?: (() => void)[] | undefined } = {};
    const state = { generation: 1, canSeek: true, accepts: true };
    let playback: WatchCompanionPlayback | undefined = {
        contentId: "episode:3", fileId: "42", playbackAttemptId: "attempt-1", positionSeconds: 305.4, isPaused: false, isMovie: false, hasTextSubtitles: true, subtitleLanguage: "en", ...over,
    };
    const answer = (spec: AuthorizedSpec<unknown>): unknown => {
        const [path = "", query = ""] = spec.path.split("?");
        if (path === "/capabilities/watch-companion") {
            if (server.capability instanceof ApiError) throw server.capability;
            return decodeWatchCompanionCapability(server.capability);
        }
        if (path.endsWith("/companion/recaps")) {
            const section = server.recap(spec.body as Record<string, unknown>);
            if (section instanceof ApiError) throw section;
            return decodeWatchRecapReceipt(section, section.state === "preparing" ? 202 : 200, 3);
        }
        if (path.endsWith("/companion/earlier")) {
            if (server.earlier instanceof ApiError) throw server.earlier;
            return decodeWatchCompanionEarlier(server.earlier);
        }
        if (path.endsWith("/dialogue/lines")) {
            if (server.lines instanceof ApiError) throw server.lines;
            return decodeWatchDialogueLines(server.lines);
        }
        if (server.read !== undefined) throw server.read;
        const original = query.includes("original=true");
        if (original && server.original instanceof ApiError) throw server.original;
        return decodeWatchCompanion({ chip_hidden: false, earlier_available: server.earlierAvailable, previously: original ? server.original : server.previously, last_season: server.lastSeason, ...(query.includes("at=") ? { so_far: server.soFar } : {}) });
    };
    const session = {
        get authorityGeneration() { return state.generation; },
        async call(spec: AuthorizedSpec<unknown>) {
            const body = spec.body as Record<string, unknown> | undefined;
            log.push(body === undefined ? spec.path.replace(/^\/watch\/episode%3A\d\//, "") : `POST ${String(body.kind)}${body.at_seconds === undefined ? "" : ` ${String(body.at_seconds)}`} ${String(body.playback_attempt_id)}`);
            if (spec.signal) signals.push(spec.signal);
            if (gate.held !== undefined) await new Promise<void>(resolve => gate.held?.push(resolve));
            return answer(spec);
        },
    } as unknown as NativeSession;
    let changes = 0;
    const companion = new WatchCompanion({
        session, clock,
        playback: () => playback,
        reportProgress: async () => { log.push("progress"); return state.accepts ? playback?.positionSeconds : undefined; },
        pauseForCompanion: () => { log.push("pause"); },
        resumeAfterCompanion: () => { log.push("resume"); },
        seekTo: seconds => { log.push(`seek ${seconds}`); },
        setPaused: paused => { log.push(`paused ${paused}`); },
        canSeek: () => state.canSeek,
    }, () => { changes++; });
    const taken = (): string[] => log.splice(0);
    return {
        companion, clock, server, state, signals, gate, taken,
        get changes() { return changes; },
        move(next: Partial<WatchCompanionPlayback> | undefined) { playback = next === undefined ? undefined : { ...playback, ...next } as WatchCompanionPlayback; companion.update(); },
        async offer() { companion.update(); await settle(); taken(); },
        async open(section?: "previously" | "so_far" | "just_said") {
            await this.offer();
            companion.open();
            if (section !== undefined) companion.select(section);
            await settle();
        },
    };
}
const posts = (log: readonly string[]): string[] => log.filter(entry => entry.startsWith("POST"));
const OFFER = "companion?file_id=42&app_language=en";

test("a playback reads once what its library offers, and sends nothing else until the panel opens", async () => {
    const r = rig();
    r.companion.update();
    await settle();
    r.move({ positionSeconds: 320 });
    await r.clock.advance(600_000);
    assert.deepEqual(r.taken(), ["/capabilities/watch-companion", OFFER]);
    assert.equal(r.companion.button, "recaps");
    assert.deepEqual(r.companion.sections, ["previously", "so_far", "just_said"]);
    assert.equal(r.clock.scheduled, 0);
});

test("a server that offers nothing shows no button and is not asked again", async () => {
    const off = { state: "available", allowed: true, revision: "1", text_provider: "set", just_said: true, recaps: true };
    for (const capability of [http(404), { ...off, state: "disabled" }, { ...off, state: "not_configured" }, { ...off, state: "new_state" }, { ...off, allowed: false }]) {
        const r = rig();
        r.server.capability = capability;
        r.companion.update();
        await settle();
        await r.clock.advance(600_000);
        assert.deepEqual(r.taken(), ["/capabilities/watch-companion"]);
        assert.equal(r.companion.button, undefined);
        r.companion.open();
        assert.equal(r.companion.isOpen, false);
        assert.deepEqual(r.taken(), []);
    }
});

test("without recaps only Just said is offered, and only where subtitles are text", async () => {
    const r = rig();
    r.server.previously = r.server.lastSeason = { state: "off" };
    await r.offer();
    assert.equal(r.companion.button, "just_said");
    assert.deepEqual(r.companion.sections, ["just_said"]);
    r.move({ hasTextSubtitles: false });
    assert.equal(r.companion.button, undefined);
    const movie = rig({ isMovie: true });
    movie.server.previously = { state: "empty", reason: "not_an_episode" };
    await movie.offer();
    assert.deepEqual(movie.companion.sections, ["so_far", "just_said"]);
});

test("a server that is down while the film starts is read again until it answers", async () => {
    const r = rig();
    r.server.read = http(503, 20);
    r.companion.update();
    await settle();
    assert.equal(r.companion.button, undefined);
    r.taken();
    await r.clock.advance(19_999);
    assert.deepEqual(r.taken(), []);
    r.server.read = undefined;
    await r.clock.advance(1);
    assert.deepEqual(r.taken(), ["/capabilities/watch-companion", OFFER]);
    assert.equal(r.companion.button, "recaps");
});

test("the section that opens follows the position and whether the film was playing", async () => {
    for (const [playback, expected] of [
        [{ positionSeconds: 60 }, "previously"], [{ positionSeconds: 60, isMovie: true }, "just_said"],
        [{ positionSeconds: 300, isPaused: true }, "so_far"], [{ positionSeconds: 300 }, "just_said"],
    ] as const) {
        const r = rig(playback);
        await r.open();
        assert.equal(r.companion.section, expected);
        assert.equal(r.taken()[0], "pause");
        r.companion.close();
        assert.equal(r.taken().at(-1), "resume");
    }
});

test("opening Previously on reads it, reports the position, asks once and follows it until it is written", async () => {
    const r = rig();
    await r.open("previously");
    assert.deepEqual(r.taken(), ["pause", "dialogue/lines?file_id=42&at=305&language=en", OFFER, "progress", "POST previously attempt-1"]);
    assert.equal(r.companion.recap?.status("previously"), "writing");
    r.server.previously = { state: "preparing", language: "en" };
    await r.clock.advance(3000);
    assert.deepEqual(r.taken(), [OFFER]);
    r.server.previously = ready("They met.");
    await r.clock.advance(3000);
    assert.equal(r.companion.recap?.status("previously"), "ready");
    assert.equal(r.companion.recap?.sentences("previously")[0]?.text, "They met.");
    r.taken();
    await r.clock.advance(600_000);
    assert.deepEqual(r.taken(), []);
    assert.equal(r.clock.scheduled, 0);
});

test("a recap that is stored is shown and costs nothing", async () => {
    const r = rig();
    r.server.previously = ready("Stored.");
    await r.open("previously");
    assert.deepEqual(posts(r.taken()), []);
    assert.equal(r.companion.recap?.sentences("previously")[0]?.text, "Stored.");
});

test("a failed recap is asked for again only with Try Again, once the server would try", async () => {
    const r = rig();
    r.server.previously = { state: "failed", retry_after_seconds: 900 };
    await r.open("previously");
    assert.deepEqual(posts(r.taken()), []);
    assert.equal(r.companion.recap?.status("previously"), "failed");
    r.companion.recap?.retry("previously");
    await settle();
    assert.deepEqual(r.taken(), []);
    await r.clock.advance(900_000);
    assert.equal(r.companion.recap?.status("previously"), "retry");
    assert.deepEqual(r.taken(), []);
    r.server.previously = { state: "failed" };
    r.companion.recap?.retry("previously");
    await settle();
    assert.deepEqual(posts(r.taken()), ["POST previously attempt-1"]);
});

test("a recap still missing after it was asked for waits for the viewer", async () => {
    const r = rig();
    await r.open("previously");
    r.taken();
    await r.clock.advance(3000);
    assert.deepEqual(r.taken(), [OFFER]);
    assert.equal(r.companion.recap?.status("previously"), "retry");
    await r.clock.advance(600_000);
    assert.deepEqual(r.taken(), []);
});

test("a recap that turns to another language is asked for once more, and never twice in one language", async () => {
    const r = rig();
    await r.open("previously");
    r.taken();
    r.server.previously = { state: "not_started", language: "de" };
    await r.clock.advance(3000);
    assert.deepEqual(posts(r.taken()), ["POST previously attempt-1"]);
    r.server.previously = { state: "not_started", language: "en" };
    await r.clock.advance(60_000);
    assert.deepEqual(posts(r.taken()), []);
});

test("a stored recap in another language asks once for its translation", async () => {
    const r = rig();
    r.server.previously = ready("Bonjour.", { language: "fr", translation: { state: "not_started", language: "en" } });
    r.server.recap = () => ready("Bonjour.", { language: "fr", translation: { state: "preparing", language: "en" } });
    await r.open("previously");
    assert.deepEqual(posts(r.taken()), ["POST previously attempt-1"]);
    assert.deepEqual(r.companion.recap?.translationNote("previously"), { state: "translating" });
    r.server.previously = ready("Hello.", { language: "fr", translation: { state: "ready", language: "en" } });
    await r.clock.advance(3000);
    assert.equal(r.companion.recap?.sentences("previously")[0]?.text, "Hello.");
    assert.deepEqual(r.companion.recap?.translationNote("previously"), { state: "translated", from: "fr" });
    assert.deepEqual(posts(r.taken()), []);
});

test("new text waits while the viewer is on the old", async () => {
    const r = rig();
    r.server.previously = ready("Bonjour.", { language: "fr", translation: { state: "preparing", language: "en" } });
    await r.open("previously");
    r.companion.recap?.setReading("previously", true);
    r.server.previously = ready("Hello.", { language: "fr", translation: { state: "ready", language: "en" } });
    await r.clock.advance(3000);
    assert.equal(r.companion.recap?.sentences("previously")[0]?.text, "Bonjour.");
    r.companion.recap?.setReading("previously", false);
    assert.equal(r.companion.recap?.sentences("previously")[0]?.text, "Hello.");
});

test("So far is read and asked for at the position the server accepted", async () => {
    const r = rig({ isPaused: true });
    await r.open();
    assert.deepEqual(r.taken(), ["pause", "progress", "companion?file_id=42&at=305&app_language=en", "progress", "POST so_far 305 attempt-1"]);
    assert.equal(r.companion.recap?.soFarPoint, 300);
    r.companion.close();
    r.server.soFar = soFarText("Later.", 600);
    r.move({ positionSeconds: 610 });
    r.companion.open();
    await settle();
    assert.ok(r.taken().includes("companion?file_id=42&at=610&app_language=en"), "opened again it covers the new position");
});

test("So far spends nothing before two minutes or when the server refuses the position", async () => {
    const early = rig({ positionSeconds: 100 });
    await early.open("so_far");
    assert.equal(early.companion.recap?.status("so_far"), "too_early");
    assert.deepEqual(early.taken().filter(entry => entry.startsWith("companion") || entry.startsWith("POST")).slice(1), []);
    const refused = rig({ isPaused: true });
    refused.state.accepts = false;
    await refused.open();
    await refused.clock.advance(60_000);
    assert.deepEqual(refused.taken(), ["pause", "progress", "progress", "progress", "progress"]);
    assert.equal(refused.companion.recap?.status("so_far"), "retry");
});

test("an earlier So far stands in while the newer one is written", async () => {
    const r = rig({ isPaused: true });
    r.server.soFar = soFarText("Old.", 240, { state: "not_started", exact: false });
    await r.open();
    assert.equal(r.companion.recap?.sentences("so_far")[0]?.text, "Old.");
    assert.equal(r.companion.recap?.writesSoFarUpTo, 300);
    r.server.soFar = soFarText("Old.", 240, { state: "failed", exact: false });
    await r.clock.advance(3000);
    assert.equal(r.companion.recap?.newerSoFarFailed, true);
});

test("moving back closes a So far that tells more than the viewer saw", async () => {
    const r = rig({ isPaused: true });
    r.server.soFar = soFarText("Spoiler.", 300);
    await r.open();
    r.move({ positionSeconds: 299.8 });
    assert.equal(r.companion.isOpen, true, "a paused clock may settle a moment earlier");
    r.move({ positionSeconds: 200 });
    assert.equal(r.companion.isOpen, false);
});

test("Last season is read with its text only once it is opened", async () => {
    const r = rig();
    r.server.previously = { state: "empty", reason: "nothing_earlier" };
    r.server.lastSeason = { state: "ready", language: "en", range: { season: 1, first_episode: 1, last_episode: 8 } };
    await r.open("previously");
    r.taken();
    r.server.lastSeason = { ...r.server.lastSeason, bullets: [{ text: "Then.", episode: episode(8) }] };
    r.companion.toggleLastSeason();
    await settle();
    assert.deepEqual(r.taken(), ["companion?file_id=42&open=last_season&app_language=en"]);
    assert.equal(r.companion.recap?.sentences("last_season")[0]?.text, "Then.");
});

test("earlier pages list the episodes before the recap's and only read", async () => {
    const r = rig();
    r.server.previously = ready("Known.");
    r.server.earlierAvailable = true;
    r.server.earlier = { items: [{ episode: episode(4), synopsis: "Four." }], page: { has_more: true, next_cursor: "c1" } };
    await r.open("previously");
    r.taken();
    r.companion.showEarlier();
    await settle();
    r.server.earlier = http(500);
    r.companion.showMoreEarlier();
    r.companion.showMoreEarlier();
    await settle();
    assert.equal(r.companion.earlier?.failed, true);
    r.server.earlier = { items: [{ episode: episode(3), synopsis: "Three." }], page: { has_more: false } };
    r.companion.showMoreEarlier();
    await settle();
    assert.deepEqual(r.companion.earlier?.episodes.map(item => item.episode.number), [4, 3]);
    assert.equal(r.companion.earlier?.newest, 1);
    assert.deepEqual(r.taken(), ["companion/earlier?file_id=42", "companion/earlier?file_id=42&cursor=c1", "companion/earlier?file_id=42&cursor=c1"]);
});

test("Just said reads the lines before the position, follows a server still reading, and replays with a lead-in", async () => {
    const r = rig({ subtitleLanguage: "de-AT" });
    r.server.lines = { state: "preparing", lines: [], fallback: false };
    await r.open();
    assert.deepEqual(r.taken(), ["pause", "dialogue/lines?file_id=42&at=305&language=de-AT"]);
    r.server.lines = { state: "ready", lines: [{ text: "Home.", start_seconds: 300.5, end_seconds: 302 }], language: "en", fallback: true };
    await r.clock.advance(3000);
    assert.equal(r.companion.justSaidLanguage, "en");
    assert.equal(r.companion.justSaid.state, "lines");
    r.taken();
    r.move({ isPaused: true });
    r.companion.playFrom(299.5);
    assert.deepEqual(r.taken(), ["resume", "seek 299.5", "paused false"]);
    assert.equal(r.companion.isOpen, false);
});

test("a Watch Party guest cannot seek from the panel", async () => {
    const r = rig();
    r.state.canSeek = false;
    await r.open();
    r.taken();
    r.companion.playFrom(100);
    assert.deepEqual(r.taken(), []);
    assert.equal(r.companion.isOpen, true);
});

test("Just said gives up after four failures and leaves no timer", async () => {
    const r = rig();
    r.server.lines = http(500);
    await r.open();
    await r.clock.advance(60_000);
    assert.equal(r.taken().filter(entry => entry.startsWith("dialogue")).length, 4);
    assert.equal(r.companion.justSaid.state, "failed");
    assert.equal(r.clock.scheduled, 0);
});

test("a refusal takes what was read off the screen", async () => {
    const off = rig();
    off.server.previously = ready("Known.", { translation: { state: "preparing", language: "de" } });
    await off.open("previously");
    off.server.read = http(409);
    await off.clock.advance(3000);
    assert.equal(off.companion.isOpen, false);
    assert.equal(off.companion.button, "just_said", "the lines need no recaps");
    const denied = rig();
    denied.server.recap = () => http(404);
    await denied.open("previously");
    assert.equal(denied.companion.isOpen, false);
    assert.equal(denied.companion.button, undefined);
    for (const r of [off, denied]) assert.equal(r.clock.scheduled, 0);
});

test("a busy server is not sent the request twice", async () => {
    const r = rig();
    r.server.recap = () => http(429, 30);
    await r.open("previously");
    assert.deepEqual(posts(r.taken()), ["POST previously attempt-1"]);
    assert.equal(r.companion.recap?.status("previously"), "failed");
    await r.clock.advance(30_000);
    assert.equal(r.companion.recap?.status("previously"), "retry");
    assert.deepEqual(posts(r.taken()), []);
});

test("another profile, file or title forgets everything, and a reconnect keeps the text", async () => {
    const r = rig();
    r.server.previously = ready("Known.");
    await r.open("previously");
    r.taken();
    r.move({ playbackAttemptId: "attempt-2" });
    await settle();
    assert.equal(r.companion.isOpen, true);
    assert.deepEqual(r.taken(), []);
    for (const change of [() => { r.state.generation++; r.companion.update(); }, () => r.move({ fileId: "43" }), () => r.move({ contentId: "episode:4" })]) {
        change();
        assert.equal(r.companion.isOpen, false);
        assert.equal(r.companion.button, undefined);
        assert.equal(r.companion.recap, undefined);
        await settle();
        r.companion.open();
        assert.equal(r.companion.isOpen, true);
    }
    r.move(undefined);
    assert.equal(r.companion.isOpen, false);
});

test("answers that come after the panel closed or the profile changed are dropped", async () => {
    const r = rig();
    await r.offer();
    r.gate.held = [];
    r.companion.open();
    r.companion.select("previously");
    await settle();
    r.companion.close();
    assert.ok(r.signals.slice(2).every(signal => signal.aborted));
    const changes = r.changes;
    for (const release of r.gate.held) release();
    await settle();
    assert.equal(r.companion.recap, undefined);
    assert.equal(r.changes, changes, "nothing is drawn for a closed panel");
    assert.deepEqual(posts(r.taken()), []);
    assert.equal(r.clock.scheduled, 0);
    // The generation moves before anything tells the panel.
    const late = rig();
    late.gate.held = [];
    late.companion.update();
    await settle();
    late.state.generation++;
    for (const release of late.gate.held.splice(0)) release();
    await settle();
    assert.equal(late.companion.button, undefined);
    assert.deepEqual(late.taken(), ["/capabilities/watch-companion"]);
});

test("opening another recap does not cut off a request already sent", async () => {
    const r = rig();
    await r.open("previously");
    r.companion.close();
    r.taken();
    r.companion.open();
    r.server.recap = body => { if (body.kind === "previously") r.companion.select("so_far"); return { state: "preparing", language: "en" }; };
    r.companion.select("previously");
    await settle();
    await r.clock.advance(0);
    assert.deepEqual(posts(r.taken()), ["POST previously attempt-1", "POST so_far 305 attempt-1"]);
});

// --- Show original ---

const french = ready("Hello.", { language: "fr", translation: { state: "ready", language: "en" } });
const asWritten = ready("Bonjour.", { language: "fr" });
const ORIGINAL = `${OFFER}&original=true`;
async function translated() {
    const r = rig();
    r.server.previously = french;
    r.server.original = asWritten;
    await r.open("previously");
    r.taken();
    const recap = r.companion.recap!;
    return { ...r, recap, text: () => recap.sentences("previously")[0]?.text, note: () => recap.translationNote("previously")?.state };
}

test("Show original switches a translated recap both ways and asks for nothing", async () => {
    const r = await translated();
    assert.deepEqual([r.text(), r.note()], ["Hello.", "translated"]);
    r.recap.showOriginal(true);
    assert.equal(r.recap.loadsOriginal, true);
    assert.equal(r.text(), "Hello.", "the translation stays until the original is there");
    await settle();
    assert.deepEqual([r.text(), r.note(), r.recap.loadsOriginal], ["Bonjour.", "original", false]);
    r.recap.showOriginal(false);
    assert.deepEqual([r.text(), r.note()], ["Hello.", "translated"], "both texts are kept");
    await settle();
    r.recap.showOriginal(true);
    assert.deepEqual([r.text(), r.note()], ["Bonjour.", "original"]);
    await settle();
    assert.deepEqual(r.taken(), [OFFER, ORIGINAL, OFFER, OFFER]);
});

test("an original that comes late does not replace the translation the viewer went back to", async () => {
    const late = await translated();
    late.gate.held = [];
    late.recap.showOriginal(true);
    await settle();
    late.gate.held.shift()?.();
    await settle();
    assert.deepEqual(late.taken(), [OFFER, ORIGINAL]);
    late.recap.showOriginal(false);
    for (const release of late.gate.held.splice(0)) release();
    late.gate.held = undefined;
    await settle();
    assert.deepEqual([late.text(), late.note(), late.recap.originalFailed], ["Hello.", "translated", false]);
});

test("an original that cannot be read keeps the translation and says so, and can be asked for again", async () => {
    const r = await translated();
    r.server.original = http(500);
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.note(), r.recap.originalFailed], ["Hello.", "translated", true]);
    r.server.original = asWritten;
    r.recap.showOriginal(true);
    assert.equal(r.recap.originalFailed, false);
    await settle();
    assert.deepEqual([r.text(), r.note()], ["Bonjour.", "original"]);
    r.server.read = http(500);
    r.recap.showOriginal(true);
    await r.clock.advance(60_000);
    assert.deepEqual([r.text(), r.note()], ["Bonjour.", "original"], "a translation that cannot be read leaves the original");
    assert.deepEqual(posts(r.taken()), []);
});

test("a server that stops answering ends the wait for the original", async () => {
    const r = await translated();
    r.server.read = http(500);
    r.recap.showOriginal(true);
    await r.clock.advance(60_000);
    assert.deepEqual([r.text(), r.note(), r.recap.originalFailed, r.recap.loadsOriginal], ["Hello.", "translated", true, false]);
});

test("an original of another recap than the one that shows is not paired with it", async () => {
    const r = await translated();
    // Rewritten from other subtitles between the two reads.
    r.server.original = ready("Hallo.", { language: "de" });
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.note(), r.recap.originalFailed], ["Hello.", "translated", true]);
    r.server.previously = ready("Hi.", { language: "de", translation: { state: "ready", language: "en" } });
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.note(), r.recap.originalFailed], ["Hallo.", "original", false]);
    r.server.previously = french;
    r.server.original = asWritten;
    r.recap.showOriginal(true);
    await settle();
    assert.equal(r.text(), "Bonjour.", "an original read before does not outlive its recap");
});

test("an original that fails leaves the sentence the viewer is on alone", async () => {
    const r = await translated();
    r.recap.setReading("previously", true);
    r.server.previously = { ...french, bullets: [{ text: "Hello again." }] };
    r.server.original = http(500);
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.recap.originalFailed], ["Hello.", true]);
    r.recap.setReading("previously", false);
    assert.equal(r.text(), "Hello again.");
});

test("an original that fails shows the recap read in the same round", async () => {
    const r = await translated();
    r.server.previously = { ...french, bullets: [{ text: "Hello again." }] };
    r.server.original = http(500);
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.recap.originalFailed], ["Hello again.", true]);
});

test("an original without text does not take the translation away", async () => {
    const r = await translated();
    r.server.original = { state: "preparing", language: "fr" };
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.note(), r.recap.originalFailed], ["Hello.", "translated", true]);
    r.server.original = asWritten;
    r.recap.showOriginal(true);
    await settle();
    assert.deepEqual([r.text(), r.note()], ["Bonjour.", "original"]);
});
