import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { watchCompanionOperations as watch } from "../../src/api/watchCompanionOperations.ts";
import { settle } from "./support/clock.ts";
import { problem } from "./support/fakeSilo.ts";
import { connected, signIn } from "./support/harness.ts";

const capability = "/capabilities/watch-companion";
const contentId = "series:a/b?#%";
const root = "/watch/series%3Aa%2Fb%3F%23%25";
const companion = root + "/companion";
const recaps = companion + "/recaps";
const file = { contentId, fileId: "48213" };
const player = { ...file, appLanguage: "en" };
const playing = { ...player, playbackAttemptId: "attempt-7" };
const enabled = { state: "available", allowed: true, revision: "watch-companion-1", text_provider: "set", just_said: true, recaps: true };
const episode = { id: "episode:14", number: 14, season: 3 };
const line = { text: "This is home.", start_seconds: 380.25 };
const event = { text: "They arrive.", line };
const previous = { state: "ready", language: "en", bullets: [{ ...event, episode: { ...episode, title: "The Signal" } }, { text: "They stay.", episode }] };
const read = { chip_hidden: false, earlier_available: true, previously: previous, last_season: { state: "empty", reason: "not_a_premiere" } };
const soFar = { state: "ready", up_to_seconds: 480, exact: true, events: [event] };
const dialogue = { state: "ready", lines: [{ ...line, end_seconds: 384 }], language: "en", fallback: true };

async function rig() {
    const h = await connected();
    await signIn(h);
    assert.equal((await h.core.profiles.verifyPin("p-kid", "2468")).status, "verified");
    h.fake.requests.length = 0;
    return { ...h, session: h.core.session };
}

test("all five operations send only the active profile's credentials and the requested parameters", async () => {
    const { fake, session } = await rig();
    const readPath = companion + "?file_id=48213&open=last_season&at=491&app_language=pt-BR";
    const earlierPath = companion + "/earlier?file_id=48213&cursor=a%2B%2F%3D%26";
    const linesPath = root + "/dialogue/lines?file_id=48213&at=390&language=de-AT";
    fake.script(capability, { status: 200, body: { ...enabled, ask: true } });
    fake.script(readPath, { status: 200, body: { ...read, so_far: soFar } });
    fake.script(earlierPath, { status: 200, body: { items: [], page: { has_more: false } } });
    fake.script(linesPath, { status: 200, body: dialogue });
    fake.script(recaps, { status: 202, headers: { "Retry-After": "7" }, body: { state: "preparing" } }, { status: 200, body: { state: "empty", reason: "not_a_premiere" } });

    assert.deepEqual(await session.call(watch.capability()), { justSaid: true, recaps: true });
    const answer = await session.call(watch.companion({ ...file, open: "last_season", atSeconds: 491, appLanguage: "pt-BR" }));
    assert.equal(answer.earlierAvailable, true);
    assert.equal(answer.soFar?.exact, true);
    assert.deepEqual(answer.soFar?.sentences, [{ text: event.text, line: { text: line.text, startSeconds: 380.25 } }]);
    assert.deepEqual(await session.call(watch.earlier({ ...file, cursor: "a+/=&" })), { items: [], nextCursor: undefined });
    assert.deepEqual(await session.call(watch.dialogueLines({ ...file, atSeconds: 390, language: "de-AT" })), { state: "ready", lines: [{ text: line.text, startSeconds: 380.25 }], language: "en", fallback: true });
    const receipt = await session.call(watch.requestRecap({ ...playing, kind: "so_far", atSeconds: 491 }));
    assert.equal(receipt.section.state, "preparing");
    assert.equal(receipt.retryAfterSeconds, 7);
    assert.equal((await session.call(watch.requestRecap({ ...playing, kind: "last_season" }))).section.reason, "not_a_premiere");
    assert.deepEqual(fake.paths(), [`GET ${capability}`, `GET ${readPath}`, `GET ${earlierPath}`, `GET ${linesPath}`, `POST ${recaps}`, `POST ${recaps}`]);
    assert.deepEqual(fake.requests.slice(-2).map(request => request.body), [
        { kind: "so_far", file_id: "48213", playback_attempt_id: "attempt-7", at_seconds: 491, app_language: "en" },
        { kind: "last_season", file_id: "48213", playback_attempt_id: "attempt-7", app_language: "en" },
    ]);
    for (const request of fake.requests) {
        assert.match(request.headers.authorization!, /^Bearer /);
        assert.equal(request.headers["x-profile-id"], "p-kid");
        assert.equal(request.headers["x-profile-token"], session.activeProfile!.token);
        if (request.method === "GET") assert.equal(request.body, undefined);
    }
});

test("only an available and allowed capability turns on the named features", async () => {
    const { fake, session } = await rig();
    for (const change of [{ state: "disabled" }, { state: "not_configured" }, { state: "future" }, { allowed: false }, { just_said: false, recaps: false }]) {
        fake.script(capability, { status: 200, body: { ...enabled, ...change } });
        assert.deepEqual(await session.call(watch.capability()), { justSaid: false, recaps: false });
    }
    fake.script(capability, { status: 200, body: { ...enabled, text_provider: "none", recaps: false } });
    assert.deepEqual(await session.call(watch.capability()), { justSaid: true, recaps: false });
});

test("a read keeps citations, translations, ranges and the earlier So far point", async () => {
    const { fake, session } = await rig();
    fake.script(companion + "?file_id=48213&at=518&app_language=en", { status: 200, body: {
        ...read,
        previously: { ...previous, translation: { state: "ready", language: "fr" } },
        last_season: { state: "ready", range: { season: 2, first_episode: 8, last_episode: 10 } },
        so_far: { ...soFar, state: "failed", exact: false, retry_after_seconds: 900 },
    } });
    const result = await session.call(watch.companion({ ...player, atSeconds: 518 }));
    assert.deepEqual(result.previously.translation, { state: "ready", language: "fr" });
    assert.deepEqual(result.previously.sentences, [{ text: event.text, episode, line: { text: line.text, startSeconds: 380.25 } }, { text: "They stay.", episode }]);
    assert.deepEqual(result.lastSeason.range, { season: 2, firstEpisode: 8, lastEpisode: 10 });
    assert.deepEqual([result.soFar?.state, result.soFar?.retryAfterSeconds, result.soFar?.upToSeconds, result.soFar?.exact, result.soFar?.sentences.length], ["failed", 900, 480, false, 1]);
});

test("unknown and off states supply no recap text or dialogue, and additions are tolerated", async () => {
    const { fake, session } = await rig();
    fake.script(companion + "?file_id=48213&app_language=en", { status: 200, body: { ...read, added: 1, previously: { ...previous, state: "future" }, last_season: { ...previous, state: "off" } } });
    const result = await session.call(watch.companion(player));
    for (const section of [result.previously, result.lastSeason]) {
        assert.equal(section.state, "off");
        assert.deepEqual(section.sentences, []);
    }
    for (const state of ["future", "preparing", "failed", "no_subtitles", "ready"]) {
        fake.script(root + "/dialogue/lines?file_id=48213&at=0", { status: 200, body: { state, lines: [], fallback: false } });
        assert.equal((await session.call(watch.dialogueLines({ ...file, atSeconds: 0 }))).state, state === "future" ? "failed" : state);
    }
});

test("earlier pages give an episode its events, else its description, and stop on the last page", async () => {
    const { fake, session } = await rig();
    const path = companion + "/earlier?file_id=48213";
    fake.script(path, { status: 200, body: { items: [{ episode, events: [event], synopsis: "Unused." }, { episode, synopsis: "They stay." }, { episode }], page: { has_more: true, next_cursor: "x+b" } } });
    const page = await session.call(watch.earlier(file));
    assert.deepEqual(page.items.map(item => item.sentences.map(sentence => [sentence.text, sentence.episode?.number])), [[[event.text, 14]], [["They stay.", 14]], []]);
    assert.equal(page.nextCursor, "x+b");
    fake.script(path + "&cursor=x%2Bb", { status: 200, body: { items: [] } });
    assert.equal((await session.call(watch.earlier({ ...file, cursor: "x+b" }))).nextCursor, undefined);
});

test("invalid inputs cannot produce companion requests", () => {
    for (const id of ["", "  ", ".", "..", "movie:\n1"]) assert.throws(() => watch.companion({ ...player, contentId: id }), RangeError);
    for (const fileId of ["", "  "]) assert.throws(() => watch.earlier({ ...file, fileId }), RangeError);
    for (const atSeconds of [NaN, Infinity, -1, 1.5, 1_000_001]) assert.throws(() => watch.dialogueLines({ ...file, atSeconds }), RangeError);
    for (const atSeconds of [119, 121.5, NaN, 1_000_001]) {
        assert.throws(() => watch.companion({ ...player, atSeconds }), RangeError);
        assert.throws(() => watch.requestRecap({ ...playing, kind: "so_far", atSeconds }), RangeError);
    }
});

test("a file id is any text the server gave, encoded once", () => {
    assert.equal(watch.earlier({ ...file, fileId: "file:a&b=2" }).path, companion + "/earlier?file_id=file%3Aa%26b%3D2");
    assert.equal(watch.requestRecap({ ...playing, fileId: "file:a&b=2", kind: "previously" }).body?.file_id, "file:a&b=2");
});

test("malformed success bodies fail at the wire boundary", async () => {
    const { fake, session } = await rig();
    const invalid = (error: unknown) => error instanceof ApiError && error.failure.kind === "invalid_response";
    fake.script(capability, { status: 200, body: { ...enabled, recaps: "false" } });
    await assert.rejects(session.call(watch.capability()), invalid);
    for (const body of [
        { ...read, previously: undefined }, { ...read, previously: { bullets: [] } }, { ...read, previously: { ...previous, bullets: [null] } },
        { ...read, previously: { ...previous, bullets: [{ ...event, line: { text: "No time." } }] } }, { ...read, previously: { ...previous, translation: { state: "ready" } } },
        { ...read, so_far: { ...soFar, up_to_seconds: "490" } },
    ]) {
        fake.script(companion + "?file_id=48213&app_language=en", { status: 200, body });
        await assert.rejects(session.call(watch.companion(player)), invalid);
    }
    for (const body of [{ items: null }, { items: [], page: { has_more: true } }, { items: [{ episode, events: [null] }] }]) {
        fake.script(companion + "/earlier?file_id=48213", { status: 200, body });
        await assert.rejects(session.call(watch.earlier(file)), invalid);
    }
    fake.script(root + "/dialogue/lines?file_id=48213&at=390", { status: 200, body: { ...dialogue, lines: null } });
    await assert.rejects(session.call(watch.dialogueLines({ ...file, atSeconds: 390 })), invalid);
});

test("a recap POST never repeats after refresh, rate limiting, server failure or a lost response", async () => {
    const { fake, session, clock } = await rig();
    fake.expireAccessTokens();
    const request = () => session.call(watch.requestRecap({ ...playing, kind: "previously" }));
    await assert.rejects(request(), (error: unknown) => error instanceof ApiError && error.status === 401);
    assert.deepEqual(fake.paths(), [`POST ${recaps}`, "POST /auth/refresh"]);
    for (const [code, id] of [[429, "rate_limited"], [503, "dependency_unavailable"]] as const) {
        fake.script(recaps, problem(code, id, id, { "Retry-After": "2" }));
        const failed = assert.rejects(request(), (error: unknown) => error instanceof ApiError && error.status === code && error.retryAfterSeconds === 2);
        await clock.advance(5000);
        await failed;
    }
    fake.dropNextAnswer(recaps);
    const lost = assert.rejects(request(), (error: unknown) => error instanceof ApiError && error.failure.kind === "network");
    await clock.advance(5000);
    await lost;
    assert.equal(fake.requests.filter(r => r.path === recaps).length, 4);
});

test("access refusals stay distinct and a revoked proof ends the profile's authority", async () => {
    const { fake, session } = await rig();
    const path = companion + "?file_id=48213&app_language=en";
    for (const [code, id] of [[404, "not_found"], [409, "capability_disabled"], [422, "validation_failed"], [403, "profile_verification_required"]] as const) {
        fake.script(path, problem(code, id, id));
        await assert.rejects(session.call(watch.companion(player)), (error: unknown) => error instanceof ApiError && error.status === code && error.problemId === id);
    }
    assert.equal(session.activeProfile, undefined);
    assert.equal(fake.requests.length, 4);
});

test("cancellation and profile switches discard late answers even when the transport completes", async () => {
    const { fake, session } = await rig();
    for (const switchProfile of [false, true]) {
        const controller = new AbortController();
        const held = fake.hold(recaps, true);
        fake.script(recaps, { status: 200, body: previous });
        const result = session.call({ ...watch.requestRecap({ ...playing, kind: "previously" }), signal: controller.signal });
        await settle();
        assert.equal(fake.heldReplies, 1);
        if (switchProfile) session.setProfile({ id: "p-owner", token: undefined }, "profile_selected");
        else controller.abort();
        held.release();
        await assert.rejects(result, (error: unknown) => error instanceof ApiError && error.aborted);
    }
    assert.deepEqual(fake.paths(), [`POST ${recaps}`, `POST ${recaps}`]);
});

test("a title page names its file and no position, and reads what Play starts", async () => {
    const { fake, session } = await rig();
    const target = { content_id: "episode:14", file_id: "48213", resume_seconds: 766.5, catch_up_suggested: true };
    const path = companion + "?file_id=48213&title_page=true&app_language=en";
    fake.script(path, { status: 200, body: { ...read, target, so_far: soFar } }, { status: 200, body: read });
    const answer = await session.call(watch.companion({ ...player, titlePage: true }));
    assert.deepEqual(answer.target, { contentId: "episode:14", fileId: "48213", resumeSeconds: 766.5, catchUpSuggested: true });
    assert.equal(answer.soFar?.upToSeconds, 480);
    assert.equal((await session.call(watch.companion({ ...player, titlePage: true }))).target, undefined);
    const original = companion + "?file_id=48213&title_page=true&open=last_season&app_language=en&original=true";
    fake.script(original, { status: 200, body: { ...read, target } });
    await session.call(watch.companion({ ...player, titlePage: true, open: "last_season", original: true }));
    fake.script(recaps, { status: 202, body: { state: "preparing" } });
    await session.call(watch.requestRecap({ ...player, kind: "so_far" }));
    assert.deepEqual(fake.requests.at(-1)?.body, { kind: "so_far", file_id: "48213", app_language: "en" });
    fake.script(path, { status: 200, body: { ...read, target: { ...target, resume_seconds: "766" } } });
    await assert.rejects(session.call(watch.companion({ ...player, titlePage: true })), (error: unknown) => error instanceof ApiError && error.failure.kind === "invalid_response");
});

test("the recapped episodes come with their titles and the state of their translation", async () => {
    const { fake, session } = await rig();
    const body = { items: [{ episode: { ...episode, title: "The Signal" }, events: [event], translation: { state: "not_started", language: "fr" } }, { episode, synopsis: "They stay." }] };
    fake.script(companion + "/earlier?file_id=48213&recapped=true&app_language=fr", { status: 200, body });
    const page = await session.call(watch.earlier({ ...file, recapped: { appLanguage: "fr" } }));
    assert.deepEqual(page.items.map(item => [item.title, item.translation?.state]), [["The Signal", "not_started"], [undefined, undefined]]);
    fake.script(companion + "/earlier?file_id=48213&recapped=true&app_language=fr&original=true", { status: 200, body: { items: [] } });
    assert.deepEqual((await session.call(watch.earlier({ ...file, recapped: { appLanguage: "fr", original: true } }))).items, []);
});
