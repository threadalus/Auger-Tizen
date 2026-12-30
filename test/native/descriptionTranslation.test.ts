import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../src/api/errors.ts";
import { decodeCard, decodeEpisodes, decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { decodeDescriptionTranslationJob, decodeMetadataAICapability } from "../../src/contracts/v2/descriptionTranslation.ts";
import { descriptionTranslationOperations } from "../../src/api/descriptionTranslationOperations.ts";
import {
    DESCRIPTION_TRANSLATION_POLL_MS,
    DESCRIPTION_TRANSLATION_QUIET_POLL_MS,
    MARQUEE_TRANSLATION_DWELL_MS,
    CardDescriptionTranslation,
    DescriptionTranslationCoordinator,
    DescriptionTranslations,
    descriptionTargets,
    descriptionTranslationStatus,
    marqueeTranslationRequest,
    type DescriptionJob,
    type DetailSurface,
    type ItemDescriptionTranslation,
} from "../../src/ui/descriptionTranslation.ts";
import { WireError } from "../../src/contracts/v2/wire.ts";
import type { NativeSession } from "../../src/session/session.ts";
import { ManualClock } from "./support/clock.ts";
import { fixture } from "./support/fakeSilo.ts";

const capability = { allowed: true, on_view: "button", revision: "rev-1", state: "available" };
const job = (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "job-1", target_kind: "item", content_id: "movie:heat-1995", target_language: "de", status, ...extra,
});

test("metadata AI enables on-view translation only when the profile is allowed and the state is available", () => {
    assert.deepEqual(decodeMetadataAICapability(capability), { enabled: true, onView: "button" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, on_view: "auto" }), { enabled: true, onView: "auto" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, on_view: "off" }), { enabled: true, onView: "off" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, on_view: "later" }), { enabled: true, onView: "off" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, state: "not_configured" }), { enabled: false, onView: "off" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, allowed: false }), { enabled: false, onView: "off" });
    assert.deepEqual(decodeMetadataAICapability({ ...capability, state: "disabled" }), { enabled: false, onView: "off" });
    assert.throws(() => decodeMetadataAICapability({ ...capability, revision: "" }), WireError);
});

test("a description job is failed when the server returns failed, canceled or cancelled", () => {
    assert.equal(decodeDescriptionTranslationJob(job("pending"), "movie:heat-1995").failed, false);
    assert.equal(decodeDescriptionTranslationJob(job("running"), "movie:heat-1995").failed, false);
    for (const status of ["failed", "canceled", "cancelled"]) {
        assert.equal(decodeDescriptionTranslationJob(job(status), "movie:heat-1995").failed, true, status);
    }
    assert.throws(() => decodeDescriptionTranslationJob(job("pending", { content_id: "other" }), "movie:heat-1995"), WireError);
    assert.throws(() => decodeDescriptionTranslationJob(job("pending", { target_kind: "library" }), "movie:heat-1995"), WireError);
    assert.throws(() => decodeDescriptionTranslationJob(job("pending", { id: "" }), "movie:heat-1995"), WireError);
});

test("cards, details and episodes keep pending language and machine-translated fields", () => {
    const sample = (fixture("list_catalog_items_ok").items as Record<string, unknown>[])[0];
    const card = decodeCard({ ...sample, pending_translation_language: "de", machine_translated_fields: ["tagline"] }, "card");
    assert.equal(card.pendingTranslationLanguage, "de");
    assert.deepEqual(card.machineTranslatedFields, ["tagline"]);
    const cleared = decodeCard({ ...sample, pending_translation_language: "" }, "card");
    assert.equal(cleared.pendingTranslationLanguage, undefined);
    const detail = decodeItemDetail({ ...fixture("get_catalog_item_ok"), pending_translation_language: "de", machine_translated_fields: ["overview", "tagline"] });
    assert.equal(detail.pendingTranslationLanguage, "de");
    assert.deepEqual(detail.machineTranslatedFields, ["overview", "tagline"]);
    const episodes = decodeEpisodes({ items: [{ content_id: "episode:1", season_number: 1, episode_number: 1, title: "Pilot", runtime: 40, pending_translation_language: "de", machine_translated_fields: ["overview"] }] });
    assert.equal(episodes[0]?.pendingTranslationLanguage, "de");
    assert.deepEqual(episodes[0]?.machineTranslatedFields, ["overview"]);
    assert.throws(() => decodeCard({ ...sample, machine_translated_fields: "overview" }, "card"), WireError);
});

test("overview status is Translating while a run is current and Translated by AI only when overview was machine-translated", () => {
    assert.deepEqual(descriptionTranslationStatus(true, ["overview"]), { kind: "translating", text: "Translating…" });
    assert.deepEqual(descriptionTranslationStatus(false, ["overview", "tagline"]), { kind: "machine-translated", text: "Translated by AI" });
    assert.equal(descriptionTranslationStatus(false, ["tagline"]), undefined);
    assert.equal(descriptionTranslationStatus(false, []), undefined);
    assert.equal(descriptionTranslationStatus(false, undefined), undefined);
});

test("the featured marquee is the only card that starts a translation, and only in auto mode", () => {
    assert.equal(MARQUEE_TRANSLATION_DWELL_MS, 1500);
    assert.deepEqual(DESCRIPTION_TRANSLATION_POLL_MS, [1000, 2000, 2000, 3000, 3000, 4000, 5000, 5000, 5000, 5000, 5000, 5000]);
    assert.deepEqual(marqueeTranslationRequest(true, "auto", "movie:1", "de"), { contentId: "movie:1", targetLanguage: "de" });
    assert.equal(marqueeTranslationRequest(false, "auto", "movie:1", "de"), undefined);
    assert.equal(marqueeTranslationRequest(true, "button", "movie:1", "de"), undefined);
    assert.equal(marqueeTranslationRequest(true, "off", "movie:1", "de"), undefined);
    assert.equal(marqueeTranslationRequest(true, "auto", "movie:1", undefined), undefined);
    assert.equal(marqueeTranslationRequest(true, "auto", "movie:1", ""), undefined);
});

function detail(pending: string | undefined, overview = "Original", fields?: readonly string[]) {
    const base = decodeItemDetail(fixture("get_catalog_item_ok"));
    return { ...base, ...(pending === undefined ? {} : { pendingTranslationLanguage: pending }), overview, ...(fields === undefined ? {} : { machineTranslatedFields: fields }) };
}

test("a run posts the pending language, polls until it clears, and an automatic run starts once", async () => {
    const clock = new ManualClock();
    const posts: string[] = [];
    let pending: string | undefined = "de";
    const coordinator = new DescriptionTranslationCoordinator(clock, async (key) => {
        posts.push(key.targetLanguage);
        const result: DescriptionJob = { id: "job-1", targetKind: "item", contentId: key.contentId, targetLanguage: key.targetLanguage, status: "pending", failed: false };
        return result;
    });
    const key = { contentId: "movie:heat-1995", targetLanguage: "de" };
    assert.equal(coordinator.translateAutomatically(key, async () => detail(pending), (value) => {
        if (Array.isArray(value)) return false;
        pending = (value as { pendingTranslationLanguage?: string }).pendingTranslationLanguage;
        return pending === undefined;
    }), true);
    assert.equal(coordinator.translateAutomatically(key, async () => detail(pending), () => false), false);
    assert.equal(coordinator.phase, "translating");
    assert.deepEqual(posts, ["de"]);
    await clock.advance(1000);
    assert.equal(coordinator.phase, "translating", "the first read still reports the language missing");
    pending = undefined;
    await clock.advance(2000);
    assert.equal(coordinator.phase, "idle");
    assert.deepEqual(posts, ["de"]);
});

test("a refused or failed job does one confirming read, and the cap reports failure", async () => {
    const clock = new ManualClock();
    let reads = 0;
    const refused = new DescriptionTranslationCoordinator(clock, async () => { throw new ApiError({ kind: "http", status: 422, retryAfterSeconds: undefined }); });
    const key = { contentId: "movie:heat-1995", targetLanguage: "de" };
    refused.translate(key, async () => { reads += 1; return detail(undefined, "Already there", ["overview"]); }, (value) => Array.isArray(value) ? false : (value as { pendingTranslationLanguage?: string }).pendingTranslationLanguage === undefined);
    await clock.advance(0);
    assert.equal(reads, 1);
    assert.equal(refused.phase, "idle");

    const failedJob = new DescriptionTranslationCoordinator(clock, async (jobKey) => ({ id: "job-1", targetKind: "item", contentId: jobKey.contentId, targetLanguage: jobKey.targetLanguage, status: "failed", failed: true }));
    let polled = 0;
    failedJob.translate(key, async () => { polled += 1; return detail("de"); }, () => false);
    await clock.advance(DESCRIPTION_TRANSLATION_POLL_MS.reduce((sum, delay) => sum + delay, 0));
    assert.equal(polled, 0, "a failed job does not poll");
    assert.equal(failedJob.phase, "failed");
    assert.equal(failedJob.hasFailed(key), true);

    const capped = new DescriptionTranslationCoordinator(clock, async (jobKey) => ({ id: "job-1", targetKind: "item", contentId: jobKey.contentId, targetLanguage: jobKey.targetLanguage, status: "pending", failed: false }));
    capped.translate(key, async () => detail("de"), () => false);
    await clock.advance(DESCRIPTION_TRANSLATION_POLL_MS.reduce((sum, delay) => sum + delay, 0));
    assert.equal(capped.phase, "failed");
});

test("button mode offers Translate until a run starts, and a failure offers it again", async () => {
    const clock = new ManualClock();
    let mode: "off" | "button" | "auto" = "button";
    const posts: string[] = [];
    const cards = new CardDescriptionTranslation({ onView: () => mode }, clock, async () => detail("de"), async (contentId, language) => {
        posts.push(`${contentId}:${language}`);
        return { id: "job-1", targetKind: "item", contentId, targetLanguage: language, status: "failed", failed: true };
    });
    const card = { id: "movie:heat-1995", overview: "Original", pendingTranslationLanguage: "de", machineTranslatedFields: undefined };
    assert.equal(cards.offers(card), true);
    assert.equal(marqueeTranslationRequest(true, mode, card.id, card.pendingTranslationLanguage), undefined);
    cards.cardDidAppear(card);
    await clock.advance(0);
    assert.deepEqual(posts, [], "button mode does not start from the card appearing");
    cards.translate(card);
    assert.equal(cards.offers(card), false, "the action hides while the run is in flight");
    await clock.advance(0);
    assert.deepEqual(posts, ["movie:heat-1995:de"]);
    assert.equal(cards.offers(card), true, "a failed run offers Translate again");
    mode = "off";
    assert.equal(cards.offers(card), false);
    cards.translate(card);
    await clock.advance(0);
    assert.deepEqual(posts, ["movie:heat-1995:de"]);
});

test("a landed card translation replaces the overview only while that language is still pending", async () => {
    const clock = new ManualClock();
    let pending: string | undefined = "de";
    const cards = new CardDescriptionTranslation({ onView: () => "auto" }, clock, async () => detail(pending, "Translated text", ["overview"]), async (_id, language) => ({ id: "job-1", targetKind: "item", contentId: "movie:heat-1995", targetLanguage: language, status: "pending", failed: false }));
    const card = (): { id: string; overview: string; pendingTranslationLanguage: string | undefined; machineTranslatedFields: undefined } => ({ id: "movie:heat-1995", overview: "Original", pendingTranslationLanguage: pending, machineTranslatedFields: undefined });
    cards.cardDidAppear(card());
    await clock.advance(1000);
    pending = undefined;
    await clock.advance(2000);
    pending = "de";
    const shown = cards.presentation(card());
    assert.equal(shown.overview, "Translated text");
    assert.equal(shown.pendingLanguage, undefined);
    assert.equal(shown.status?.text, "Translated by AI");
    pending = undefined;
    const reloaded = cards.presentation({ id: "movie:heat-1995", overview: "From the server", pendingTranslationLanguage: undefined, machineTranslatedFields: ["overview"] });
    assert.equal(reloaded.overview, "From the server");
    assert.equal(reloaded.status?.text, "Translated by AI");
});

test("description translation uses the catalog item route and does not retry the POST", () => {
    const spec = descriptionTranslationOperations.translateDescription("movie:heat 1995", "de");
    assert.equal(`${spec.method} ${spec.path}`, "POST /catalog/items/movie%3Aheat%201995/translate-description");
    assert.equal(spec.retry, "never");
    assert.deepEqual(spec.body, { target_language: "de" });
    const capability = descriptionTranslationOperations.metadataAI();
    assert.equal(`${capability.method} ${capability.path}`, "GET /capabilities/metadata-ai");
    assert.equal(capability.retry, "safe");
});

test("a series page translates its own description and the selected season's missing episodes", () => {
    const movie = decodeItemDetail({ ...fixture("get_catalog_item_ok"), pending_translation_language: "de" });
    assert.deepEqual(descriptionTargets(movie, undefined, undefined).item, { contentId: movie.id, targetLanguage: "de" });
    const { pendingTranslationLanguage: _ignored, ...withoutPending } = movie;
    const series = { ...withoutPending, id: "series:s1", type: "series" as const };
    const episodes = decodeEpisodes({ items: [
        { content_id: "episode:1", season_number: 1, episode_number: 1, title: "One", runtime: 40 },
        { content_id: "episode:2", season_number: 1, episode_number: 2, title: "Two", runtime: 40, pending_translation_language: "de" },
    ] });
    assert.deepEqual(descriptionTargets(series, { id: "season:1", number: 1 }, episodes).season, { contentId: "season:1", targetLanguage: "de" });
    assert.equal(descriptionTargets(series, { id: "season:1", number: 1 }, episodes).item, undefined);
    assert.equal(descriptionTargets(series, { id: "season:2", number: 2 }, episodes).season, undefined);
});

test("a failed metadata capability read is asked again the next time a page needs it", async () => {
    const clock = new ManualClock();
    let calls = 0;
    let fail = true;
    const session = {
        async call(): Promise<{ enabled: boolean; onView: "auto" }> {
            calls += 1;
            if (fail) throw new ApiError({ kind: "http", status: 503, retryAfterSeconds: undefined });
            return { enabled: true, onView: "auto" };
        },
    } as unknown as NativeSession;
    const translations = new DescriptionTranslations(session, clock);
    await translations.ensure();
    assert.equal(translations.onView(), "off");
    assert.equal(calls, 1);
    fail = false;
    await translations.ensure();
    assert.equal(calls, 2, "a transient failure must not stick for the rest of the visit");
    assert.equal(translations.onView(), "auto");
    await translations.ensure();
    assert.equal(calls, 2, "a successful read stays cached");
});

test("cancelling an automatic run lets the same card start again", async () => {
    const clock = new ManualClock();
    let posts = 0;
    const cards = new CardDescriptionTranslation({ onView: () => "auto" }, clock, async () => detail("de"), async () => {
        posts += 1;
        return { id: "job-1", targetKind: "item", contentId: "movie:heat-1995", targetLanguage: "de", status: "pending", failed: false };
    });
    const card = { id: "movie:heat-1995", overview: "Original", pendingTranslationLanguage: "de" as const, machineTranslatedFields: undefined };
    cards.cardDidAppear(card);
    await clock.advance(0);
    cards.cancel("movie:heat-1995");
    cards.cardDidAppear(card);
    await clock.advance(0);
    assert.equal(posts, 2);
});

const VISIBLE_MS = 45_000;
const heat = { contentId: "movie:heat-1995", targetLanguage: "de" };
const accepted = async (key: { contentId: string; targetLanguage: string }): Promise<DescriptionJob> => ({ id: "job-1", targetKind: "item", ...key, status: "pending", failed: false });
const cleared = (value: unknown): boolean => (value as { pendingTranslationLanguage?: string }).pendingTranslationLanguage === undefined;

test("a run past 45 seconds reads quietly every 10 seconds, at most 30 times, then stops", async () => {
    assert.deepEqual(DESCRIPTION_TRANSLATION_QUIET_POLL_MS, Array.from({ length: 30 }, () => 10_000));
    const clock = new ManualClock();
    const start = clock.now();
    const reads: number[] = [];
    const phases: string[] = [];
    const run: DescriptionTranslationCoordinator = new DescriptionTranslationCoordinator(clock, accepted, () => phases.push(run.phase));
    run.translate(heat, async () => { reads.push(clock.now() - start); return detail("de"); }, cleared);
    await clock.advance(VISIBLE_MS);
    const visible = [1000, 3000, 5000, 8000, 11000, 15000, 20000, 25000, 30000, 35000, 40000, 45000];
    assert.deepEqual(reads, visible);
    assert.equal(run.isTranslating(heat), false, "the progress message goes");
    assert.equal(run.hasFailed(heat), true, "Translate is offered");
    await clock.advance(9999);
    assert.equal(reads.length, 12);
    await clock.advance(1);
    assert.deepEqual(reads.slice(12), [55_000]);
    await clock.advance(600_000);
    assert.deepEqual(reads.slice(12), Array.from({ length: 30 }, (_, index) => 55_000 + index * 10_000));
    assert.equal(clock.scheduled, 0);
    assert.deepEqual(phases, ["translating", "failed"], "the limit is silent");
});

test("a failed quiet read waits for the next one, and success ends the reads", async () => {
    const clock = new ManualClock();
    let reads = 0;
    let answer: () => ReturnType<typeof detail> | undefined = () => detail("de");
    const run = new DescriptionTranslationCoordinator(clock, accepted);
    run.translate(heat, async () => { reads++; return answer(); }, cleared);
    await clock.advance(VISIBLE_MS);
    answer = () => { throw new ApiError({ kind: "timeout" }); };
    await clock.advance(10_000);
    answer = () => undefined;
    await clock.advance(10_000);
    assert.equal(reads, 14);
    answer = () => detail(undefined);
    await clock.advance(10_000);
    assert.equal(run.phase, "idle");
    await clock.advance(600_000);
    assert.equal(reads, 15);
    assert.equal(clock.scheduled, 0);
});

test("Translate during quiet reads sends one request and ignores the old run's late reply", async () => {
    const clock = new ManualClock();
    let posts = 0;
    let release: (() => void) | undefined;
    const applied: string[] = [];
    const run = new DescriptionTranslationCoordinator(clock, async (key) => { posts++; return accepted(key); });
    let hold = false;
    const fetch = async (): Promise<ReturnType<typeof detail>> => {
        if (!hold) return detail("de");
        await new Promise<void>((resolve) => { release = resolve; });
        return detail(undefined, "Old run");
    };
    run.translate(heat, fetch, cleared);
    assert.equal(run.translate(heat, fetch, cleared), false, "a visible run is not replaced");
    await clock.advance(VISIBLE_MS);
    hold = true;
    await clock.advance(10_000);
    assert.ok(release, "a quiet read is in flight");
    hold = false;
    assert.equal(run.translate(heat, fetch, (value) => { applied.push((value as { overview: string }).overview); return cleared(value); }), true);
    assert.equal(run.isTranslating(heat), true);
    release();
    await clock.advance(0);
    assert.equal(run.isTranslating(heat), true, "the old reply does not end the new run");
    await clock.advance(1000);
    assert.equal(posts, 2);
    assert.deepEqual(applied, ["Original"]);
    assert.equal(clock.scheduled, 1, "only the new run is waiting");
});

test("a failed job and a refused request start no quiet reads", async () => {
    for (const post of [async (key: typeof heat) => ({ ...await accepted(key), failed: true }), async () => { throw new ApiError({ kind: "http", status: 429, retryAfterSeconds: undefined }); }]) {
        const clock = new ManualClock();
        let reads = 0;
        const run = new DescriptionTranslationCoordinator(clock, post);
        run.translate(heat, async () => { reads++; return detail("de"); }, cleared);
        await clock.advance(0);
        const before = reads;
        await clock.advance(600_000);
        assert.equal(reads, before);
        assert.equal(run.phase, "failed");
        assert.equal(run.translateAutomatically(heat, async () => detail("de"), cleared), true);
        run.cancel();
    }
});

const pilot = decodeEpisodes({ items: [
    { content_id: "episode:1", season_number: 1, episode_number: 1, title: "One", runtime: 40, pending_translation_language: "de" },
    { content_id: "episode:2", season_number: 2, episode_number: 1, title: "Two", runtime: 40, pending_translation_language: "de" },
] });

/** One profile's translations and any number of Details owners over a scripted server. */
async function detailsHarness(onView: "auto" | "button", series = false) {
    const clock = new ManualClock();
    const posts: string[] = [];
    const reads: string[] = [];
    const server = { itemDone: false, seasonDone: false, jobFails: false, hold: undefined as Promise<void> | undefined };
    const base = { ...detail("de"), ...(series ? { id: "series:s1", type: "series" as const } : {}) };
    const session = {
        async call(spec: { method: string; path: string }): Promise<unknown> {
            if (spec.path === "/capabilities/metadata-ai") return { enabled: true, onView };
            if (spec.method === "POST") {
                const contentId = decodeURIComponent(spec.path.split("/")[3] ?? "");
                posts.push(contentId);
                return { ...await accepted({ contentId, targetLanguage: "de" }), failed: server.jobFails };
            }
            const episodes = /seasons\/(\d+)\/episodes/.exec(spec.path);
            reads.push(episodes === null ? "item" : `season ${episodes[1]}`);
            if (server.hold !== undefined) await server.hold;
            const done = episodes === null ? server.itemDone : server.seasonDone;
            const clear = <T extends object>(value: T): T => done ? { ...value, pendingTranslationLanguage: undefined, overview: "Translated", machineTranslatedFields: ["overview"] } : value;
            return episodes === null ? clear(base) : pilot.filter((episode) => String(episode.seasonNumber) === episodes[1]).map(clear);
        },
    } as unknown as NativeSession;
    const translations = new DescriptionTranslations(session, clock);
    const open = () => {
        const page: { detail: ReturnType<DetailSurface["detail"]>; season: number; episodes: readonly (typeof pilot)[number][] } = { detail: base, season: 1, episodes: pilot.filter((episode) => episode.seasonNumber === 1) };
        const surface: DetailSurface = {
            detail: () => page.detail,
            season: () => series ? { id: `season:${page.season}`, number: page.season } : undefined,
            episodes: () => series ? page.episodes : undefined,
            seriesId: () => series ? base.id : undefined,
            artwork: () => ({}),
            episodeArtwork: async () => ({}),
            replaceDetail: (next) => { page.detail = next; return next.pendingTranslationLanguage === undefined; },
            replaceEpisodes: (number, episodes) => { if (number !== page.season) return true; page.episodes = episodes; return !episodes.some((episode) => episode.pendingTranslationLanguage !== undefined); },
            changed: () => undefined,
        };
        const run: ItemDescriptionTranslation = translations.open(surface);
        const enter = async (): Promise<void> => { run.attach(new AbortController().signal); await clock.advance(0); };
        return { page, run, enter };
    };
    return { clock, posts, reads, server, translations, open };
}

test("item and season translations that finish after 45 seconds each reach the open page", async () => {
    const h = await detailsHarness("auto", true);
    const { page, run, enter } = h.open();
    await enter();
    assert.deepEqual(h.posts, ["series:s1", "season:1"]);
    await h.clock.advance(VISIBLE_MS);
    assert.equal(run.status(undefined, undefined), undefined);
    assert.equal(run.offers(), true);
    h.server.seasonDone = true;
    await h.clock.advance(10_000);
    assert.equal(page.episodes[0]?.overview, "Translated");
    assert.equal(run.status(page.episodes[0], undefined)?.text, "Translated by AI");
    assert.notEqual(page.detail.overview, "Translated", "the item run is independent");
    const before = h.reads.filter((read) => read === "season 1").length;
    h.server.itemDone = true;
    await h.clock.advance(10_000);
    assert.equal(page.detail.overview, "Translated");
    assert.equal(run.status(undefined, undefined)?.text, "Translated by AI");
    assert.equal(h.reads.filter((read) => read === "season 1").length, before);
    assert.deepEqual(h.posts, ["series:s1", "season:1"]);
    assert.equal(h.clock.scheduled, 0);
});

for (const mode of ["auto", "button"] as const) for (const left of ["visible", "quiet", "finished"] as const) for (const retained of [true, false]) {
    test(`${mode} mode checks again on a ${retained ? "retained" : "new"} page after leaving in the ${left} period`, async () => {
        const h = await detailsHarness(mode);
        const first = h.open();
        await first.enter();
        if (mode === "button") first.run.translate();
        await h.clock.advance(left === "visible" ? 2000 : left === "quiet" ? VISIBLE_MS + 15_000 : 600_000);
        let release = (): void => undefined;
        h.server.hold = new Promise((resolve) => { release = resolve; });
        if (left !== "finished") await h.clock.advance(5000);
        first.run.stop();
        h.server.hold = undefined;
        h.server.itemDone = true;
        release();
        const reads = h.reads.length;
        await h.clock.advance(600_000);
        assert.equal(h.reads.length, reads, "nothing reads while the page is away");
        assert.equal(first.page.detail.overview, "Original", "a reply in flight at leave changes nothing");
        h.server.itemDone = false;
        const back = retained ? first : h.open();
        await back.enter();
        assert.equal(back.run.status(undefined, undefined)?.kind, mode === "auto" ? "translating" : undefined);
        assert.equal(back.run.offers(), mode === "button");
        await h.clock.advance(1000);
        h.server.itemDone = true;
        await h.clock.advance(10_000);
        assert.equal(back.page.detail.overview, "Translated");
        assert.equal(h.posts.length, mode === "auto" ? 2 : 1);
        assert.equal(h.clock.scheduled, 0);
    });
}

test("button mode resumes nothing for a page never translated or a job that failed", async () => {
    const h = await detailsHarness("button");
    const first = h.open();
    await first.enter();
    first.run.stop();
    await first.enter();
    await h.clock.advance(600_000);
    assert.deepEqual(h.reads, []);
    h.server.jobFails = true;
    first.run.translate();
    await h.clock.advance(0);
    assert.equal(first.run.offers(), true);
    first.run.stop();
    await first.enter();
    await h.open().enter();
    await h.clock.advance(600_000);
    assert.deepEqual(h.reads, []);
    assert.equal(h.posts.length, 1);
});

test("page updates do not restart button mode's quiet reads once they reach the limit", async () => {
    const h = await detailsHarness("button");
    const { run, enter } = h.open();
    await enter();
    run.translate();
    await h.clock.advance(600_000);
    const reads = h.reads.length;
    assert.equal(reads, 42);
    run.consider();
    await h.clock.advance(600_000);
    assert.equal(h.reads.length, reads);
    run.stop();
    await enter();
    run.consider();
    await h.clock.advance(600_000);
    assert.equal(h.reads.length, reads + 30, "one resumed run");
});

for (const mode of ["auto", "button"] as const) test(`changing season stops the old season's quiet reads in ${mode} mode`, async () => {
    const h = await detailsHarness(mode, true);
    const { page, run, enter } = h.open();
    await enter();
    if (mode === "button") run.translate();
    await h.clock.advance(VISIBLE_MS + 10_000);
    page.season = 2;
    page.episodes = pilot.filter((episode) => episode.seasonNumber === 2);
    run.consider();
    const count = (): number => h.reads.filter((read) => read === "season 1").length;
    const before = count(), items = h.reads.filter((read) => read === "item").length;
    await h.clock.advance(20_000);
    assert.equal(count(), before);
    assert.equal(h.reads.filter((read) => read === "item").length, items + 2, "the item run is untouched");
    assert.deepEqual(h.posts, mode === "auto" ? ["series:s1", "season:1", "season:2"] : ["series:s1", "season:1"]);
    page.season = 1;
    page.episodes = pilot.filter((episode) => episode.seasonNumber === 1);
    run.consider();
    h.server.seasonDone = true;
    await h.clock.advance(10_000);
    assert.equal(page.episodes[0]?.overview, "Translated", "returning to the season checks again");
});

for (const mode of ["auto", "button"] as const) test(`a season left after the limit is checked again on return in ${mode} mode`, async () => {
    const h = await detailsHarness(mode, true);
    const { page, run, enter } = h.open();
    await enter();
    if (mode === "button") run.translate();
    await h.clock.advance(600_000);
    const season = page.episodes;
    page.episodes = [];
    run.consider();
    page.episodes = season;
    run.consider();
    h.server.seasonDone = true;
    await h.clock.advance(10_000);
    assert.equal(page.episodes[0]?.overview, "Translated");
    page.episodes = season;
    run.stop();
    await enter();
    const reads = h.reads.filter((read) => read === "season 1").length;
    await h.clock.advance(10_000);
    if (mode === "button") assert.equal(h.reads.filter((read) => read === "season 1").length, reads, "a landed translation is no longer unfinished");
});

test("a featured card shows late text while on screen, and stops its quiet reads when it leaves", async () => {
    const clock = new ManualClock();
    let posts = 0, reads = 0, done = false;
    const cards = new CardDescriptionTranslation({ onView: () => "auto" }, clock, async () => { reads++; return done ? detail(undefined, "Late text", ["overview"]) : detail("de"); }, async (contentId, targetLanguage) => { posts++; return accepted({ contentId, targetLanguage }); });
    const card = { id: heat.contentId, overview: "Original", pendingTranslationLanguage: "de", machineTranslatedFields: undefined };
    cards.cardDidAppear(card);
    await clock.advance(VISIBLE_MS);
    assert.equal(cards.presentation(card).status, undefined);
    await clock.advance(10_000);
    assert.equal(reads, 13);
    cards.cardDidDisappear();
    await clock.advance(600_000);
    assert.equal(reads, 13);
    assert.equal(clock.scheduled, 0);

    cards.cardDidAppear(card);
    await clock.advance(1000);
    assert.equal(posts, 2, "the dwell starts it again");
    cards.cardDidDisappear();
    await clock.advance(600_000);
    assert.equal(reads, 13 + DESCRIPTION_TRANSLATION_POLL_MS.length, "a run that times out off screen does not go quiet");
    assert.equal(clock.scheduled, 0);

    cards.cardDidAppear(card);
    await clock.advance(VISIBLE_MS + 5000);
    done = true;
    await clock.advance(5000);
    assert.equal(posts, 3);
    assert.equal(cards.presentation(card).overview, "Late text");
    assert.equal(cards.presentation(card).status?.text, "Translated by AI");
    assert.equal(clock.scheduled, 0);
});
