// Audio and subtitle selection through the one playback owner: every choice is a server
// track_change replan naming the server's own track identity, never an AVPlay track index.
// The fake server applies the pinned server's track rules (support/fakePlayback.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { decodeFileVersionTracks, decodePlaybackDecision, decodePlaybackDefaults, type SubtitleTrack } from "../../src/contracts/v2/playback.ts";
import type { CatalogSubtitleTrack } from "../../src/contracts/v2/preplaySubtitles.ts";
import { playChoices } from "../../src/ui/browseModel.ts";
import { orderedInventory, PlaybackController, type PlaybackView, type PlayRequest, type TrackView } from "../../src/player/controller.ts";
import { FakeAVPlay } from "./support/fakeAVPlay.ts";
import { FakeCatalog } from "./support/fakeCatalog.ts";
import { FakeTrickplay } from "./support/fakeTrickplay.ts";
import { SeekThumbnails } from "../../src/player/seekThumbnails.ts";
import { operations } from "../../src/api/operations.ts";
import { readFileSync } from "node:fs";
import { SHIPPED_LANGUAGES, setAppLanguage } from "../../src/i18n/language.ts";
import { registerCatalog, translate } from "../../src/i18n/translate.ts";
import { FakePlayback } from "./support/fakePlayback.ts";
import { fixture, problem, type RecordedRequest } from "./support/fakeSilo.ts";
import { connected, type Harness, signIn } from "./support/harness.ts";
import { incidentAutoEligible, mediaIncident, playbackIncident, publicMediaEvidence } from "../../src/diagnosticsIncident.ts";

const MOVIE: PlayRequest = { contentId: "movie-1", fileId: "42", title: "Movie", startSeconds: 12.5 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Rig {
    readonly h: Harness;
    readonly server: FakePlayback;
    readonly avplay: FakeAVPlay;
    readonly controller: PlaybackController;
    readonly exits: string[];
    readonly views: PlaybackView[];
}

async function rig(): Promise<Rig> {
    const h = await connected();
    await signIn(h);
    const owner = (await h.core.profiles.list()).find((profile) => profile.id === "p-owner");
    assert.ok(owner !== undefined);
    h.core.profiles.select(owner);
    const server = new FakePlayback(h.fake);
    const avplay = new FakeAVPlay();
    const exits: string[] = [];
    let serial = 0;
    const controller = new PlaybackController({
        session: h.core.session,
        avplay,
        clock: h.clock,
        randomBytes: (bytes) => bytes.fill(++serial),
        device: { model: "QN55Q60AAFXZA", appVersion: "0.1.0" },
        exits: {
            onBack: () => exits.push("back"),
            onEnd: (reason) => exits.push(`end:${reason}`),
            onError: (error) => exits.push(`error:${error.kind}`),
        },
    });
    const views: PlaybackView[] = [];
    controller.subscribe((view) => views.push(view));
    return { h, server, avplay, controller, exits, views };
}

function requests(h: Harness, suffix: string): RecordedRequest[] {
    return h.fake.requests.filter((request) => request.path.endsWith(suffix));
}

function replans(h: Harness): Record<string, unknown>[] {
    return requests(h, "/replan").map((request) => request.body ?? {});
}

function only<T>(items: readonly T[]): T {
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item !== undefined);
    return item;
}

function last(views: readonly PlaybackView[]): PlaybackView {
    const view = views[views.length - 1];
    assert.ok(view !== undefined);
    return view;
}

function tracks(r: Rig): TrackView {
    const view = last(r.views);
    assert.ok(view.phase === "playing" || view.phase === "paused", `expected playback, got ${view.phase}`);
    return view.tracks;
}

async function settle(r: Rig): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await r.h.clock.advance(0);
    }
}

/** Start, prepare, resume seek, play. */
async function playMovie(r: Rig, request: PlayRequest = MOVIE): Promise<string> {
    r.controller.play(request);
    await settle(r);
    r.avplay.finishPrepare();
    await settle(r);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await settle(r);
    }
    assert.equal(r.avplay.state, "PLAYING");
    const id = [...r.server.sessions.keys()].pop();
    assert.ok(id !== undefined);
    return id;
}

/** Prepares and plays the transport a track change opened. */
async function playReplacement(r: Rig): Promise<void> {
    r.avplay.finishPrepare();
    await settle(r);
    if (r.avplay.calls[r.avplay.calls.length - 1]?.startsWith("seekTo") === true) {
        r.avplay.finishSeek();
        await settle(r);
    }
}

function catalogTracks(inventory: readonly SubtitleTrack[]): CatalogSubtitleTrack[] {
    return inventory.map(track => ({ selectionIndex: track.combinedIndex, externalPath: "", source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired }));
}

function sequence(r: Rig): string[] {
    return r.h.fake.requests.map(request => `${request.method} ${request.path}`);
}

test("a known subtitle intent is sent on start and opens AVPlay without a replan", async () => {
    const r = await rig();
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(plan.outcome, "playable");
    if (plan.outcome !== "playable") return;
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } }, subtitleTracks: catalogTracks(plan.plan.subtitle.inventory) };
    try {
        r.controller.play(request);
        await settle(r);
        const start = only(requests(r.h, "/playback/start"));
        assert.equal(start.body?.subtitle_track_id, "file:42:subtitle:1");
        assert.equal(start.body?.audio_track_id, "file:42:audio:1");
        assert.equal(replans(r.h).length, 0);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("open")).length, 1);
        const lines = sequence(r);
        const playback = lines.filter(line => line.includes("/playback"));
        assert.deepEqual(playback, ["GET /playback/capabilities", "POST /playback/start"]);
        assert.equal(lines.some(line => line.includes("/replan")), false);
        assert.ok(lines.indexOf("GET /playback/capabilities") < lines.indexOf("POST /playback/start"));
    } finally { r.controller.destroy(); }
});

test("a start subtitle the plan does not echo is corrected before AVPlay opens", async () => {
    const r = await rig();
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(plan.outcome, "playable");
    if (plan.outcome !== "playable") return;
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    r.server.next.push({ subtitle: 0 });
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } }, subtitleTracks: catalogTracks(plan.plan.subtitle.inventory) };
    try {
        r.controller.play(request);
        await settle(r);
        const start = only(requests(r.h, "/playback/start"));
        assert.equal(start.body?.subtitle_track_id, "file:42:subtitle:1");
        const change = only(replans(r.h));
        assert.equal(change.operation, "track_change");
        assert.deepEqual(change.selected_tracks, { audio: { id: "file:42:audio:1", index: 1 }, subtitle: { id: "file:42:subtitle:1" } });
        assert.equal(r.avplay.calls.filter(call => call.startsWith("open")).length, 1);
        const lines = sequence(r);
        const startAt = lines.indexOf("POST /playback/start");
        const replanAt = lines.findIndex(line => line.includes("/replan"));
        assert.ok(startAt >= 0 && replanAt > startAt);
        const playback = lines.filter(line => line.includes("/playback"));
        assert.deepEqual(playback.slice(0, 3), ["GET /playback/capabilities", "POST /playback/start", `POST /playback/${[...r.server.sessions.keys()][0]}/replan`]);
    } finally { r.controller.destroy(); }
});

test("Auto with matching audio and subtitle language sends no subtitle id and does not replan", async () => {
    const r = await rig();
    const detail = decodeItemDetail({
        ...fixture("get_catalog_item_ok"),
        content_id: "movie-1",
        type: "movie",
        effective_subtitle_mode: "auto",
        effective_subtitle_language: "en",
        effective_show_forced_subtitles: false,
        versions: [{
            file_id: "42",
            duration: 7200,
            effective_audio_track_index: 0,
            audio_tracks: [{ language: "en", default: true, codec: "aac", channels: 2 }],
            subtitle_tracks: [{ language: "en", codec: "srt", title: "English", forced: false, hearing_impaired: false }],
        }],
    });
    const choices = playChoices(detail);
    assert.ok(choices);
    r.h.fake.script("/watch/movie-1?file_id=42", {
        status: 200,
        body: {
            content_id: "movie-1",
            versions: [{ file_id: "42", audio_tracks: [{ language: "en", default: true }] }],
            effective_subtitle_mode: "auto",
            effective_subtitle_language: "en",
            effective_show_forced_subtitles: false,
        },
    });
    try {
        r.controller.play({ ...choices.fromStart, subtitle: { kind: "auto" } });
        await settle(r);
        const start = only(requests(r.h, "/playback/start"));
        assert.equal(start.body?.subtitle_track_id, undefined);
        assert.equal(replans(r.h).length, 0);
    } finally { r.controller.destroy(); }
});

test("Details subtitle intent selects the authoritative first-plan track before opening AVPlay", async () => {
    const r = await rig();
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(plan.outcome, "playable");
    if (plan.outcome !== "playable") return;
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } } };
    try {
        r.controller.play(request);
        await settle(r);
        const change = only(replans(r.h));
        assert.deepEqual(change.selected_tracks, { audio: { id: "file:42:audio:1", index: 1 }, subtitle: { id: track.trackId } });
        assert.equal(change.operation, "track_change");
        assert.equal(change.position_seconds, 12.5);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("open")).length, 1);
    } finally { r.controller.destroy(); }
});

function scriptSubtitlePreferences(r: Rig): void {
    r.h.fake.script("/watch/movie-1?file_id=42", { status: 200, body: { content_id: "movie-1", versions: [{ file_id: "42", audio_tracks: r.server.files.get("42")?.audio }], effective_subtitle_mode: "always", effective_subtitle_language: "ja", effective_show_forced_subtitles: false } });
}

test("Details Auto resolves effective preferences before AVPlay; explicit Off only reads them for the display order", async () => {
    for (const kind of ["auto", "off"] as const) {
        const r = await rig();
        scriptSubtitlePreferences(r);
        try {
            await playMovie(r, { ...MOVIE, subtitle: { kind } });
            assert.equal(replans(r.h).length, kind === "auto" ? 1 : 0);
            // The file's own watch reads (`?file_id=`); Up Next's On Deck lookup reads the title without a file from the first frame, as Apple's does.
            assert.equal(r.h.fake.requests.filter(request => request.path.startsWith("/watch/") && request.path.includes("?file_id=")).length, 2, "one chapter read plus the preference read; an explicit Off uses it only for the display order");
            assert.equal(tracks(r).selectedSubtitleId === undefined, kind === "off");
            assert.equal(r.avplay.urls.length, 1);
        } finally { r.controller.destroy(); }
    }
});

for (const ending of ["back", "background", "authority", "destroy"] as const) {
    test(`initial subtitle replan waits before AVPlay and ignores a late answer after ${ending}`, async () => {
        const r = await rig();
        scriptSubtitlePreferences(r);
        const preferences = r.h.fake.hold("/watch/movie-1?file_id=42", true);
        r.controller.play({ ...MOVIE, subtitle: { kind: "auto" } });
        await settle(r);
        const id = only([...r.server.sessions.keys()]);
        assert.equal(r.avplay.urls.length, 0);
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        preferences.release();
        await settle(r);
        assert.equal(replans(r.h).length, 1);
        assert.equal(r.avplay.urls.length, 0);
        if (ending === "back") r.controller.back();
        else if (ending === "background") r.controller.background();
        else if (ending === "authority") r.h.core.profiles.clear();
        else r.controller.destroy();
        await settle(r);
        held.release();
        await settle(r);
        assert.equal(r.avplay.urls.length, 0);
        if (ending !== "authority") assert.equal(only(requests(r.h, `/playback/${id}`).filter(request => request.method === "DELETE")).body?.position, 12.5);
        r.controller.destroy();
    });
}

for (const refusal of ["terminal", "validation"] as const) {
    test(`initial subtitle ${refusal} refusal ends loading and retires its session`, async () => {
        const r = await rig();
        scriptSubtitlePreferences(r);
        const held = r.h.fake.hold("/watch/movie-1?file_id=42", true);
        r.controller.play({ ...MOVIE, subtitle: { kind: "auto" } });
        await settle(r);
        const id = only([...r.server.sessions.keys()]);
        if (refusal === "terminal") r.server.next.push({ terminal: "subtitle_unavailable" });
        else r.h.fake.script(`/playback/${id}/replan`, problem(422, "validation_failed", "Unavailable subtitle"));
        held.release();
        await settle(r);
        assert.equal(last(r.views).phase, "error");
        assert.equal(r.avplay.urls.length, 0);
        assert.equal(requests(r.h, `/playback/${id}`).filter(request => request.method === "DELETE").length, 1);
        r.controller.destroy();
    });
}

test("an initial track change refused before opening reports the replacement plan and its position (#873)", async () => {
    const r = await rig();
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.ok(plan.outcome === "playable");
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } } };
    // The start plan, then a replacement that drops the subtitle and starts elsewhere.
    r.server.next.push({}, { clearSubtitle: true, timeline: { source_start_seconds: 30, player_start_seconds: 30, timeline_offset_seconds: 0 } });
    try {
        r.controller.play(request);
        await settle(r);
        assert.equal(only(replans(r.h)).operation, "track_change");
        const view = last(r.views);
        assert.ok(view.phase === "error" && view.error.kind === "terminal" && view.error.reason === "subtitle_selection_unavailable", JSON.stringify(view));
        assert.equal(r.avplay.urls.length, 0, "refused before AVPlay opened");
        const trace = r.controller.incidentTrace();
        assert.ok(trace !== undefined);
        const incident = playbackIncident(trace, view.error);
        assert.ok(incident !== undefined && incident.pl !== "not_reached");
        assert.deepEqual([incident.stage, incident.open, incident.pl.pos, incident.pl.at], ["track_change", false, 30, 30], "the replacement plan, not the start plan at 12.5 s");
    } finally { r.controller.destroy(); }
});

test("a subtitle disappearing during initial reconciliation cannot silently start with subtitles Off", async () => {
    const r = await rig();
    scriptSubtitlePreferences(r);
    const held = r.h.fake.hold("/watch/movie-1?file_id=42", true);
    r.controller.play({ ...MOVIE, subtitle: { kind: "auto" } });
    await settle(r);
    const id = only([...r.server.sessions.keys()]);
    const file = r.server.files.get("42");
    assert.ok(file);
    r.server.files.set("42", { ...file, inventory: file.inventory.slice(0, 2) });
    held.release();
    await settle(r);
    assert.equal(last(r.views).phase, "error");
    assert.equal(r.avplay.urls.length, 0);
    assert.equal(requests(r.h, `/playback/${id}`).filter(request => request.method === "DELETE").length, 1);
    r.controller.destroy();
});

test("preplay sends only the requested start deltas; Auto adopts a nonzero server preference", async () => {
    const baseline = await rig();
    baseline.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.preferred_quality", value: "1080p" }, { key: "playback.max_bitrate_kbps", value: 6000 }] } });
    await playMovie(baseline);
    const original = only(requests(baseline.h, "/playback/start"));
    baseline.controller.destroy();
    const cases = [
        { request: { ...MOVIE, startSeconds: 1200.5, audioTrackId: "file:42:audio:1" }, delta: { start_position: 1200.5, audio_track_id: "file:42:audio:1" }, selected: "file:42:audio:1" },
        { request: { ...MOVIE, startSeconds: 0, audioTrackId: "file:42:audio:1", allowAlternateVersions: false as const }, delta: { start_position: 0, audio_track_id: "file:42:audio:1", allow_alternate_versions: false }, selected: "file:42:audio:1" },
        { request: { ...MOVIE, startSeconds: 0 }, delta: { start_position: 0 }, selected: "file:42:audio:2" },
        { request: { ...MOVIE, fileId: "43", startSeconds: 0, audioTrackId: "file:43:audio:1", allowAlternateVersions: false as const }, delta: { file_id: "43", start_position: 0, audio_track_id: "file:43:audio:1", allow_alternate_versions: false }, selected: "file:43:audio:1" },
    ];
    for (const value of cases) {
        const r = await rig();
        r.server.automaticAudioIndex = 2;
        r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.preferred_quality", value: "1080p" }, { key: "playback.max_bitrate_kbps", value: 6000 }] } });
        try {
            await playMovie(r, value.request);
            const actual = only(requests(r.h, "/playback/start"));
            assert.deepEqual(actual.body, { ...original.body, ...value.delta });
            assert.deepEqual(actual.headers, original.headers);
            assert.equal(tracks(r).selectedAudioId, value.selected);
            assert.equal("audio_track_index" in (actual.body ?? {}), false);
            assert.equal("subtitle_track_id" in (actual.body ?? {}), false);
            assert.equal("subtitle_track_index" in (actual.body ?? {}), false);
            assert.equal(r.h.fake.requests.some(req => req.path.startsWith("/audio-prefs/")), false);
        } finally { r.controller.destroy(); }
    }
});

test("preplay pin and captured selection survive an identical lost-answer resend and later replan", async () => {
    const r = await rig();
    r.h.fake.dropNextAnswer("/playback/start");
    r.controller.play({ ...MOVIE, startSeconds: 1200.5, audioTrackId: "file:42:audio:1", allowAlternateVersions: false });
    await r.h.clock.advance(3000);
    const starts = requests(r.h, "/playback/start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[0]?.body, starts[1]?.body);
    assert.deepEqual(starts[0]?.headers, starts[1]?.headers);
    assert.equal(r.server.sessions.size, 1);
    r.avplay.finishPrepare();
    await settle(r);
    r.avplay.finishSeek();
    await settle(r);
    r.server.next.push({ effectiveFileId: "43" });
    r.controller.selectAudio("file:42:audio:2");
    await settle(r);
    assert.equal([...r.server.sessions.values()][0]?.effectiveFileId, "42");
    r.controller.destroy();
});

test("the plan decoder reads the subtitle decision, its inventory and the effective edition", () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    const plan = decision.outcome === "playable" ? decision.plan : undefined;
    assert.ok(plan !== undefined);
    assert.equal(plan.effectiveMediaFileId, "42");
    assert.equal(plan.subtitle.mode, "off");
    assert.equal(plan.subtitle.trackId, undefined);
    assert.deepEqual(
        plan.subtitle.inventory.map((entry) => [entry.trackId, entry.source, entry.delivery]),
        [
            ["file:42:subtitle:0", "external", "sidecar"],
            ["file:42:subtitle:1", "embedded", "sidecar"],
            ["file:42:subtitle:2", "embedded", "sidecar"],
            ["file:42:subtitle:3", "embedded", "burn_in_only"],
            ["file:42:subtitle:4", "downloaded", "sidecar"],
        ],
    );
    assert.deepEqual(plan.warnings, []);
});

test("the versions decoder keeps each file's audio_tracks in server order and tolerates none", () => {
    assert.deepEqual(decodeFileVersionTracks(fixture("list_catalog_item_versions_ok")), [{ fileId: "120", audio: [] }]);
    const decoded = decodeFileVersionTracks({
        items: [{ file_id: "7", audio_tracks: [{ default: false, language: "ja", codec: "aac", channels: 2 }, { default: true, embedded_title: "Director" }] }],
    });
    assert.deepEqual(decoded, [
        {
            fileId: "7",
            audio: [
                { isDefault: false, language: "ja", codec: "aac", channels: 2, title: undefined, rawTitle: undefined, embeddedTitle: undefined, layout: undefined },
                { isDefault: true, language: undefined, codec: undefined, channels: undefined, title: "Director", rawTitle: undefined, embeddedTitle: "Director", layout: undefined },
            ],
        },
    ]);
});

test("the audio menu comes from the effective edition, with the server's canonical identities", async () => {
    const r = await rig();
    r.server.next.push({ effectiveFileId: "43" });
    await playMovie(r);
    const read = only(requests(r.h, "/versions"));
    assert.equal(read.path, "/catalog/items/movie-1/versions");
    assert.equal(read.headers["x-profile-id"], "p-owner");
    const view = tracks(r);
    assert.equal(view.audio.state, "ready");
    assert.deepEqual(
        view.audio.state === "ready" ? view.audio.choices.map((choice) => choice.id) : [],
        ["file:43:audio:0", "file:43:audio:1"],
        "the requested file 42 lists three tracks; the plan plays 43",
    );
    assert.equal(view.selectedAudioId, "file:43:audio:0");
    assert.deepEqual(
        view.subtitles.map((choice) => choice.id),
        ["file:43:subtitle:0", "file:43:subtitle:1"],
    );
    assert.equal(view.selectedSubtitleId, undefined);
});

test("an audio choice is a server track_change from the current source position; AVPlay is only reopened", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(30000);
    const before = r.server.session(id);
    const planId = before.planId;
    const planKey = before.planKey;
    const callsBefore = r.avplay.calls.length;

    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    const body = only(replans(r.h));
    assert.equal(body.operation, "track_change");
    assert.deepEqual(body.selected_tracks, { audio: { id: "file:42:audio:1" } });
    assert.equal(body.position_seconds, 30);
    assert.equal(body.failed_plan_id, planId);
    assert.equal(body.plan_attempt_key, planKey);
    assert.equal(body.quality_preference, "auto");
    assert.match(String(body.replan_request_id), UUID);
    assert.equal("failure" in body, false);
    assert.ok(
        r.avplay.calls.slice(callsBefore).every((call) => /^(close|open |prepareAsync)/.test(call)),
        `only a new transport, never a local track switch: ${r.avplay.calls.slice(callsBefore).join(", ")}`,
    );

    await playReplacement(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:1");
    assert.equal(tracks(r).change.state, "idle");
});

/** File 42's three audio streams as AVPlay lists an original MKV: AVPlay indexes, not server ordinals (#507). */
const ORIGINAL_AUDIO_ROWS = [
    { index: 1, type: "AUDIO" as const, extra_info: "{\"language\":\"eng\",\"channels\":\"6\",\"fourCC\":\"audio/x-eac3\"}" },
    { index: 2, type: "AUDIO" as const, extra_info: "{\"language\":\"jpn\",\"channels\":\"2\",\"fourCC\":\"audio/mpeg\"}" },
    { index: 3, type: "AUDIO" as const, extra_info: "{\"language\":\"eng\",\"channels\":\"2\",\"fourCC\":\"audio/mpeg\"}" },
];

// #538, option 2: the S95C accepts setSubtitlePosition but its own text does not move, so the app draws every embedded text track
// itself. Original HTTP never claims native embedded text, and the server sends an artifact the overlay can delay and restyle.
test("original HTTP asks for embedded text as an artifact from the first start, so Delay and Appearance always apply (#538)", async () => {
    const r = await rig();
    await playMovie(r);
    const context = only(requests(r.h, "/playback/start")).body?.client_playback_context as { deliveries: { original_http: { subtitles: { embedded_text: boolean; sidecar_text: boolean } } } };
    assert.equal(context.deliveries.original_http.subtitles.embedded_text, false);
    assert.equal(context.deliveries.original_http.subtitles.sidecar_text, true, "text still comes, as an artifact");
});

test("original HTTP claims client-selected audio so a second track stays direct play (#507)", async () => {
    const r = await rig();
    await playMovie(r);
    const context = only(requests(r.h, "/playback/start")).body?.client_playback_context;
    assert.ok(typeof context === "object" && context !== null && "deliveries" in context);
    const deliveries = context.deliveries as Record<string, { validated_claims: readonly string[] }>;
    assert.deepEqual(deliveries.original_http?.validated_claims, ["client_selected_audio_track_v1"]);
    assert.deepEqual(deliveries.hls?.validated_claims, [], "packaged HLS carries only the selected audio");
});

test("a direct-play audio choice plays the plan's ordinal as AVPlay's AUDIO row (#507)", async () => {
    const r = await rig();
    r.avplay.audioTracks = ORIGINAL_AUDIO_ROWS;
    await playMovie(r);
    assert.equal(r.avplay.calls.some((call) => call.startsWith("setSelectTrack AUDIO")), false, "the default track already plays");
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    assert.ok(r.avplay.calls.includes("setSelectTrack AUDIO 2"), r.avplay.calls.join(", "));
    assert.equal(r.avplay.audioIndex, 2);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(replans(r.h).length, 1, "no recovery replan");
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:1");
    r.controller.destroy();
});

test("a paused viewer's audio choice is selected while AVPlay plays, then paused (#507)", async () => {
    const r = await rig();
    r.avplay.audioTracks = ORIGINAL_AUDIO_ROWS;
    await playMovie(r);
    r.controller.togglePause();
    r.controller.selectAudio("file:42:audio:2");
    await settle(r);
    await playReplacement(r);
    assert.equal(r.avplay.audioIndex, 3);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(replans(r.h).length, 1, "no recovery replan");
    r.controller.destroy();
});

test("a stream prepared while hidden selects the plan's audio when it starts on restore (#507)", async () => {
    const r = await rig();
    r.avplay.audioTracks = ORIGINAL_AUDIO_ROWS;
    r.controller.play({ ...MOVIE, startSeconds: 0, audioTrackId: "file:42:audio:1" });
    await settle(r);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await settle(r);
    assert.equal(r.avplay.audioIndex, undefined, "nothing is selected while suspended in READY");
    r.controller.restore();
    await settle(r);
    assert.equal(last(r.views).phase, "playing");
    assert.equal(r.avplay.audioIndex, 2);
    r.controller.destroy();
});

test("an audio ordinal AVPlay does not list is a typed failure the server can replan (#507)", async () => {
    const r = await rig();
    r.avplay.audioTracks = ORIGINAL_AUDIO_ROWS.slice(0, 1);
    await playMovie(r);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    const recovery = replans(r.h)[1];
    assert.equal(recovery?.operation, "failure_recovery");
    assert.deepEqual(recovery?.failure, { classification: "audioTrackSwitchFailed" });
    r.controller.destroy();
});

test("an original-file audio selection that cannot be mapped or switched is a typed failure, never assumed played (#507)", async () => {
    for (const unavailable of ["no AUDIO rows", "no track API", "no server ordinal"]) {
        const r = await rig();
        if (unavailable === "no AUDIO rows") r.avplay.audioTracks = [];
        else if (unavailable === "no track API") Reflect.set(r.avplay, "setSelectTrack", undefined);
        else r.server.next.push({ omitAudioIndex: true });
        r.controller.play(MOVIE);
        await settle(r);
        await playReplacement(r);
        const recovery = only(replans(r.h));
        assert.equal(recovery.operation, "failure_recovery", unavailable);
        assert.deepEqual(recovery.failure, { classification: "audioTrackSwitchFailed" }, unavailable);
        r.controller.destroy();
    }
});

test("an embedded subtitle is burned in by the server and keeps the chosen audio", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.selectAudio("file:42:audio:2");
    await settle(r);
    await playReplacement(r);

    r.controller.selectSubtitle("file:42:subtitle:3");
    await settle(r);
    const body = replans(r.h)[1];
    assert.deepEqual(body?.selected_tracks, { audio: { id: "file:42:audio:2", index: 2 }, subtitle: { id: "file:42:subtitle:3" } });
    await playReplacement(r);
    const view = tracks(r);
    assert.equal(view.selectedSubtitleId, "file:42:subtitle:3");
    assert.equal(view.subtitleMode, "burn_in");
    assert.deepEqual(view.notices, ["Subtitles are burned into the video."]);
    assert.equal(view.selectedAudioId, "file:42:audio:2");
});

test("Off omits the subtitle and keeps the audio; the inventory stays listed", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 1 });
    await playMovie(r);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");

    r.controller.selectSubtitle(undefined);
    await settle(r);
    const body = only(replans(r.h));
    assert.equal(body.operation, "track_change");
    assert.deepEqual(body.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 } });
    await playReplacement(r);
    const view = tracks(r);
    assert.equal(view.subtitleMode, "off");
    assert.equal(view.selectedSubtitleId, undefined);
    assert.equal(view.subtitles.length, 5);
    assert.deepEqual(view.notices, []);
});

test("a refused change keeps the current plan playing; the next change still names that plan", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const planId = r.server.session(id).planId;
    const urls = r.avplay.urls.length;
    const calls = r.avplay.calls.length;

    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(r.avplay.urls.length, urls, "no new transport");
    assert.deepEqual(r.avplay.calls.slice(calls), [], "the playing transport is untouched");
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(last(r.views).phase, "playing");
    const view = tracks(r);
    assert.deepEqual(view.change, { state: "refused", message: "The selected subtitle source cannot be burned in by the installed transport." });
    assert.equal(view.selectedSubtitleId, undefined);
    assert.equal(requests(r.h, `/playback/${id}`).filter((request) => request.method === "DELETE").length, 0);
    assert.deepEqual(r.exits, []);

    r.controller.selectSubtitle("file:42:subtitle:2");
    await settle(r);
    const next = replans(r.h)[1];
    assert.equal(next?.failed_plan_id, planId);
    assert.notEqual(next?.replan_request_id, replans(r.h)[0]?.replan_request_id);
    await playReplacement(r);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:2");
    assert.equal(tracks(r).change.state, "idle");
});

test("an offset plan sends source time, and the new plan starts at its own player position", async () => {
    const r = await rig();
    r.server.next.push({
        delivery: "server_remux_hls",
        timeline: {
            source_start_seconds: 600,
            stream_origin_seconds: 594,
            player_start_seconds: 6,
            timeline_offset_seconds: 594,
            can_seek_anywhere: false,
            seek_restoration: "source_position",
            seek_window_start_seconds: 594,
        },
    });
    await playMovie(r, { ...MOVIE, startSeconds: 600 });
    r.avplay.tick(16000);
    r.server.next.push({
        timeline: { source_start_seconds: 610, stream_origin_seconds: 604, player_start_seconds: 6, timeline_offset_seconds: 604 },
    });
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(only(replans(r.h)).position_seconds, 610);
    r.avplay.finishPrepare();
    await settle(r);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 6000", "player_start, never zero or the old position");
});

test("a paused viewer stays paused after a track change", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.togglePause();
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    assert.equal(r.avplay.state, "PAUSED");
    assert.equal(last(r.views).phase, "paused");
    await r.h.clock.advance(10000);
    assert.equal(requests(r.h, "/progress").pop()?.body?.is_paused, true);
});

test("a change waiting on Retry-After resends the same request; a new choice gets a new id", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.avplay.tick(30000);
    r.h.fake.script(`/playback/${id}/replan`, { status: 503, headers: { "Retry-After": "30" } });
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(tracks(r).change.state, "changing");
    r.avplay.tick(45000);
    await r.h.clock.advance(29999);
    assert.equal(replans(r.h).length, 1);
    assert.equal(requests(r.h, "/progress").pop()?.body?.position, 45);
    await r.h.clock.advance(1);
    await settle(r);
    const sent = replans(r.h);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(sent[1]?.position_seconds, 30, "live progress never changes the retry body");
    await playReplacement(r);
    r.controller.selectAudio("file:42:audio:2");
    await settle(r);
    assert.notEqual(replans(r.h)[2]?.replan_request_id, sent[0]?.replan_request_id);
});

for (const ending of ["back", "background"]) {
    test(`a pending track change keeps live progress and the final ${ending} position`, async () => {
        const r = await rig();
        const id = await playMovie(r);
        r.avplay.tick(30000);
        const hold = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectAudio("file:42:audio:1");
        await settle(r);
        r.avplay.tick(45000);
        await r.h.clock.advance(10000);
        await settle(r);
        assert.equal(requests(r.h, "/progress").pop()?.body?.position, 45);
        assert.equal(only(replans(r.h)).position_seconds, 30, "the replan keeps its original position");
        r.avplay.tick(50000);
        if (ending === "back") {
            r.controller.back();
        } else {
            r.controller.background();
        }
        await settle(r);
        const stop = only(requests(r.h, `/playback/${id}`).filter((request) => request.method === "DELETE"));
        assert.equal(stop.body?.position, 50);
        hold.release();
        await settle(r);
        assert.equal(r.avplay.state, "NONE", "a late change cannot reopen playback");
        assert.equal(r.avplay.urls.length, 1);
    });
}

test("three lost track-change answers reconcile before continuing with a fresh plan", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const path = `/playback/${id}/replan`;
    for (let i = 0; i < 3; i++) {
        r.h.fake.dropNextAnswer(path);
    }
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(r.server.session(id).audioIndex, 1, "the first request committed before its answer was lost");
    await r.h.clock.advance(1000);
    await settle(r);
    await r.h.clock.advance(2000);
    await settle(r);
    const sent = replans(r.h);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(sent[2], sent[0]);
    const view = last(r.views);
    assert.equal(view.phase, "loading");
    assert.equal(view.phase === "loading" && view.detail, "reconnecting");
    assert.equal(r.avplay.state, "NONE");
    assert.equal(r.server.session(id).receipt, undefined, "the uncertain change joins recovery before teardown");
    const captured = r.controller.mediaFailure();
    assert.ok(captured);
    assert.deepEqual([captured.failure.stage, captured.failure.code, captured.failure.network], ["audio_switch", "no_answer", true]);
    assert.equal(incidentAutoEligible(mediaIncident(captured.trace, captured.failure)), false);
    r.controller.selectAudio("file:42:audio:2");
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle(r);
    assert.equal(replans(r.h).length, 3, "no new request can use the obsolete local plan");
    await r.h.clock.advance(1000);
    await settle(r);
    assert.equal(replans(r.h)[3]?.operation, "track_change", "reconciliation starts with a no-op replan");
    await playReplacement(r);
    assert.ok(r.server.session(id).receipt !== undefined, "a stale predecessor is stopped after the fresh session is accepted");
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a second choice while one is pending is refused as busy, and a seek waits too", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:2");
    r.controller.selectAudio("file:42:audio:2");
    const calls = r.avplay.calls.length;
    r.controller.seekBy(10);
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.deepEqual(r.avplay.calls.slice(calls), [], "no seek while the change is pending");
    assert.equal(tracks(r).change.state, "changing");
    hold.release();
    await settle(r);
    await playReplacement(r);
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:1");
});

test("a change is refused while a seek is still pending on the transport", async () => {
    const r = await rig();
    await playMovie(r);
    r.avplay.tick(30000);
    r.controller.seekBy(-10);
    assert.equal(r.avplay.calls[r.avplay.calls.length - 1], "seekTo 20000");
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(replans(r.h).length, 0);
    r.avplay.finishSeek();
    await settle(r);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(only(replans(r.h)).position_seconds, 20);
});

test("Back during a pending change never adopts its late answer", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    r.controller.back();
    await settle(r);
    const urls = r.avplay.urls.length;
    hold.release();
    await settle(r);
    assert.equal(r.avplay.urls.length, urls);
    assert.equal(r.avplay.state, "NONE");
    assert.deepEqual(r.exits, ["back"]);
    assert.equal(last(r.views).phase, "closed");
});

test("a profile change during a pending change aborts it and acts no further", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    r.h.core.profiles.clear();
    hold.release();
    await settle(r);
    assert.equal(r.avplay.urls.length, 1);
    assert.deepEqual(r.exits, ["end:authority_changed"]);
});

test("a player error after a refused subtitle switch belongs to the playing stream", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    assert.equal(tracks(r).change.state, "refused");
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    assert.equal(r.controller.incidentTrace()?.first?.stage, "playing");
    r.controller.destroy();
});

test("a failed route during a refused change is recovered once the change settles", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle(r);
    assert.equal(replans(r.h).length, 1, "recovery waits for the pending change");
    hold.release();
    await settle(r);
    const recovery = replans(r.h)[1];
    assert.equal(recovery?.operation, "failure_recovery");
    assert.deepEqual(recovery?.failure, { classification: "avplay_playback_error" });
});

test("a seek failure after a refused track change recovers after the physical seek settles", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    assert.equal(tracks(r).change.state, "refused");
    r.avplay.tick(30000);
    r.controller.seekBy(-10);
    const calls = r.avplay.calls.length;
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    assert.equal(replans(r.h).length, 1);
    assert.equal(r.avplay.calls.length, calls);
    r.avplay.finishSeek();
    await settle(r);
    const recovery = replans(r.h)[1];
    assert.equal(recovery?.operation, "failure_recovery");
    assert.equal(recovery?.position_seconds, 20);
    assert.deepEqual(recovery?.failure, { classification: "avplay_playback_error" });
    await playReplacement(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(tracks(r).change.state, "idle");
});

test("backgrounding during a failed pending track change cancels deferred recovery and late adoption", async () => {
    const r = await rig();
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    r.controller.background();
    await settle(r);
    hold.release();
    await settle(r);
    assert.equal(replans(r.h).length, 1, "backgrounded attempts never dispatch deferred recovery");
    assert.equal(r.avplay.urls.length, 1);
    assert.equal(r.avplay.state, "NONE");
    const view = last(r.views);
    assert.deepEqual(view.phase === "error" ? view.error : undefined, { kind: "backgrounded" });
    const count = r.h.fake.requests.length;
    await r.h.clock.advance(30000);
    assert.equal(r.h.fake.requests.length, count);
    assert.deepEqual(r.exits, []);
});

test("catalog reads, track metadata and playback dispatch coexist on the same authenticated fake", async () => {
    const r = await rig();
    r.h.fake.catalog = new FakeCatalog();
    const home = await r.h.core.session.call({ ...operations.listHomeSections(), profileScoped: true });
    assert.ok(home.length > 0);
    await playMovie(r);
    const audio = tracks(r).audio;
    assert.ok(audio.state === "ready");
    assert.equal(audio.choices.length, 3);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:1");
    assert.deepEqual(r.exits, []);
});

test("a track change that cannot be sent is a readable, non-fatal failure", async () => {
    const r = await rig();
    const id = await playMovie(r);
    r.h.fake.script(`/playback/${id}/replan`, problem(409, "replan_in_progress", "Replan in progress"));
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(tracks(r).change.state, "failed");
    assert.deepEqual(r.exits, []);
});

test("an audio choice the edition lacks plays its default track and says so", async () => {
    const r = await rig();
    await playMovie(r);
    r.server.files.set("42", { ...r.server.file("42"), audio: r.server.file("42").audio.slice(0, 1) });
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:0");
    assert.deepEqual(tracks(r).notices, ["The chosen audio track isn't in this version, so its default track is playing."]);
});

test("audio metadata failure keeps playback going and can be retried", async () => {
    const r = await rig();
    r.h.fake.script("/catalog/items/movie-1/versions", { status: 500 });
    await playMovie(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(tracks(r).audio.state, "failed");
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(replans(r.h).length, 0, "no choice without the server's track list");
    r.controller.retryTrackInfo();
    await settle(r);
    assert.equal(tracks(r).audio.state, "ready");
    r.controller.selectSubtitle("file:42:subtitle:9");
    await settle(r);
    assert.equal(replans(r.h).length, 0, "an identity outside the inventory is never sent");
});

test("a late versions answer after Back changes nothing", async () => {
    const r = await rig();
    const hold = r.h.fake.hold("/catalog/items/movie-1/versions", true);
    await playMovie(r);
    r.controller.back();
    hold.release();
    await settle(r);
    assert.equal(last(r.views).phase, "closed");
    assert.deepEqual(r.exits, ["back"]);
});

const QUALITY_SETTINGS = "/settings/values/effective?keys=playback.preferred_quality&keys=playback.max_bitrate_kbps";
const QUALITIES = [
    { label: "1080p-medium", display_name: "1080p Medium", height: 1080, bitrate_kbps: 6000, preserves_source: false },
    { label: "future-rung", preserves_source: true },
];

function qualityDecision(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const base = fixture("playback_start_opaque_ids");
    const plan = base.playback_plan;
    assert.ok(typeof plan === "object" && plan !== null && !Array.isArray(plan));
    return { ...base, server_features: ["plan_active_quality_v1"], playback_plan: { ...plan, available_qualities: QUALITIES, ...extra } };
}

test("quality decoding preserves server order, optional fields and additive labels", () => {
    const decision = decodePlaybackDecision(qualityDecision({ active_quality: "future-rung" }));
    assert.ok(decision.outcome === "playable");
    assert.deepEqual(decision.serverFeatures, ["plan_active_quality_v1"]);
    assert.deepEqual(decision.plan.availableQualities, [
        { label: "1080p-medium", displayName: "1080p Medium", height: 1080, bitrateKbps: 6000, preservesSource: false },
        { label: "future-rung", displayName: undefined, height: undefined, bitrateKbps: undefined, preservesSource: true },
    ]);
    assert.equal(decision.plan.activeQuality, "future-rung");
    for (const rung of [{ label: " ", preserves_source: false }, { label: "x" }, { label: "x", preserves_source: false, height: 1.5 }, { label: "x", preserves_source: false, bitrate_kbps: "6000" }]) {
        assert.throws(() => decodePlaybackDecision(qualityDecision({ available_qualities: [rung] })));
    }
});

test("effective quality and cap are read under the captured profile before start", async () => {
    const r = await rig();
    r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [
        { key: "playback.preferred_quality", value: "1080p" },
        { key: "playback.max_bitrate_kbps", value: 6000 },
    ] } });
    await playMovie(r);
    const settings = only(requests(r.h, QUALITY_SETTINGS));
    assert.equal(settings.headers["x-profile-id"], "p-owner");
    assert.ok(settings.headers["x-silo-device-id"]);
    const start = only(requests(r.h, "/playback/start")).body;
    assert.equal(start?.quality_preference, "1080p");
    assert.equal(start?.bandwidth_cap_kbps, 6000);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(only(replans(r.h)).quality_preference, "1080p");
    assert.equal(only(replans(r.h)).bandwidth_cap_kbps, 6000);
});

test("track rows lead with the language and put codec, layout and flags on the second line", async () => {
    const r = await rig();
    await playMovie(r);
    const view = tracks(r);
    assert.equal(view.audio.state, "ready");
    if (view.audio.state !== "ready") return;
    assert.deepEqual(view.audio.choices.map((choice) => ({ label: choice.label, detail: choice.detail })), [
        { label: "English", detail: "EAC3 · 5.1 · Default" },
        { label: "Japanese", detail: "AAC · Stereo" },
        { label: "English", detail: "Commentary · AAC · Stereo" },
    ]);
    assert.deepEqual(view.subtitles.map((choice) => ({ label: choice.label, detail: choice.detail })), [
        { label: "English", detail: "SRT · External" },
        { label: "English", detail: "English (Signs) · ASS · Forced" },
        { label: "French", detail: "VobSub" },
        { label: "Japanese", detail: "PGS" },
        { label: "Spanish", detail: "Spanish (downloaded) · SRT · External" },
    ]);
    assert.deepEqual(view.subtitles.map(choice => choice.summary ?? choice.label), [
        "English", "English (English (Signs), Forced)", "French", "Japanese", "Spanish (Spanish (downloaded))",
    ], "the Subtitles summary includes qualifiers and flags without codec or source");
});

test("the ordered inventory is sorted once per inventory and language, not on every playback tick", () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const inventory = decision.plan.subtitle.inventory;
    const first = orderedInventory(inventory, "ja");
    assert.equal(orderedInventory(inventory, "ja"), first, "an unchanged inventory and language reuse the sorted list");
    assert.notEqual(orderedInventory(inventory, undefined), first, "a new preferred language sorts again");
    assert.equal(orderedInventory(inventory, undefined)[0]?.language === "ja", false);
    assert.equal(orderedInventory([...inventory], "ja").length, inventory.length, "a new inventory is sorted afresh");
});

test("the ordered inventory sorts again when the shown language changes, so a late Arabic catalog reorders the tracks (#695)", () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const inventory = decision.plan.subtitle.inventory.slice(0, 2).map((entry, index) => ({ ...entry, language: index === 0 ? "de" : "es" }));
    assert.deepEqual(orderedInventory(inventory, undefined).map(entry => entry.language), ["de", "es"], "English: German, then Spanish");
    setAppLanguage("ar", SHIPPED_LANGUAGES, ["en-AU"]);
    try {
        assert.deepEqual(orderedInventory(inventory, undefined).map(entry => entry.language), ["es", "de"], "Arabic: Spanish, then German, from the same inventory");
    } finally { setAppLanguage(null); }
    assert.deepEqual(orderedInventory(inventory, undefined).map(entry => entry.language), ["de", "es"], "and back to English");
});

function scriptWatch(r: Rig, body: Record<string, unknown>): void {
    r.h.fake.script("/watch/movie-1?file_id=42", { status: 200, body: { content_id: "movie-1", versions: [{ file_id: "42", audio_tracks: r.server.files.get("42")?.audio }], ...body } });
}

test("subtitle rows follow Apple's display order: the watch read's language first, the rest A to Z", async () => {
    for (const language of ["ja", undefined] as const) {
        const r = await rig();
        scriptWatch(r, { effective_subtitle_mode: "always", ...(language === undefined ? {} : { effective_subtitle_language: language }), effective_show_forced_subtitles: false });
        // The catalog item's own language is not used: Apple reads the language only from the watch detail.
        r.h.fake.script("/catalog/items/movie-1?image_size=large", { status: 200, body: { ...fixture("get_catalog_item_ok"), content_id: "movie-1", type: "movie", effective_subtitle_mode: "always", effective_subtitle_language: "es", effective_show_forced_subtitles: false, versions: [{ file_id: "42", duration: 7200, audio_tracks: [], subtitle_tracks: [] }] } });
        try {
            await playMovie(r, { ...MOVIE, subtitle: { kind: "off" } });
            const view = tracks(r);
            assert.deepEqual(view.subtitles.map((choice) => choice.label), language === undefined ? ["English", "English", "French", "Japanese", "Spanish"] : ["Japanese", "English", "English", "French", "Spanish"]);
            if (language === "ja") assert.equal(view.subtitles[0]?.id, "file:42:subtitle:2", "ordering changes the display position, never the id a row selects");
        } finally { r.controller.destroy(); }
    }
});

test("a start with no subtitle choice follows the profile's subtitle policy instead of the server's default track", async () => {
    for (const [showForced, selected] of [[false, undefined], [true, "file:42:subtitle:1"]] as const) {
        const r = await rig();
        r.server.next.push({ subtitle: 0 });
        scriptWatch(r, { effective_subtitle_mode: "off", effective_show_forced_subtitles: showForced });
        try {
            await playMovie(r);
            assert.equal(tracks(r).selectedSubtitleId, selected, `show forced ${showForced}`);
        } finally { r.controller.destroy(); }
    }
});

test("without a subtitle language playback clears the plan's dialogue track before opening AVPlay", async () => {
    for (const mode of ["auto", "always"]) {
        const r = await rig();
        r.server.next.push({ subtitle: 0 });
        scriptWatch(r, { effective_subtitle_mode: mode, effective_show_forced_subtitles: false });
        try {
            await playMovie(r);
            assert.equal(tracks(r).selectedSubtitleId, undefined);
            assert.deepEqual(only(replans(r.h)).selected_tracks, { audio: { id: "file:42:audio:0", index: 0 } });
            assert.equal(r.avplay.urls.length, 1);
        } finally { r.controller.destroy(); }
    }
});

test("without a subtitle language Auto starts forced subtitles in the audio language even with a different file default", async () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const inventory = catalogTracks(decision.plan.subtitle.inventory);
    const watch = { effective_subtitle_mode: "auto", effective_show_forced_subtitles: true };
    const preferences = { mode: "auto" as const, language: undefined, audioLanguage: "en", showForced: true, signature: undefined };
    for (const [label, catalog] of [["forced", inventory], ["default", inventory.map((track, index) => index === 2 ? { ...track, isDefault: true as const } : track)]] as const) {
        const expected = "file:42:subtitle:1";
        for (const request of [{ ...MOVIE, subtitleTracks: catalog }, { ...MOVIE, subtitle: { kind: "auto" as const }, subtitleTracks: catalog, subtitlePreferences: preferences }]) {
            const r = await rig();
            scriptWatch(r, watch);
            try {
                await playMovie(r, request);
                if (request.subtitle !== undefined) {
                    assert.equal(only(requests(r.h, "/playback/start")).body?.subtitle_track_id, expected, `${label}: the start request names it`);
                    assert.equal(replans(r.h).length, 0, label);
                }
                assert.equal(tracks(r).selectedSubtitleId, expected, `${label}, choice ${request.subtitle?.kind ?? "none"}`);
            } finally { r.controller.destroy(); }
        }
    }
});

test("a start naming the server's own subtitle keeps it over the file's default and the saved preference", async () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const subtitleTracks = catalogTracks(decision.plan.subtitle.inventory).map((track, index) => index === 2 ? { ...track, isDefault: true as const } : track);
    const r = await rig();
    scriptWatch(r, { effective_subtitle_mode: "auto", effective_show_forced_subtitles: true });
    try {
        await playMovie(r, { ...MOVIE, subtitle: { kind: "auto" }, subtitleTracks, subtitleTrackId: "file:42:subtitle:1" });
        assert.equal(only(requests(r.h, "/playback/start")).body?.subtitle_track_id, "file:42:subtitle:1");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
        assert.equal(replans(r.h).length, 0);
    } finally { r.controller.destroy(); }
});

test("a start with no subtitle choice still plays on the server's default when the preference read fails", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 0 });
    r.h.fake.script("/watch/movie-1?file_id=42", { status: 500 });
    try {
        await playMovie(r);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:0");
        assert.equal(last(r.views).phase, "playing");
    } finally { r.controller.destroy(); }
});

test("only server alternatives expose Auto plus server labels; Original alone is hidden", async () => {
    for (const offered of [[], [{ label: "original", preserves_source: true }], QUALITIES]) {
        const r = await rig();
        r.server.next.push({ availableQualities: offered });
        await playMovie(r);
        // Old value was "1080p Medium" with no bitrate. Apple labelWithBitrate appends formatBitrate (6000 kbps → "6 Mbps").
        assert.deepEqual(tracks(r).quality?.choices ?? [], offered === QUALITIES ? [
            { id: "auto", label: "Auto" }, { id: "1080p-medium", label: "1080p Medium (6 Mbps)" }, { id: "future-rung", label: "future-rung" },
        ] : []);
    }
});

test("quality highlighting distinguishes Auto, authoritative delivery and a legacy explicit pick", async () => {
    for (const features of [[], ["plan_active_quality_v1"]]) {
        const r = await rig();
        r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.preferred_quality", value: "1080p" }] } });
        r.server.next.push({ availableQualities: QUALITIES, serverFeatures: features, activeQuality: "future-rung" });
        await playMovie(r);
        assert.equal(tracks(r).quality?.selectedId, features.length === 0 ? undefined : "future-rung");
        r.server.next.push({ availableQualities: QUALITIES, serverFeatures: features });
        r.controller.selectQuality("1080p-medium");
        await settle(r);
        await playReplacement(r);
        assert.equal(tracks(r).quality?.selectedId, features.length === 0 ? "1080p-medium" : undefined);
    }
    const auto = await rig();
    auto.server.next.push({ availableQualities: QUALITIES, activeQuality: "future-rung" });
    await playMovie(auto);
    assert.equal(tracks(auto).quality?.selectedId, "auto");
});

test("quality intent clears failure history, echoes opaque identities, preserves Off and retains the cap on later replans", async () => {
    const r = await rig();
    r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.max_bitrate_kbps", value: 7000 }] } });
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    r.server.next.push({ availableQualities: QUALITIES });
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle(r);
    await playReplacement(r);
    const predecessor = { id: r.server.session(id).planId, key: r.server.session(id).planKey };
    r.avplay.tick(42500);
    r.controller.togglePause();
    r.server.next.push({ availableQualities: QUALITIES, effectiveFileId: "43", timeline: { source_start_seconds: 42.5, player_start_seconds: 2.5, timeline_offset_seconds: 40 } });
    r.controller.selectQuality("1080p-medium");
    await settle(r);
    const change = replans(r.h)[1];
    assert.equal(change?.operation, "quality_change");
    assert.equal(change?.quality_preference, "1080p-medium");
    assert.equal(change?.bandwidth_cap_kbps, 6000);
    assert.equal(change?.position_seconds, 42.5);
    assert.equal(change?.failed_plan_id, predecessor.id);
    assert.equal(change?.plan_attempt_key, predecessor.key);
    assert.equal(change?.playback_attempt_id, only(requests(r.h, "/playback/start")).body?.playback_attempt_id);
    assert.deepEqual(change?.attempted_plan_keys, []);
    assert.equal(change?.attempt_count, 1);
    assert.equal(change?.failure, undefined);
    assert.deepEqual(change?.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 } });
    await playReplacement(r);
    assert.equal(last(r.views).phase, "paused");
    assert.equal(tracks(r).selectedAudioId, "file:43:audio:0");
    assert.equal(tracks(r).selectedSubtitleId, undefined);
    r.avplay.tick(5000);
    const paused = last(r.views);
    assert.ok(paused.phase === "paused");
    assert.equal(paused.positionSeconds, 45);
    r.controller.selectAudio("file:43:audio:1");
    await settle(r);
    assert.equal(replans(r.h)[2]?.quality_preference, "1080p-medium");
    assert.equal(replans(r.h)[2]?.bandwidth_cap_kbps, 6000);
    await playReplacement(r);
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    await settle(r);
    assert.equal(replans(r.h)[3]?.quality_preference, "1080p-medium");
    assert.equal(replans(r.h)[3]?.bandwidth_cap_kbps, 6000);
});

test("a confirmed quality refusal alone keeps the predecessor and requested preference", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    await playMovie(r);
    r.server.next.push({ terminal: "quality_unavailable" });
    r.controller.selectQuality("future-rung");
    await settle(r);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.urls.length, 1);
    assert.equal(tracks(r).change.state, "refused");
    assert.equal(tracks(r).quality?.selectedId, "auto");
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    assert.equal(replans(r.h)[1]?.quality_preference, "auto");
});

test("quality retries remain identical before exhaustion joins connection recovery", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    const path = `/playback/${id}/replan`;
    for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(path);
    r.controller.selectQuality("future-rung");
    await settle(r);
    assert.equal(tracks(r).change.state, "changing");
    r.avplay.tick(50000);
    await r.h.clock.advance(1000);
    await settle(r);
    await r.h.clock.advance(2000);
    await settle(r);
    const sent = replans(r.h);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(sent[2], sent[0]);
    assert.equal(r.avplay.state, "NONE");
    assert.equal(last(r.views).phase, "loading");
    assert.equal(r.avplay.urls.length, 1);
    assert.equal(r.server.session(id).receipt, undefined);
    await r.h.clock.advance(1000);
    await settle(r);
    assert.equal(replans(r.h)[3]?.operation, "track_change");
    const starts = requests(r.h, "/start");
    const replacement = starts[starts.length - 1];
    assert.equal(replacement?.body?.start_position, 50);
    await playReplacement(r);
    assert.ok(r.server.session(id).receipt, "replacement retires the uncertain predecessor session");
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("generic conflict and unusable quality successes tear down without reopening the predecessor", async () => {
    for (const reply of [problem(409, "conflict", "Conflict"), { status: 200, body: {} }, { status: 200, body: { protocol_version: 3, outcome: "future" } }, { status: 200, body: { ...qualityDecision(), session_id: "different-session" } }]) {
        const r = await rig();
        r.server.next.push({ availableQualities: QUALITIES });
        const id = await playMovie(r);
        r.h.fake.script(`/playback/${id}/replan`, reply);
        r.controller.selectQuality("future-rung");
        await settle(r);
        assert.equal(last(r.views).phase, "error");
        assert.equal(r.avplay.state, "NONE");
        assert.equal(r.avplay.urls.length, 1);
    }
});

test("replacement load failure recovers against the new identity, never the retired predecessor", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    const old = r.server.session(id).planId;
    r.controller.selectQuality("future-rung");
    await settle(r);
    const replacement = r.server.session(id).planId;
    assert.notEqual(replacement, old);
    r.avplay.finishPrepare("NotSupportedError");
    await settle(r);
    assert.equal(replans(r.h)[1]?.failed_plan_id, replacement);
    assert.equal(replans(r.h)[1]?.quality_preference, "future-rung");
    assert.equal(r.avplay.urls.filter(url => url === r.avplay.urls[0]).length, 1);
});

test("quality defaults decode null/missing caps and legacy Original, rejecting invalid saved values", () => {
    assert.deepEqual(decodePlaybackDefaults({ items: [] }), { qualityPreference: "auto", bandwidthCapKbps: undefined });
    assert.deepEqual(decodePlaybackDefaults({ items: [{ key: "playback.preferred_quality", value: "original" }, { key: "playback.max_bitrate_kbps", value: null }] }), { qualityPreference: "auto", bandwidthCapKbps: undefined });
    for (const value of [0, 99, 200001, 1.5, "6000"]) {
        assert.throws(() => decodePlaybackDefaults({ items: [{ key: "playback.max_bitrate_kbps", value }] }));
    }
    for (const value of [" ", null, 1080]) {
        assert.throws(() => decodePlaybackDefaults({ items: [{ key: "playback.preferred_quality", value }] }));
    }
});

test("a present bandwidth default requires a value", () => {
    assert.throws(() => decodePlaybackDefaults({ items: [{ key: "playback.max_bitrate_kbps" }] }));
});

test("a bandwidth default missing its value prevents playback startup", async () => {
    const r = await rig();
    r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.max_bitrate_kbps" }] } });
    r.controller.play(MOVIE);
    await settle(r);
    assert.equal(last(r.views).phase, "error");
    assert.equal(requests(r.h, "/playback/start").length, 0);
});

test("source-preserving quality removes the current cap and Auto restores the saved cap", async () => {
    const r = await rig();
    r.h.fake.script(QUALITY_SETTINGS, { status: 200, body: { items: [{ key: "playback.max_bitrate_kbps", value: 9000 }] } });
    r.server.next.push({ availableQualities: QUALITIES });
    await playMovie(r);
    r.server.next.push({ availableQualities: QUALITIES });
    r.controller.selectQuality("future-rung");
    await settle(r);
    assert.equal(only(replans(r.h)).bandwidth_cap_kbps, undefined);
    await playReplacement(r);
    r.server.next.push({ availableQualities: QUALITIES });
    r.controller.selectQuality("auto");
    await settle(r);
    assert.equal(replans(r.h)[1]?.quality_preference, "auto");
    assert.equal(replans(r.h)[1]?.bandwidth_cap_kbps, 9000);
    await playReplacement(r);
    assert.equal(tracks(r).quality?.selectedId, "auto");
});

test("settings failure or authority loss before start never silently replaces saved defaults", async () => {
    const failed = await rig();
    failed.h.fake.script(QUALITY_SETTINGS, problem(403, "forbidden", "Forbidden"));
    failed.controller.play(MOVIE);
    await settle(failed);
    assert.equal(last(failed.views).phase, "error");
    assert.equal(requests(failed.h, "/playback/start").length, 0);
    const cancelled = await rig();
    const hold = cancelled.h.fake.hold(QUALITY_SETTINGS, true);
    cancelled.controller.play(MOVIE);
    await settle(cancelled);
    assert.equal(last(cancelled.views).phase, "loading");
    cancelled.h.core.profiles.clear();
    hold.release();
    await settle(cancelled);
    assert.equal(requests(cancelled.h, "/playback/start").length, 0);
    assert.deepEqual(cancelled.exits, ["end:authority_changed"]);
});

test("quality preserves a nondefault audio and burned subtitle; pending pause intent wins at replacement load", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    await playReplacement(r);
    r.controller.selectSubtitle("file:42:subtitle:1");
    await settle(r);
    await playReplacement(r);
    // Server alternatives are per plan, not a cached list from the initial file.
    r.server.next.push({ availableQualities: QUALITIES });
    r.controller.selectAudio("file:42:audio:2");
    await settle(r);
    await playReplacement(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectQuality("future-rung");
    await settle(r);
    r.controller.togglePause();
    const changes = replans(r.h);
    const change = changes[changes.length - 1];
    assert.deepEqual(change?.selected_tracks, { audio: { id: "file:42:audio:1", index: 1 }, subtitle: { id: "file:42:subtitle:1", index: 1 } });
    hold.release();
    await settle(r);
    await playReplacement(r);
    assert.equal(last(r.views).phase, "paused");
    assert.equal(tracks(r).selectedAudioId, "file:42:audio:1");
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
});

test("explicit pause remains idempotent during a quality change and survives replacement", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ availableQualities: QUALITIES });
    r.controller.selectQuality("future-rung");
    await settle(r);
    const pauses = r.avplay.calls.filter(call => call === "pause").length;
    r.controller.setPaused(true);
    r.controller.setPaused(true);
    assert.equal(last(r.views).phase, "paused");
    assert.equal(r.avplay.calls.filter(call => call === "pause").length, pauses + 1);
    hold.release();
    await settle(r);
    await playReplacement(r);
    assert.equal(last(r.views).phase, "paused");
    assert.equal(tracks(r).quality?.selectedId, "future-rung");
});

test("quality serializes with local seeks and other choices, and accepts a repeated route key for new intent", async () => {
    const r = await rig();
    r.server.next.push({ availableQualities: QUALITIES });
    const id = await playMovie(r);
    r.controller.seekBy(10);
    r.controller.selectQuality("future-rung");
    await settle(r);
    assert.equal(replans(r.h).length, 0);
    r.avplay.finishSeek();
    await settle(r);
    r.controller.selectQuality("not-offered");
    r.controller.selectQuality("auto");
    assert.equal(replans(r.h).length, 0);
    const previousKey = r.server.session(id).planKey;
    const body = qualityDecision({ plan_id: "Replacement:Case-SENSITIVE", plan_attempt_key: previousKey });
    const start = only(requests(r.h, "/playback/start"));
    r.h.fake.script(`/playback/${id}/replan`, { status: 200, body: { ...body, session_id: id } });
    const hold = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectQuality("future-rung");
    await settle(r);
    r.controller.selectAudio("file:42:audio:1");
    r.controller.selectSubtitle("file:42:subtitle:1");
    r.controller.selectQuality("1080p-medium");
    r.controller.seekBy(10);
    assert.equal(replans(r.h).length, 1);
    assert.equal(only(replans(r.h)).playback_attempt_id, start.body?.playback_attempt_id);
    hold.release();
    await settle(r);
    await playReplacement(r);
    assert.equal(last(r.views).phase, "playing");
});

for (const ending of ["back", "background", "authority"]) {
    test(`late quality success after ${ending} never opens a retired transport`, async () => {
        const r = await rig();
        r.server.next.push({ availableQualities: QUALITIES });
        const id = await playMovie(r);
        const hold = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectQuality("future-rung");
        await settle(r);
        r.avplay.tick(60000);
        if (ending === "back") r.controller.back();
        else if (ending === "background") r.controller.background();
        else r.h.core.profiles.clear();
        await settle(r);
        if (ending !== "authority") {
            const stop = only(requests(r.h, `/playback/${id}`).filter(request => request.method === "DELETE"));
            assert.equal(stop.body?.position, 60);
        }
        hold.release();
        await settle(r);
        assert.equal(r.avplay.urls.length, 1);
        assert.equal(r.avplay.state, "NONE");
        const count = r.h.fake.requests.length;
        await r.h.clock.advance(30000);
        assert.equal(r.h.fake.requests.length, count);
    });
}

const STREAM_TIMELINE = {
    source_start_seconds: 0,
    stream_origin_seconds: 0,
    player_start_seconds: 0,
    timeline_offset_seconds: 0,
    can_seek_anywhere: true,
    seek_restoration: "player_position",
};

const RENDITIONS = [
    { trackId: "file:42:subtitle:1", groupId: "sub", name: "English Signs", index: 1 },
    { trackId: "file:42:subtitle:5", groupId: "sub", name: "French", index: 2 },
] as const;

function frenchInventory(r: Rig): void {
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng", track_num: "0" }) },
        { index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra", track_num: "1" }) },
    ];
    const file = r.server.file("42");
    const embedded = file.inventory[1];
    assert.ok(embedded !== undefined);
    r.server.files.set("42", {
        ...file,
        inventory: [...file.inventory, {
            ...embedded,
            track_id: "file:42:subtitle:5",
            combined_index: 5,
            codec: "subrip",
            language: "fra",
            label: "French",
            forced: false,
            url: "/api/v2/stream/x/subtitles/5.vtt?file_id=42&embedded_stream_index=4",
        }],
    });
}

function renditionPlan(subtitle: number, name: string, index: number) {
    return {
        delivery: "server_transcode_hls",
        url: (id: string) => `/api/v2/stream/${id}?st=renditions`,
        protocol: "hls",
        container: "mpegts",
        timeline: STREAM_TIMELINE,
        subtitle,
        hlsRenditions: RENDITIONS,
        decisionRendition: { groupId: "sub", name, format: "vtt", index },
    };
}

test("a downloaded subtitle missing from the refreshed inventory is reported without AI", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    assert.equal(tracks(r).ai, undefined);
    r.h.fake.script("/subtitles/providers/status", { status: 200, body: { schema_version: 1, enabled: true, providers: ["opensubtitles"], revision: "r", state: "available", allowed: true } });
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }] } } } });
    r.h.fake.script("/subtitles/search", { status: 200, body: { results: [{ id: "opaque-result", provider: "opensubtitles", language: "en", release_name: "Example.Release", format: "srt", score: 82, downloads: 12, hearing_impaired: true }], warnings: [] } });
    r.h.fake.script("/subtitles/download", { status: 200, body: { subtitle: { id: "7", media_file_id: "42", provider: "opensubtitles", language: "en", format: "srt", release_name: "Example.Release", score: 82, hearing_impaired: true, created_at: "2026-01-02T03:04:05.678Z" } } });
    r.controller.subtitleTool({ kind: "search-open" });
    await settle(r);
    r.controller.subtitleTool({ kind: "search-language", code: "en" });
    await settle(r);
    const opens = r.avplay.urls.length;
    r.controller.subtitleTool({ kind: "search-download", key: "opensubtitles:opaque-result" });
    await settle(r);
    // The refresh only renews `st` on the open direct-play path. playReplacement waited on
    // the prepare that used to read the inventory; that prepare no longer runs.
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.state, "PLAYING");
    const shown = tracks(r);
    assert.equal(shown.ai, undefined);
    assert.match(shown.subtitleTools?.search.message ?? "", /saved but couldn't be turned on/i);
    r.controller.destroy();
});

test("a downloaded subtitle present in the refreshed inventory is selected", async () => {
    const r = await rig();
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    assert.equal(tracks(r).ai, undefined);
    r.h.fake.script("/subtitles/providers/status", { status: 200, body: { schema_version: 1, enabled: true, providers: ["opensubtitles"], revision: "r", state: "available", allowed: true } });
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }] } } } });
    r.h.fake.script("/subtitles/search", { status: 200, body: { results: [{ id: "opaque-result", provider: "opensubtitles", language: "en", release_name: "Example.Release", format: "srt", score: 82, downloads: 12, hearing_impaired: true }], warnings: [] } });
    r.h.fake.script("/subtitles/download", { status: 200, body: { subtitle: { id: "7", media_file_id: "42", provider: "opensubtitles", language: "en", format: "srt", release_name: "Example.Release", score: 82, hearing_impaired: true, created_at: "2026-01-02T03:04:05.678Z" } } });
    r.controller.subtitleTool({ kind: "search-open" });
    await settle(r);
    r.controller.subtitleTool({ kind: "search-language", code: "en" });
    await settle(r);
    const file = r.server.files.get("42");
    assert.ok(file);
    const lastIndex = file.inventory.length - 1;
    r.server.files.set("42", { ...file, inventory: file.inventory.map((track, index) => index === lastIndex ? { ...track, sync_key: "stored-7" } : track) });
    r.server.next.push({}, { subtitle: 4, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nDownloaded" });
    const opens = r.avplay.urls.length;
    r.controller.subtitleTool({ kind: "search-download", key: "opensubtitles:opaque-result" });
    for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:4");
    r.controller.destroy();
});

test("an embedded track the plan sends as a sidecar artifact is drawn by the app and keeps Delay and Appearance (Aladdin's forced track)", async () => {
    const r = await rig();
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.equal(view.tracks.selectedSubtitleId, "file:42:subtitle:1");
        assert.equal(view.captions?.text, "Forced", "the app draws the cues");
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false, "AVPlay does not draw this track");
        assert.equal(view.tracks.subtitleTools?.overlay, true, "Delay and Appearance act on the app's cues, so they are offered");
    } finally { r.controller.destroy(); }
});

// The S95C at d765a104 (#729 review): Aladdin, direct play, Dutch (21.vtt) chosen, its artifact answered 503 from the start.
// AVPlay lists one TEXT row per subtitle stream, numbered by the file's stream index (video 0, two audio, subtitles from 3): the earlier
// S95C check selected English SDH, artifact 9.vtt, as TEXT 12. The file has more than one Dutch stream, so a language match is ambiguous.
test("an embedded track whose file fails is drawn by AVPlay at its stream index, with other tracks in the same language (#538, S95C)", async () => {
    const r = await rig();
    const languages = ["eng", "eng", "fra", "dut", "dut", "deu"];
    r.avplay.tracks = languages.map((language, ordinal) => ({ index: 3 + ordinal + 18, type: "TEXT", extra_info: JSON.stringify({ track_num: String(ordinal + 18), track_lang: language, subtitle_type: "0", fourCC: "TTML" }) }));
    const file = r.server.file("42");
    const embedded = file.inventory[1];
    assert.ok(embedded !== undefined);
    r.server.files.set("42", { ...file, inventory: [...file.inventory, {
        ...embedded, track_id: "file:42:subtitle:5", combined_index: 5, codec: "subrip", language: "dut", label: "Dutch", forced: false, stream_index: 24,
        url: "/api/v2/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24",
    }] });
    r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24", { status: 503, text: "unavailable" });
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.equal(view.tracks.selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 24", "AVPlay draws Dutch, the stream the artifact URL pins");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false", "and its text is shown");
        assert.notEqual(view.captions?.status, "failed");
        assert.equal(view.tracks.subtitleTools?.overlay, false, "Delay and Appearance hide");
    } finally { r.controller.destroy(); }
});

test("an embedded track whose file fails before playback, with no AVPlay TEXT row for it at the first frame, reports the subtitle as failed (#538)", async () => {
    const r = await rig();
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=gone`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=gone", { status: 503, text: "unavailable" });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false, "no AVPlay row matches the track");
        assert.equal(view.captions?.status, "failed", "so the subtitle is reported as failed");
        assert.equal(view.tracks.subtitleTools?.overlay, true, "and the app's overlay stays the subtitle's owner, as for any failed artifact");
    } finally { r.controller.destroy(); }
});

// #729 review (Codex): an audio change whose new plan keeps the same subtitle artifact keeps the in-flight read, which outlives the plan that
// started it. Its failure must still hand the track to AVPlay while the current plan shows that subtitle.
test("an embedded track's file that fails after an audio change kept the same artifact is drawn by AVPlay (#538)", async () => {
    const r = await rig();
    const artifact = { url: `${r.h.fake.origin}/api/v2/captions?token=kept`, format: "vtt", timing_origin_seconds: 0 } as const;
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: artifact });
    const held = r.h.fake.hold("/captions?token=kept");
    r.h.fake.script("/captions?token=kept", { status: 503, text: "unavailable" });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: artifact });
        r.controller.selectAudio("file:42:audio:1");
        await settle(r);
        await playReplacement(r);
        assert.equal(r.h.fake.requests.filter(q => q.path.startsWith("/captions")).length, 1, "the new plan keeps the read already out");
        held.release();
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 4", "AVPlay draws the embedded track");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false");
        const view = last(r.views);
        assert.notEqual(view.phase === "playing" || view.phase === "paused" ? view.captions?.status : undefined, "failed");
    } finally { r.controller.destroy(); }
});

for (const late of [false, true]) test(`an embedded track whose extracted file is too large for the app is drawn by AVPlay instead on direct play, ${late ? "after" : "before"} the first frame (#538)`, async () => {
    const r = await rig();
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=large`, format: "vtt", timing_origin_seconds: 0 } });
    // Over the app's 4 MiB subtitle limit (src/api/http.ts SUBTITLE_MAX_BYTES).
    const held = late ? r.h.fake.hold("/captions?token=large") : undefined;
    r.h.fake.script("/captions?token=large", { status: 200, text: "WEBVTT\n\n" + "x".repeat(4 * 1024 * 1024) });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        held?.release();
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.equal(view.tracks.selectedSubtitleId, "file:42:subtitle:1");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 4", "AVPlay draws the embedded track");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false", "and its text is shown");
        assert.equal(r.avplay.silentSubtitle, false);
        assert.notEqual(view.captions?.status, "failed", "the subtitle is not reported as failed");
        assert.equal(view.tracks.subtitleTools?.overlay, false, "Delay and Appearance cannot act on AVPlay's text, so they hide as before #538");
    } finally { r.controller.destroy(); }
});

test("choosing an embedded subtitle on direct play loads its file for the app to draw, not AVPlay's copy (#538)", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false, "AVPlay's own French track is not used");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(last(r.views).phase === "playing" || last(r.views).phase === "paused" ? (last(r.views) as { captions?: { text: string } }).captions?.text : undefined, "Bonjour", "the app draws the French file");
        assert.equal(tracks(r).subtitleTools?.overlay, true, "so Delay and Appearance stay");
    } finally { r.controller.destroy(); }
});

test("an AVPlay row at the track's stream index in another language is not used for the fallback (#538)", async () => {
    const r = await rig();
    r.avplay.tracks = [
        { index: 24, type: "TEXT", extra_info: JSON.stringify({ track_num: "21", track_lang: "fre", subtitle_type: "0", fourCC: "TTML" }) },
        { index: 27, type: "TEXT", extra_info: JSON.stringify({ track_num: "24", track_lang: "nld", subtitle_type: "0", fourCC: "TTML" }) },
    ];
    const file = r.server.file("42");
    const embedded = file.inventory[1];
    assert.ok(embedded !== undefined);
    r.server.files.set("42", { ...file, inventory: [...file.inventory, {
        ...embedded, track_id: "file:42:subtitle:5", combined_index: 5, codec: "subrip", language: "dut", label: "Dutch", forced: false, stream_index: 24,
        url: "/api/v2/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24",
    }] });
    r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/stream/x/subtitles/21.vtt?file_id=42&embedded_stream_index=24", { status: 503, text: "unavailable" });
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 27", "French at index 24 is refused; the one Dutch row (nld, the same language as dut) is used");
    } finally { r.controller.destroy(); }
});

// The S95C at dabdae65 (#729 review): switching Dutch to English mid-play sent one replan, which the stalled server answered 409 or never answered.
// No file was read and nothing was drawn, and switching back while that replan was out sent nothing.
async function embeddedSwitchRig(timeline?: Record<string, unknown>): Promise<{ r: Rig; id: string }> {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push({ ...(timeline === undefined ? {} : { timeline }), delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    await settle(r);
    return { r, id };
}

function assertAVPlayDrawsFrench(r: Rig): void {
    assert.equal(r.controller.remoteState()?.subtitleTrackId, "file:42:subtitle:5", "other devices hear of the track on screen");
    assert.equal(r.controller.remoteState()?.subtitlesOff, false);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 3", "AVPlay draws French");
    assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false");
    assert.equal(r.avplay.state, "PLAYING", "the open stream keeps playing");
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
    assert.equal(tracks(r).subtitleTools?.overlay, false, "Delay and Appearance hide for AVPlay's text");
    assert.notEqual(tracks(r).change.state, "failed");
    assert.deepEqual(r.exits, []);
}

test("an embedded subtitle switch whose replan is refused with 409 falls back to AVPlay's track (#538)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assertAVPlayDrawsFrench(r);
    } finally { r.controller.destroy(); }
});

// #738 design: the server stores each replan's decision under its replan_request_id and replays it to an identical request (silo-server
// playback-protocol-v3 §2.3), so a switch whose answers are lost stays in flight and is re-sent; AVPlay draws the track meanwhile.
test("an embedded subtitle switch whose answers are lost draws AVPlay's track, then adopts the replayed plan without reopening (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        // The fake commits the first request, then drops its answer and two replays.
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(path);
        const opens = r.avplay.urls.length;
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        const sent = replans(r.h);
        assert.equal(sent.length, 3);
        assert.equal(new Set(sent.map(body => body.replan_request_id)).size, 1, "every send is the same replan");
        const meanwhile = last(r.views);
        assert.ok(meanwhile.phase === "playing", "playback carries on, with no reconnect");
        assert.equal(r.avplay.urls.length, opens, "the stream is not reopened");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 3", "AVPlay draws French while the answer is unknown");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        const after = replans(r.h);
        assert.equal(after.length, 4, "the replan is sent again");
        assert.equal(after[3]?.replan_request_id, sent[0]?.replan_request_id, "with its original identity, so the server replays its decision");
        assert.equal(r.avplay.urls.length, opens, "the replayed plan is adopted over the open stream");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle true", "AVPlay's text is hidden again");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(tracks(r).subtitleTools?.overlay, true, "the app draws the file, so Delay and Appearance return");
        const view = last(r.views);
        assert.equal(view.phase === "playing" || view.phase === "paused" ? view.captions?.text : undefined, "Bonjour");
        assert.equal(requests(r.h, "/playback/start").length, 1, "no new playback start");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("an embedded subtitle switch answered 409 replan_in_progress is sent again once the 15 s lease has run out (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.h.fake.script(path, problem(409, "replan_in_progress", "Replan in progress"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(replans(r.h).length, 1);
        await r.h.clock.advance(14000);
        await settle(r);
        assert.equal(replans(r.h).length, 1, "nothing is sent while the lease is held");
        await r.h.clock.advance(1000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the same replan goes again after 15 s");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(tracks(r).subtitleTools?.overlay, true);
    } finally { r.controller.destroy(); }
});

/** embeddedSwitchRig with a switch to French whose answers are lost: AVPlay draws French and the replan stays in flight. */
async function lostSwitchRig(): Promise<{ r: Rig; id: string }> {
    const { r, id } = await embeddedSwitchRig();
    r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
    for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    await r.h.clock.advance(1000);
    await settle(r);
    await r.h.clock.advance(2000);
    await settle(r);
    assert.equal(replans(r.h).length, 3);
    return { r, id };
}

// #745 S95C recheck: a direct-play subtitle switch keeps the open stream, so a slow replan must not hold the transport.
function shownPosition(r: Rig): number {
    const view = last(r.views);
    assert.ok(view.phase === "playing" || view.phase === "paused", `playing (${view.phase})`);
    return view.positionSeconds;
}

async function slowSwitchRig(timeline?: Record<string, unknown>): Promise<{ r: Rig; held: { release: () => void } }> {
    const { r, id } = await embeddedSwitchRig(timeline);
    r.server.next.push({ ...(timeline === undefined ? {} : { timeline }), delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
    const held = r.h.fake.hold(`/playback/${id}/replan`, true);
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(tracks(r).change.state, "changing");
    return { r, held };
}

test("Pause goes through while a direct-play subtitle switch's replan is out (#745)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        r.controller.setPaused(true);
        await settle(r);
        assert.equal(r.avplay.state, "PAUSED", "Pause is not held behind the replan");
        held.release();
        await settle(r);
        assert.equal(r.avplay.state, "PAUSED", "the answer does not undo the pause");
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a committed seek lands while a direct-play subtitle switch's replan is out (#745)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        const opens = r.avplay.urls.length;
        r.controller.seekToSeconds(120);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).at(-1), "seekTo 120000", "the seek is sent, not dropped");
        r.avplay.finishSeek();
        await settle(r);
        assert.ok(shownPosition(r) >= 120, `the seek lands (${shownPosition(r)})`);
        held.release();
        await settle(r);
        assert.equal(r.avplay.urls.length, opens, "no reopen");
        assert.equal(tracks(r).change.state, "idle");
        assert.ok(shownPosition(r) >= 120, `the answer keeps the seek (${shownPosition(r)})`);
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a seek and a later subtitle pick during a slow direct-play switch both hold, and the later pick wins (#745)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        r.controller.selectSubtitle(undefined);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).at(-1), "seekTo 120000");
        assert.ok(shownPosition(r) >= 120, `the seek holds (${shownPosition(r)})`);
        assert.equal(tracks(r).selectedSubtitleId, undefined, "the later pick, Off, wins");
        assert.notEqual(tracks(r).change.state, "changing");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #745 review: the old captions go when the new track is chosen, and the new ones come with the answer.
test("a slow direct-play subtitle switch hides the replaced captions until its answer brings the new ones (#745)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.avplay.tick(1000);
        const before = last(r.views);
        assert.ok(before.phase === "playing");
        assert.equal(before.captions?.text, "Forced");
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        const during = last(r.views);
        assert.ok(during.phase === "playing");
        assert.equal(during.captions, undefined, "the replaced Forced captions are gone at once");
        held.release();
        await settle(r);
        await settle(r);
        r.avplay.tick(1500);
        const after = last(r.views);
        assert.ok(after.phase === "playing");
        assert.equal(after.captions?.text, "Bonjour", "the answer brings the new captions");
    } finally { r.controller.destroy(); }
});

test("a slow direct-play switch's answer during a seek keeps a second seek queued until the first lands (#745)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        r.controller.seekToSeconds(200);
        await settle(r);
        const seeks = (): string[] => r.avplay.calls.filter(call => call.startsWith("seekTo"));
        assert.deepEqual(seeks().slice(-1), ["seekTo 120000"], "the second seek waits for the first");
        r.avplay.finishSeek();
        await settle(r);
        assert.equal(seeks().at(-1), "seekTo 200000", "the queued seek follows");
        r.avplay.finishSeek();
        await settle(r);
        assert.ok(shownPosition(r) >= 200, `the second seek lands (${shownPosition(r)})`);
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a same-stream answer to a slow subtitle switch keeps the scrub preview's key (#745)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        const key = (): string | undefined => { const view = last(r.views); return view.phase === "playing" || view.phase === "paused" ? view.previewKey : "gone"; };
        const during = key();
        assert.notEqual(during, undefined, "the preview is live during the switch");
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(key(), during, "a kept stream keeps the preview key, so an active scrub is not cancelled");
    } finally { r.controller.destroy(); }
});

test("a seek outside the window waits for a slow subtitle switch's answer, then reanchors (#745)", async () => {
    const { r, held } = await slowSwitchRig({ can_seek_anywhere: false });
    try {
        const opens = r.avplay.urls.length;
        r.controller.seekToSeconds(120);
        await settle(r);
        assert.equal(replans(r.h).length, 1, "no reanchor while the switch is out");
        assert.equal(r.avplay.urls.length, opens, "AVPlay stays open");
        assert.equal(r.avplay.state, "PLAYING");
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 2);
        assert.equal(replans(r.h)[1]?.operation, "seek_reanchor", "the seek reanchors after the answer");
        assert.equal(replans(r.h)[1]?.position_seconds, 120);
        r.avplay.finishPrepare();
        await settle(r);
        if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) { r.avplay.finishSeek(); await settle(r); }
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5", "the switch's answer is kept");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #751: a seek made while a lost switch is drawn locally survives an answer that moves the stream.
test("a seek during a lost switch is kept when the replayed answer reopens a moved stream (#751)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.server.next.push({ delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(replans(r.h).length, 3);
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        const opens = r.avplay.urls.length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assert.equal(r.avplay.urls.length, opens + 1, "the answer reopens the moved stream");
        await playReplacement(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused", view.phase);
        assert.ok(view.positionSeconds >= 120, `the seek survives the new stream (${view.positionSeconds})`);
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #792 review: a lost switch whose replayed answer moves the stream, with the answer's timeline given.
async function movedLostSwitch(r: Rig, id: string, timeline: Record<string, unknown>): Promise<void> {
    r.server.next.push({ timeline, delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
    for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    await r.h.clock.advance(1000);
    await settle(r);
    await r.h.clock.advance(2000);
    await settle(r);
    assert.equal(replans(r.h).length, 3);
}
const seeksTo = (r: Rig): string[] => r.avplay.calls.filter(call => call.startsWith("seekTo"));

test("a moved stream starts at the playhead converted by its timeline, not offset twice (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        await movedLostSwitch(r, id, { ...STREAM_TIMELINE, source_start_seconds: 0, player_start_seconds: 12.5, timeline_offset_seconds: 0 });
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        const before = seeksTo(r).length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        r.avplay.finishPrepare();
        await settle(r);
        assert.deepEqual(seeksTo(r).slice(before), ["seekTo 120000"], "120 s, not 132.5 s");
    } finally { r.controller.destroy(); }
});

test("a moved stream opens at a playhead of 0 s, not its own resume point, when its source start is already 0 (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // Source start 0 equals the playhead, but the stream's player start is its own resume point, 12.5 s.
        await movedLostSwitch(r, id, { ...STREAM_TIMELINE, source_start_seconds: 0, player_start_seconds: 12.5, timeline_offset_seconds: 0 });
        r.controller.seekToSeconds(0);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        const before = seeksTo(r).length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        await playReplacement(r);
        assert.match(r.avplay.urls.at(-1) ?? "", /st=moved/, "AVPlay opened the moved replacement stream");
        assert.deepEqual(seeksTo(r).slice(before).filter(call => call !== "seekTo 0"), [], "0 s, not 12.5 s");
        assert.equal(r.avplay.getState(), "PLAYING", "the replacement stream starts playing");
        assert.equal(r.avplay.getCurrentTime(), 0, "the replacement stream plays from 0 s");
    } finally { r.controller.destroy(); }
});

test("a moved stream with a timeline offset opens at the player-relative playhead (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // The new stream's player clock is 10 s behind the source, and its own resume point is player 12.5 s: source 120 s
        // is player 110 s, not the resume point shifted by the seek (132.5 s).
        await movedLostSwitch(r, id, { ...STREAM_TIMELINE, source_start_seconds: 0, player_start_seconds: 12.5, timeline_offset_seconds: 10 });
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        const before = seeksTo(r).length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        r.avplay.finishPrepare();
        await settle(r);
        assert.deepEqual(seeksTo(r).slice(before), ["seekTo 110000"], "source 120 s less the 10 s offset");
    } finally { r.controller.destroy(); }
});

test("a playhead outside the moved stream's window reanchors through the server, not a local seek (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        await movedLostSwitch(r, id, { ...STREAM_TIMELINE, can_seek_anywhere: true, seek_window_end_seconds: 60 });
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        const before = seeksTo(r).length;
        await playReplacement(r);
        await settle(r);
        assert.ok(!seeksTo(r).slice(before).includes("seekTo 120000"), "no local seek past the window");
        assert.equal(replans(r.h).filter(body => body.operation === "seek_reanchor").at(-1)?.position_seconds, 120, "the server reanchors at 120 s");
    } finally { r.controller.destroy(); }
});

test("a reanchor queued during the switch is the position the moved stream starts at (#792)", async () => {
    const { r, id } = await embeddedSwitchRig({ ...STREAM_TIMELINE, can_seek_anywhere: false });
    try {
        await movedLostSwitch(r, id, STREAM_TIMELINE);
        r.controller.seekToSeconds(120);
        await settle(r);
        assert.equal(replans(r.h).filter(body => body.operation === "seek_reanchor").length, 0, "queued behind the switch");
        const before = seeksTo(r).length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        r.avplay.finishPrepare();
        await settle(r);
        assert.deepEqual(seeksTo(r).slice(before), ["seekTo 120000"], "the queued 120 s, not the old playhead");
    } finally { r.controller.destroy(); }
});

test("a moved stream waits for a pending seek and starts at its final position (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        await movedLostSwitch(r, id, STREAM_TIMELINE);
        r.controller.seekToSeconds(120);
        await settle(r);
        const opens = r.avplay.urls.length;
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 4, "the answer arrives while the seek is out");
        assert.equal(r.avplay.urls.length, opens, "and the reopen waits for the seek");
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.urls.length, opens + 1);
        const before = seeksTo(r).length;
        r.avplay.finishPrepare();
        await settle(r);
        assert.deepEqual(seeksTo(r).slice(before), ["seekTo 120000"]);
    } finally { r.controller.destroy(); }
});

test("a seek AVPlay never answers does not hold the moved stream's answer for ever (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        await movedLostSwitch(r, id, STREAM_TIMELINE);
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4, "the answer arrives while the seek is out");
        await r.h.clock.advance(14999);
        await settle(r);
        assert.notEqual(last(r.views).phase, "error", "the answer waits for the seek until startup's 15 s deadline");
        // AVPlay refuses every call while a seek is out, even close, so past the deadline the answer is not left
        // waiting: the reopen fails and playback ends on the retryable error instead of hanging.
        await r.h.clock.advance(1);
        await settle(r);
        await settle(r);
        const view = last(r.views);
        assert.deepEqual(view.phase === "error" ? view.error : view.phase, { kind: "playback_failed" });
    } finally { r.controller.destroy(); }
});

test("a lost switch's fallback whose unhide AVPlay refuses is retried, not marked drawn (#792)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        for (let i = 0; i < 4; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        const unhide = r.avplay.setSilentSubtitle.bind(r.avplay);
        let refuse = true;
        r.avplay.setSilentSubtitle = (hidden: boolean) => { if (refuse && !hidden) throw new DOMException("refused", "InvalidStateError"); unhide(hidden); };
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(replans(r.h).length, 3);
        refuse = false;
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assertAVPlayDrawsFrench(r);
    } finally { r.controller.destroy(); }
});

test("a rendition rollback that redraws the sidecar keeps AVPlay's text hidden across a restore (#792)", async () => {
    const r = await rig();
    try {
        frenchInventory(r);
        // English Signs is drawn from the plan's sidecar; French is an AVPlay rendition.
        const { decisionRendition: _signsRendition, ...signs } = renditionPlan(1, "English Signs", 1);
        r.server.next.push({ ...signs, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=signs`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=signs", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSigns" }, { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSigns" });
        const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
        r.server.next.push({ terminal: "subtitle_unavailable" });
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(replans(r.h).length, 1, "the rendition switch is reported");
        // AVPlay cannot reselect English Signs when the refusal arrives, so the rollback redraws it from the sidecar.
        r.avplay.tracks = [];
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1", "the refusal rolls back to English Signs");
        assert.equal(r.avplay.silentSubtitle, true, "the rollback hides AVPlay's text under the sidecar");
        r.controller.suspend();
        await settle(r);
        r.controller.restore();
        await settle(r);
        if (r.avplay.calls.some(call => call.startsWith("restore"))) { r.avplay.finishRestore(); await settle(r); }
        assert.equal(r.avplay.silentSubtitle, true, "the sidecar draws English Signs, so AVPlay's own text stays hidden");
    } finally { r.controller.destroy(); }
});

// #751: a local fallback drawn while the app is suspended still shows the subtitle once the app is restored.
test("a lost switch's AVPlay fallback reached while suspended unhides the subtitle on restore (#751)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // One answered switch draws French from its file, so AVPlay's own text is hidden under the overlay.
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await settle(r);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(r.avplay.silentSubtitle, true, "the overlay draws French, with AVPlay's text hidden");
        // The switch back to Forced loses its answers.
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        for (let i = 0; i < 6; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        r.controller.suspend();
        await settle(r);
        // The third lost answer reaches the local fallback while AVPlay refuses to unhide its text.
        const selects = r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length;
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assert.ok(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length > selects, "the fallback selects Forced in AVPlay");
        r.controller.restore();
        await settle(r);
        if (r.avplay.calls.some(call => call.startsWith("restore"))) { r.avplay.finishRestore(); await settle(r); }
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        assert.equal(r.avplay.silentSubtitle, false, "AVPlay shows Forced once the app is back");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    } finally { r.controller.destroy(); }
});

// #751: a local fallback that AVPlay refuses during a seek is tried again, and the replaced captions stay hidden meanwhile.
test("a lost switch's AVPlay fallback refused during a seek is retried on the next lost answer (#751)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.avplay.rejectTrackInfoDuringSeek = true;
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        for (let i = 0; i < 4; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        // A seek is pending across the third lost answer, so AVPlay cannot list its tracks for the fallback.
        r.controller.seekToSeconds(20);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(replans(r.h).length, 3);
        r.avplay.finishSeek();
        await settle(r);
        r.avplay.tick(21000);
        const during = last(r.views);
        assert.ok(during.phase === "playing" || during.phase === "paused");
        assert.notEqual(during.captions?.text, "Forced", "the replaced track's captions do not come back");
        // The fourth lost answer tries the fallback again, now that the seek has settled.
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assertAVPlayDrawsFrench(r);
    } finally { r.controller.destroy(); }
});

// #757: the scrub preview stays available while a subtitle switch is out, as Apple keeps a file's trickplay sheets through a
// replan of the same file (PlayerViewModel.swift:349-366); a switch to another file uses that file's previews.
async function trickplaySwitchRig(): Promise<{ r: Rig; id: string; previews: FakeTrickplay }> {
    const r = await rig();
    r.h.fake.script("/playback/capabilities", { status: 200, body: { ...fixture("playback_capability_available"), features: ["trickplay_v1"] } });
    const previews = new FakeTrickplay(r.h.fake, r.h.clock);
    frenchInventory(r);
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    await settle(r);
    return { r, id, previews };
}

test("the scrub preview tile loads while a subtitle switch is out (#757)", async () => {
    const { r, id } = await trickplaySwitchRig();
    try {
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(tracks(r).change.state, "changing");
        const loaded: string[] = [];
        const tile = await r.controller.seekThumbnail(1235, new AbortController().signal, async sheet => { loaded.push(sheet.url); });
        assert.equal(tile?.index, 123, "the same file's preview is shown during the switch");
        assert.equal(tracks(r).change.state, "changing", "while the replan is still pending");
        assert.equal(loaded.length, 1, "one sheet is loaded");
        assert.equal(loaded[0], tile?.url, "the tile's own sheet");
        assert.match(loaded[0] ?? "", new RegExp(`/trickplay/42/9913/${tile?.sheet}\\.9913\\.jpg`), "file 42's sheet for that tile");
        held.release();
        await settle(r);
    } finally { r.controller.destroy(); }
});

test("a subtitle switch that moves to another file previews that file, not the old one (#757)", async () => {
    const { r } = await trickplaySwitchRig();
    try {
        assert.ok(await r.controller.seekThumbnail(1235, new AbortController().signal, async () => undefined), "file 42's previews load first");
        r.server.next.push({ effectiveFileId: "43", delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        const manifests = (): string[] => r.h.fake.requests.filter(request => request.path.includes("/trickplay?")).map(request => request.path);
        const before = manifests().length;
        assert.ok(await r.controller.seekThumbnail(1235, new AbortController().signal, async () => undefined));
        assert.equal(manifests().length, before + 1, "a new manifest is read");
        assert.match(manifests().at(-1) ?? "", /file_id=43$/, "for the file now playing");
    } finally { r.controller.destroy(); }
});

test("a preview built while a switch is held is replaced when the answer moves to another file (#757)", async () => {
    const { r, id } = await trickplaySwitchRig();
    try {
        r.server.next.push({ effectiveFileId: "43", delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        const before: string[] = [];
        assert.ok(await r.controller.seekThumbnail(1235, new AbortController().signal, async sheet => { before.push(sheet.url); }), "file 42's preview loads during the switch");
        assert.match(before[0] ?? "", /\/trickplay\/42\//);
        held.release();
        await settle(r);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        const after: string[] = [];
        assert.ok(await r.controller.seekThumbnail(1235, new AbortController().signal, async sheet => { after.push(sheet.url); }));
        assert.match(after[0] ?? "", /\/trickplay\/43\//, "the next preview is file 43's");
    } finally { r.controller.destroy(); }
});

// #794 review: adopt() already drops the provider, so this leaves one for the old file in place on purpose, to test seekThumbnail's own
// file key (Apple's contentId#fileId cache) apart from every adoption path.
test("a preview provider left over from another file is rebuilt for the file now playing (#757)", async () => {
    const { r } = await trickplaySwitchRig();
    try {
        r.server.next.push({ effectiveFileId: "43", delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        const internals = r.controller as unknown as { attempt?: { thumbnails?: SeekThumbnails } };
        assert.ok(internals.attempt !== undefined, "an attempt is playing");
        internals.attempt.thumbnails = new SeekThumbnails(r.h.core.session, r.h.clock, MOVIE.contentId, "42");
        const loaded: string[] = [];
        assert.ok(await r.controller.seekThumbnail(1235, new AbortController().signal, async sheet => { loaded.push(sheet.url); }));
        assert.match(loaded[0] ?? "", /\/trickplay\/43\//, "file 43's sheet, not the stale provider's file 42");
    } finally { r.controller.destroy(); }
});

// #756: the queued out-of-window seek during a slow subtitle switch.
const reanchors = (r: Rig): Record<string, unknown>[] => replans(r.h).filter(body => body.operation === "seek_reanchor");

test("a newer in-window seek cancels the queued reanchor (#756)", async () => {
    const { r, held } = await slowSwitchRig({ can_seek_anywhere: true, seek_window_end_seconds: 60 });
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        r.controller.seekToSeconds(30);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        assert.deepEqual(reanchors(r), [], "the 120 s reanchor was replaced by the 30 s seek");
        assert.ok(Math.abs(shownPosition(r) - 30) < 1, `stays at 30 s (${shownPosition(r)})`);
    } finally { r.controller.destroy(); }
});

test("skips during a slow switch add to the queued reanchor's target (#756)", async () => {
    const { r, held } = await slowSwitchRig({ can_seek_anywhere: false });
    try {
        const start = shownPosition(r);
        r.controller.seekBy(15);
        await settle(r);
        r.controller.seekBy(15);
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(only(reanchors(r)).position_seconds, start + 30, "two 15 s skips reanchor 30 s on");
    } finally { r.controller.destroy(); }
});

// Coverage of existing behaviour: a refusal already ran the queued seek through changeSettled before #756; this keeps it so.
test("a refused switch still runs the queued reanchor on the kept stream (#756, existing behaviour)", async () => {
    const { r, id } = await embeddedSwitchRig({ can_seek_anywhere: false });
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.seekToSeconds(120);
        await settle(r);
        assert.deepEqual(reanchors(r), []);
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(only(reanchors(r)).position_seconds, 120, "the queued seek runs after the refusal");
    } finally { r.controller.destroy(); }
});

test("a switch answer that replaces the transport keeps the queued reanchor (#756)", async () => {
    const { r, id } = await embeddedSwitchRig({ can_seek_anywhere: false });
    try {
        r.server.next.push({ timeline: { can_seek_anywhere: false }, delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.seekToSeconds(120);
        await settle(r);
        const opens = r.avplay.urls.length;
        assert.equal(reanchors(r).length, 0, "the seek waits behind the switch");
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.urls.length, opens + 1, "the answer opens a new transport");
        assert.match(r.avplay.urls.at(-1) ?? "", /st=moved/);
        assert.equal(r.avplay.calls.at(-1), "prepareAsync");
        assert.equal(reanchors(r).length, 0, "nothing runs before the new stream plays");
        await playReplacement(r);
        await settle(r);
        assert.equal(only(reanchors(r)).position_seconds, 120, "the queued seek runs on the new stream once it plays");
    } finally { r.controller.destroy(); }
});

test("a replacement that prepares while the app is hidden still runs the queued reanchor on restore (#756, Codex repro)", async () => {
    const { r, id } = await embeddedSwitchRig({ can_seek_anywhere: false });
    try {
        r.server.next.push({ timeline: { can_seek_anywhere: false }, delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.seekToSeconds(120);
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.calls.at(-1), "prepareAsync", "the moved stream is preparing");
        // The app is hidden while the replacement prepares, so it finishes as suspended-ready.
        r.controller.suspend();
        await settle(r);
        r.avplay.finishPrepare();
        await settle(r);
        if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) { r.avplay.finishSeek(); await settle(r); }
        assert.equal(reanchors(r).length, 0);
        r.controller.restore();
        await settle(r);
        if (r.avplay.calls.some(call => call.startsWith("restore"))) { r.avplay.finishRestore(); await settle(r); }
        await settle(r);
        assert.equal(only(reanchors(r)).position_seconds, 120, "the queued seek runs once the restored stream plays");
        // That reanchor lands, and a later skip counts from where playback is, not from the stale 120 s.
        r.avplay.finishPrepare();
        await settle(r);
        if (r.avplay.calls.at(-1)?.startsWith("seekTo") === true) { r.avplay.finishSeek(); await settle(r); }
        r.avplay.tick(200000);
        const reanchorsBefore = reanchors(r).length;
        const seeksBefore = r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        r.controller.seekBy(15);
        await settle(r);
        // The skip runs locally or as a reanchor, depending on the stream the reanchor opened; either way it targets 215 s.
        const reanchor = reanchors(r).slice(reanchorsBefore).at(-1)?.position_seconds;
        const local = r.avplay.calls.filter(call => call.startsWith("seekTo")).slice(seeksBefore).at(-1);
        assert.equal(reanchor ?? (local === undefined ? undefined : Number(local.slice("seekTo ".length)) / 1000), 215, "200 s plus 15, not 120 plus 15");
    } finally { r.controller.destroy(); }
});

// #738 review: a new play, suspend and restore, and a seek each leave no stray replan and no change stuck in flight.
test("a new play ends a lost embedded subtitle switch's replays (#738)", async () => {
    const { r, id } = await lostSwitchRig();
    try {
        const oldReplans = (): number => requests(r.h, `/playback/${id}/replan`).length;
        r.controller.play({ ...MOVIE, contentId: "movie-2", startSeconds: 0 });
        await settle(r);
        const sent = oldReplans();
        await r.h.clock.advance(60000);
        await settle(r);
        assert.equal(oldReplans(), sent, "the old session's replan is not sent again");
    } finally { r.controller.destroy(); }
});

test("a seek during a lost embedded subtitle switch keeps its position when the replayed plan is adopted (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        const opens = r.avplay.urls.length;
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assert.equal(r.avplay.urls.length, opens, "no reopen");
        assert.equal(tracks(r).change.state, "idle");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.ok(view.positionSeconds >= 120, `the seek holds (${view.positionSeconds})`);
    } finally { r.controller.destroy(); }
});

test("suspend and restore during a lost embedded subtitle switch leave no change stuck in flight (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.suspend();
        await settle(r);
        r.controller.restore();
        await settle(r);
        if (r.avplay.calls.some(call => call.startsWith("restore"))) { r.avplay.finishRestore(); await settle(r); }
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        await r.h.clock.advance(60000);
        await settle(r);
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused", `playing after restore (${view.phase})`);
        assert.notEqual(tracks(r).change.state, "changing", "the switch is settled, not left in flight");
        const sent = replans(r.h).length;
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(replans(r.h).length, sent + 1, "a later choice is sent, not held behind a dead switch");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a switch the server keeps answering replan_in_progress shows the subtitle failure note after 60 s and keeps replaying at most every 30 s (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        r.h.fake.script(path, ...Array.from({ length: 12 }, () => problem(409, "replan_in_progress", "Replan in progress")));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(45000);
        await settle(r);
        const early = last(r.views);
        assert.notEqual(early.phase === "playing" || early.phase === "paused" ? early.captions?.status : undefined, "failed", "no note within the usual window");
        await r.h.clock.advance(20000);
        await settle(r);
        const late = last(r.views);
        assert.equal(late.phase === "playing" || late.phase === "paused" ? late.captions?.status : undefined, "failed", "the failure note shows past 60 s");
        const before = replans(r.h).length;
        await r.h.clock.advance(30000);
        await settle(r);
        assert.equal(replans(r.h).length, before + 1, "the replan is still replayed, at most every 30 s");
        assert.equal(r.avplay.state, "PLAYING");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #745 review (Kody): the stream ending while a switch is out is held as endedDuringChange; drawing the switch locally must not drop it.
test("a stream that ends during a lost embedded subtitle switch still reaches the end of playback (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onstreamcompleted();
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        await r.h.clock.advance(0);
        assert.notEqual(last(r.views).phase, "playing", "the end of the stream is not lost");
        assert.ok(requests(r.h, `/playback/${id}`).some(request => request.method === "DELETE"), "the session is stopped at the end");
    } finally { r.controller.destroy(); }
});

// #745 review (Codex): a replayed answer that lands during a local seek must not leave AVPlay's text and the app's both drawing.
test("a replayed switch that lands during a seek hides AVPlay's subtitles once the seek settles (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(r.avplay.silentSubtitle, true, "AVPlay's own text is hidden");
        assert.equal(tracks(r).subtitleTools?.overlay, true, "the app draws the file");
    } finally { r.controller.destroy(); }
});

// #745 review (Kody): adaptation_unavailable is a refusal too; the switch falls back to AVPlay as for a 409.
test("an embedded subtitle switch refused as adaptation_unavailable falls back to AVPlay's track (#738)", async () => {
    const { r } = await embeddedSwitchRig();
    try {
        r.server.next.push({ terminal: "adaptation_unavailable" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assertAVPlayDrawsFrench(r);
    } finally { r.controller.destroy(); }
});

// #745 review (Kody): Off chosen while a switch is out is applied once it settles.
test("Off chosen during an embedded subtitle switch turns subtitles off once it settles (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const hold = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.selectSubtitle(undefined);
        r.server.next.push({ delivery: "original_http", clearSubtitle: true });
        hold.release();
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "Off is sent after the switch");
        assert.equal(tracks(r).selectedSubtitleId, undefined, "subtitles end off");
        const view = last(r.views);
        assert.equal(view.phase === "playing" || view.phase === "paused" ? view.captions?.text ?? "" : "", "");
    } finally { r.controller.destroy(); }
});

// #745 review (Codex): while a switch is unresolved and drawn locally, a local seek owns `busy`; its pause and queued seeks must behave as usual.
test("Pause during a local seek while a switch is unresolved is applied when the seek ends (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        r.controller.setPaused(true);
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        assert.equal(r.avplay.state, "PAUSED", "the pause is not lost");
    } finally { r.controller.destroy(); }
});

test("a replay that fails during a local seek does not release the seek, so a second seek waits for it (#738)", async () => {
    const { r, id } = await lostSwitchRig();
    try {
        r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4, "the replay went out and its answer was lost");
        const seeks = (): number => r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        const before = seeks();
        r.controller.seekToSeconds(200);
        await settle(r);
        assert.equal(seeks(), before, "the second seek waits for the first");
        r.avplay.finishSeek();
        await settle(r);
        assert.equal(seeks(), before + 1, "and goes once the first settles");
    } finally { r.controller.destroy(); }
});

// #745 stand-in review: a replayed answer waits for every local seek, including one queued behind it, before hiding AVPlay's subtitles.
test("a replayed switch waits through a second seek queued during the first before hiding AVPlay's subtitles (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4, "the replay is answered while the seek is out");
        r.controller.seekToSeconds(200);
        await settle(r);
        const silent = (): string[] => r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle true"));
        const before = silent().length;
        r.avplay.finishSeek();
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).at(-1), "seekTo 200000", "the queued seek goes");
        assert.equal(silent().length, before, "AVPlay is not told to hide its subtitles mid-seek");
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.silentSubtitle, true, "then it is, once no seek is out");
        assert.equal(tracks(r).subtitleTools?.overlay, true);
    } finally { r.controller.destroy(); }
});

test("a replayed switch adopted around a suspend hides AVPlay's subtitles again on restore (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        r.controller.suspend();
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        r.controller.restore();
        await settle(r);
        if (r.avplay.calls.some(call => call.startsWith("restore"))) { r.avplay.finishRestore(); await settle(r); }
        await settle(r);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(r.avplay.silentSubtitle, true, "AVPlay's own text stays hidden after restore");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #745 final review (Kody).
test("a subtitle switch adopted on a new stream leaves no local-draw state behind, so the next lost switch draws locally again (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // The first switch's answer is a plan on a new stream: adopt replaces the plan and reopens.
        r.server.next.push({ delivery: "original_http", url: session => `${r.h.fake.origin}/api/v2/stream/${session}/other`, subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        const opens = r.avplay.urls.length;
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        assert.equal(r.avplay.urls.length, opens + 1, "the replayed plan is adopted on a new stream");
        await playReplacement(r);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.equal(tracks(r).change.state, "idle");
        // A second switch whose answers are lost must draw locally and leave the controls free.
        const session = [...r.server.sessions.keys()].pop() ?? id;
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${session}/replan`);
        const texts = r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length;
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length, texts + 1, "AVPlay draws the second switch locally");
        const seeks = r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        r.controller.seekToSeconds(150);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeks + 1, "the controls are not left busy");
    } finally { r.controller.destroy(); }
});

// #745 review (Codex): a failed restore replaces the transport while a switch is drawn locally; adopting the reconnected plan clears that state.
test("a failed restore during an unresolved switch reconnects with no local-draw state left behind (#738)", async () => {
    const { r } = await lostSwitchRig();
    try {
        r.controller.suspend();
        await settle(r);
        r.controller.restore();
        await settle(r);
        r.avplay.finishRestore("PLAYER_ERROR_CONNECTION_FAILED");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused", `playing after the reconnect (${view.phase})`);
        assert.notEqual(tracks(r).change.state, "changing", "the old switch is not left in flight");
        // The next switch whose answers are lost must draw locally again.
        const session = [...r.server.sessions.keys()].pop() ?? "";
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(`/playback/${session}/replan`);
        const texts = r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length;
        const next = tracks(r).selectedSubtitleId === "file:42:subtitle:1" ? "file:42:subtitle:5" : "file:42:subtitle:1";
        r.controller.selectSubtitle(next);
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).length, texts + 1, "AVPlay draws the next lost switch locally");
        const seeks = r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        r.controller.seekToSeconds(150);
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("seekTo")).length, seeks + 1, "and the controls are free");
    } finally { r.controller.destroy(); }
});

test("a subtitle chosen during an unresolved switch survives a refusal that lands during a seek, and is sent once the seek settles (#738)", async () => {
    const { r, id } = await lostSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.seekToSeconds(120);
        await settle(r);
        r.controller.selectSubtitle("file:42:subtitle:1");
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4, "the replay is refused while the seek is out");
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 5, "the subtitle chosen meanwhile is sent after the seek");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    } finally { r.controller.destroy(); }
});

test("an AVPlay error during a local seek while a switch is unresolved recovers against the plan the server is on (#750)", async () => {
    const { r, id } = await lostSwitchRig();
    try {
        r.controller.seekToSeconds(120);
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        r.avplay.finishSeek();
        await settle(r);
        await settle(r);
        // The switch is resolved first, at once rather than after its backoff: its replay is answered with the committed plan.
        const operations = replans(r.h).map(body => body.operation);
        assert.deepEqual(operations, ["track_change", "track_change", "track_change", "track_change", "failure_recovery"]);
        // The server answers a stale identity with 409 stale_playback_plan, so the recovery reaching AVPlay shows it named the current plan.
        const recovery = replans(r.h).at(-1);
        assert.notEqual(recovery?.failed_plan_id, replans(r.h)[0]?.failed_plan_id, "not the plan the switch replaced");
        assert.equal(r.server.session(id).receipt, undefined, "the session is still live");
        const opens = r.avplay.urls.length;
        await playReplacement(r);
        assert.equal(r.avplay.urls.length, opens, "no reopen beyond the recovery's own");
        assert.equal(last(r.views).phase, "playing");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

// #784 review: a route failure during a slow switch waits for its answer, and recovers with that answer's plan.
test("an AVPlay error before a slow switch is answered recovers with the plan the answer brings (#750)", async () => {
    const { r, held } = await slowSwitchRig();
    try {
        const id = only([...r.server.sessions.keys()]);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        assert.deepEqual(replans(r.h).map(body => body.operation), ["track_change"], "the recovery waits for the switch's answer");
        held.release();
        await settle(r);
        await settle(r);
        const operations = replans(r.h).map(body => body.operation);
        assert.deepEqual(operations, ["track_change", "failure_recovery"]);
        assert.notEqual(replans(r.h)[1]?.failed_plan_id, replans(r.h)[0]?.failed_plan_id, "the recovery names the answer's plan, not the one it replaced");
        await playReplacement(r);
        assert.equal(last(r.views).phase, "playing");
        assert.equal(r.server.session(id).receipt, undefined);
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a wake after a route failure still waits out the server's replan_in_progress lease (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "replan_in_progress", "In progress"));
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(replans(r.h).length, 1);
        await r.h.clock.advance(2000);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await r.h.clock.advance(10000);
        await settle(r);
        assert.equal(replans(r.h).length, 1, "the wake skips the client's backoff, not the server's 15 s lease");
        await r.h.clock.advance(3000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h)[1]?.operation, "track_change", "the replay goes once the lease is out");
        assert.equal(replans(r.h)[2]?.operation, "failure_recovery");
    } finally { r.controller.destroy(); }
});

test("a route failure during a switch the server keeps holding ends in the retryable playback error at 30 s (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 40 }, () => problem(409, "replan_in_progress", "In progress")));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await r.h.clock.advance(29999);
        await settle(r);
        assert.equal(last(r.views).phase, "loading", "still waiting for the switch just before the deadline");
        await r.h.clock.advance(1);
        await settle(r);
        const view = last(r.views);
        assert.deepEqual(view.phase === "error" ? view.error : view.phase, { kind: "playback_failed" }, "the retryable error at 30 s");
        const sent = replans(r.h).length;
        await r.h.clock.advance(60000);
        await settle(r);
        assert.equal(replans(r.h).length, sent, "the replays stop");
    } finally { r.controller.destroy(); }
});

test("a Retry-After past the deadline shows the retryable error at 30 s without another replay (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "replan_in_progress", "In progress", { "Retry-After": "120" }));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await r.h.clock.advance(29999);
        await settle(r);
        assert.equal(last(r.views).phase, "loading");
        await r.h.clock.advance(1);
        await settle(r);
        const view = last(r.views);
        assert.deepEqual(view.phase === "error" ? view.error : view.phase, { kind: "playback_failed" });
        assert.equal(replans(r.h).length, 1, "no replay is sent past the deadline");
        await r.h.clock.advance(120000);
        await settle(r);
        assert.equal(replans(r.h).length, 1);
    } finally { r.controller.destroy(); }
});

test("a route failure while the switch's request is out wakes the next replay as soon as it comes back unanswered (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.h.fake.script(`/playback/${id}/replan`, problem(503, "service_unavailable", "Unavailable"));
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        // No clock advance: the failure that came while the request was out skips the client's 1 s backoff.
        assert.deepEqual(replans(r.h).map(body => body.operation), ["track_change", "track_change", "failure_recovery"]);
        await playReplacement(r);
        assert.equal(last(r.views).phase, "playing");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a switch answer that reopens the stream ends the route failure's deadline for later switches (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // The answer moves the stream, so it is adopted with a reopen rather than kept.
        r.server.next.push({ delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        const held = r.h.fake.hold(`/playback/${id}/replan`, true);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        held.release();
        await settle(r);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        assert.equal(last(r.views).phase, "playing");
        await r.h.clock.advance(31000);
        await settle(r);
        // A later switch whose first answer is lost must replay, not end on the old deadline.
        r.server.next.push({ delivery: "original_http", subtitle: 1, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.dropNextAnswer(`/playback/${id}/replan`);
        const before = replans(r.h).length;
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(replans(r.h).length, before + 1, "the later switch sends its replan");
        const view = last(r.views);
        assert.notEqual(view.phase, "error", JSON.stringify(view.phase === "error" ? view.error : view.phase));
        await r.h.clock.advance(1000);
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, before + 2, "the lost answer's request is sent again after the 1 s backoff");
        assert.equal(replans(r.h)[before + 1]?.replan_request_id, replans(r.h)[before]?.replan_request_id, "the same request, for the server to replay");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a stream adopted after a used wake resets it, so the next route failure skips the backoff again (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        // First failure: one 503 while the switch is out, so the wake is spent on the replay that brings a moved stream.
        r.server.next.push({ delivery: "original_http", subtitle: 5, url: session => `${r.h.fake.origin}/api/v2/stream/${session}?st=moved`, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.h.fake.script(`/playback/${id}/replan`, problem(503, "service_unavailable", "Unavailable"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await settle(r);
        if (r.avplay.calls.at(-1) === "prepareAsync") await playReplacement(r);
        assert.equal(last(r.views).phase, "playing", "the moved stream is adopted");
        // Second failure on the new stream: its first replay must again skip the backoff.
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 5 }, () => problem(503, "service_unavailable", "Unavailable")));
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        const sent = replans(r.h).length;
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, sent + 1, "the new failure's first replay goes at once");
    } finally { r.controller.destroy(); }
});

test("after a route failure only the first replay skips the backoff; later quick 503s are spaced by it (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 10 }, () => problem(503, "service_unavailable", "Unavailable")));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(replans(r.h).length, 1);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the route failure wakes one replay at once");
        await r.h.clock.advance(1999);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the next replay waits out the 2 s backoff");
        await r.h.clock.advance(1);
        await settle(r);
        assert.equal(replans(r.h).length, 3);
        await r.h.clock.advance(4999);
        await settle(r);
        assert.equal(replans(r.h).length, 3, "and the one after the 5 s backoff");
        await r.h.clock.advance(1);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
    } finally { r.controller.destroy(); }
});

test("a reconnect that replaces the transport is not ended by the old switch's deadline (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "replan_in_progress", "In progress", { "Retry-After": "120" }));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        // The connection then drops: the reconnect replaces the transport while the switch's replay still sleeps.
        const callsBefore = r.avplay.calls.length;
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await settle(r);
        const reconnectCalls = r.avplay.calls.slice(callsBefore);
        const openIndex = reconnectCalls.findIndex(call => call.startsWith("open "));
        const prepareIndex = reconnectCalls.indexOf("prepareAsync", openIndex + 1);
        assert.ok(openIndex !== -1 && prepareIndex > openIndex, `reconnect opens and prepares a replacement stream (${JSON.stringify(reconnectCalls)})`);
        await playReplacement(r);
        assert.equal(last(r.views).phase, "playing", "playback recovers before the old switch's deadline");
        await r.h.clock.advance(30000);
        await settle(r);
        const view = last(r.views);
        assert.notEqual(view.phase, "error", JSON.stringify(view.phase === "error" ? view.error : view.phase));
        assert.equal(view.phase, "playing", `playback stays playing past the old switch's 30 s deadline (${view.phase})`);
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a reconnect still awaiting its replacement plan is not ended by the old switch's deadline (#750)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "replan_in_progress", "In progress", { "Retry-After": "120" }), ...Array.from({ length: 5 }, () => problem(503, "service_unavailable", "Unavailable", { "Retry-After": "40" })));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        await settle(r);
        // Reconnect closes the old transport while its replacement replan is delayed past the old switch's 30 s deadline.
        r.avplay.listener?.onerror("PLAYER_ERROR_CONNECTION_FAILED");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        const sent = replans(r.h);
        assert.equal(sent.length, 2, "reconnect sends one replacement replan after the subtitle switch request");
        assert.notDeepEqual(sent[1], sent[0], "the replacement replan is not a replay of the subtitle switch");
        await r.h.clock.advance(29000);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the 503 Retry-After holds recovery through the old switch's 30 s deadline");
        const view = last(r.views);
        assert.notEqual(view.phase, "error", JSON.stringify(view.phase === "error" ? view.error : view.phase));
        assert.equal(view.phase === "loading" ? view.detail : view.phase, "reconnecting");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a route failure facing 100 quick 503s sends one woken replay, not a flood (#750, Codex repro)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, ...Array.from({ length: 100 }, () => problem(503, "service_unavailable", "Unavailable")));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        for (let i = 0; i < 20; i++) await settle(r);
        assert.equal(replans(r.h).length, 2, "the first send and the one woken replay; the rest wait for the clock");
    } finally { r.controller.destroy(); }
});

test("a replay refused during a held seek leaves the seek holding the controls, so a second seek waits (#738)", async () => {
    const { r, id } = await lostSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.seekToSeconds(120);
        await settle(r);
        await r.h.clock.advance(5000);
        await settle(r);
        assert.equal(replans(r.h).length, 4);
        const seeks = (): number => r.avplay.calls.filter(call => call.startsWith("seekTo")).length;
        const before = seeks();
        r.controller.seekToSeconds(200);
        await settle(r);
        assert.equal(seeks(), before, "the second seek waits for the first");
        r.avplay.finishSeek();
        await settle(r);
        assert.equal(seeks(), before + 1, "and goes once the first settles");
    } finally { r.controller.destroy(); }
});

test("while a lost embedded subtitle switch is unresolved, other track changes wait for its answer (#738)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        for (let i = 0; i < 3; i++) r.h.fake.dropNextAnswer(path);
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        await r.h.clock.advance(1000);
        await settle(r);
        await r.h.clock.advance(2000);
        await settle(r);
        assert.equal(replans(r.h).length, 3);
        r.controller.selectAudio("file:42:audio:1");
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(replans(r.h).length, 3, "nothing else is sent over a plan the server may have replaced");
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        await r.h.clock.advance(5000);
        await settle(r);
        await settle(r);
        const sent = replans(r.h);
        assert.equal(sent.length, 5, "the replay, then the subtitle chosen meanwhile");
        assert.equal(sent[4]?.failed_plan_id === sent[0]?.failed_plan_id, false, "sent with the adopted plan's identity");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1", "the later choice wins");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});
test("a refused audio change that carries the drawn embedded subtitle keeps the app's captions (#538)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.selectAudio("file:42:audio:1");
        await settle(r);
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false, "AVPlay does not take over the subtitle");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
        assert.equal(tracks(r).subtitleTools?.overlay, true, "Delay and Appearance stay");
        assert.equal(tracks(r).change.state, "failed", "the audio change fails as before");
        const view = last(r.views);
        assert.equal(view.phase === "playing" || view.phase === "paused" ? view.captions?.text : undefined, "Forced", "the app keeps drawing the subtitle");
    } finally { r.controller.destroy(); }
});

test("a refused embedded subtitle switch with no AVPlay row for it fails the change and keeps playing (#538)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.avplay.tracks = [];
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(tracks(r).change.state, "failed");
        assert.equal(r.avplay.state, "PLAYING");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1", "the subtitle that was showing stays chosen");
        assert.deepEqual(r.exits, []);
    } finally { r.controller.destroy(); }
});

test("a subtitle chosen while an embedded subtitle switch succeeds is applied after it (#538)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        const hold = r.h.fake.hold(path);
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        const change = tracks(r).change;
        assert.equal(change.state === "changing" && change.kind, "subtitle", "the screen can tell a subtitle switch is out");
        r.controller.selectSubtitle("file:42:subtitle:1");
        r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
        hold.release();
        await settle(r);
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the later choice is sent once the first settles");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1", "and it takes effect");
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false);
    } finally { r.controller.destroy(); }
});

test("switching back while a failing embedded subtitle replan is out sends a fresh replan afterwards (#538)", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        const path = `/playback/${id}/replan`;
        const hold = r.h.fake.hold(path);
        r.h.fake.script(path, problem(409, "conflict", "Conflict"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.selectSubtitle("file:42:subtitle:1");
        hold.release();
        await settle(r);
        assert.equal(replans(r.h).length, 2, "the switch back is not dropped");
        assert.equal((replans(r.h)[1]?.selected_tracks as { subtitle?: { id?: string } } | undefined)?.subtitle?.id, "file:42:subtitle:1");
    } finally { r.controller.destroy(); }
});

test("returning to the first embedded track on direct play loads its file again, not AVPlay's copy (#538)", async () => {
    const r = await rig();
    frenchInventory(r);
    const forced = { delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } } as const;
    r.server.next.push(forced);
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" }, { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        assert.equal(tracks(r).subtitleTools?.overlay, true);
        const opens = r.avplay.urls.length;
        r.server.next.push({ delivery: "original_http", subtitle: 5, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=french`, format: "vtt", timing_origin_seconds: 0 } });
        r.h.fake.script("/captions?token=french", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nBonjour" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.server.next.push(forced);
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(r.avplay.calls.some(call => call.startsWith("setSelectTrack TEXT")), false, "AVPlay draws neither track");
        assert.equal(r.avplay.urls.length, opens, "the open stream is kept");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
        assert.equal(tracks(r).subtitleTools?.overlay, true);
    } finally { r.controller.destroy(); }
});

// A switch that hands the subtitle to AVPlay must also unhide AVPlay's subtitles: selecting a TEXT track does not, so after
// Off (or a sidecar) silenced them, the chosen track stayed invisible on the S95C.
test("choosing a subtitle after Off on a rendition stream turns AVPlay's subtitles back on", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: "{\"track_num\":\"0\",\"track_lang\":\"eng\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
    ];
    try {
        r.server.next.push({ ...renditionPlan(1, "English Signs", 1), clearSubtitle: true });
        r.controller.selectSubtitle(undefined);
        await settle(r);
        assert.equal(r.avplay.silentSubtitle, true, "Off silenced AVPlay's own subtitles");
        const opens = r.avplay.urls.length;
        r.server.next.push(renditionPlan(1, "English Signs", 1));
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(r.avplay.urls.length, opens, "the track changes in place");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 2", "AVPlay draws the track");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSilentSubtitle")).at(-1), "setSilentSubtitle false");
        assert.equal(r.avplay.silentSubtitle, false, "and its subtitles show");
    } finally { r.controller.destroy(); }
});

test("a refused unhide keeps the subtitle AVPlay already switched to, with no replan", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: "{\"track_num\":\"0\",\"track_lang\":\"eng\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
    ];
    try {
        r.server.next.push({ ...renditionPlan(1, "English Signs", 1), clearSubtitle: true });
        r.controller.selectSubtitle(undefined);
        await settle(r);
        const silence = r.avplay.setSilentSubtitle.bind(r.avplay);
        r.avplay.setSilentSubtitle = (hidden: boolean): void => { if (!hidden) throw new Error("InvalidStateError"); silence(hidden); };
        const opens = r.avplay.urls.length;
        const before = replans(r.h).length;
        r.server.next.push(renditionPlan(1, "English Signs", 1));
        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 2");
        assert.equal(r.avplay.urls.length, opens, "no reopen");
        assert.equal(replans(r.h).length - before, 1, "only the choice's own report, no fallback replan for the stream");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    } finally { r.controller.destroy(); }
});

test("an embedded subtitle chosen from an Off plan on direct play loads its file, so Delay and Appearance show (#538)", async () => {
    const r = await rig();
    r.server.next.push({ delivery: "original_http", clearSubtitle: true });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    r.controller.selectSubtitle("file:42:subtitle:1");
    await settle(r);
    assert.equal(r.avplay.calls.includes("setSelectTrack TEXT 4"), false);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    assert.equal(tracks(r).subtitleTools?.overlay, true);
    r.controller.destroy();
});

for (const choice of ["off", "refused"] as const) {
    test(`sidecar captions follow a local ${choice} choice before the report settles`, async () => {
        const r = await rig();
        frenchInventory(r);
        r.h.fake.script("/captions?token=test", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSidecar" });
        r.h.fake.script("/captions?token=test", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSidecar" });
        const { decisionRendition: _rendition, ...plan } = renditionPlan(0, "Sidecar", 1);
        r.server.next.push({ ...plan, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=test`, format: "vtt", timing_origin_seconds: 0 } });
        const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
        const caption = (): string | undefined => {
            const view = last(r.views);
            assert.ok(view.phase === "playing" || view.phase === "paused");
            return view.captions?.text;
        };
        assert.equal(caption(), "Sidecar");
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ terminal: "subtitle_unavailable" });
        r.controller.selectSubtitle(choice === "off" ? undefined : "file:42:subtitle:5");
        await settle(r);
        if (choice === "off") assert.equal(caption(), "");
        held.release();
        await settle(r);
        assert.equal(caption(), "Sidecar");
        assert.equal(r.avplay.calls.includes("setSilentSubtitle true"), true);
        r.controller.destroy();
    });
}

test("a refused change that falls back to the plan's sidecar keeps Delay and Appearance: the app draws it again", async () => {
    const r = await rig();
    frenchInventory(r);
    r.h.fake.script("/captions?token=signs", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSigns" });
    r.h.fake.script("/captions?token=signs", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSigns" });
    const { decisionRendition: _rendition, ...plan } = renditionPlan(1, "English Signs", 1);
    r.server.next.push({ ...plan, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=signs`, format: "vtt", timing_origin_seconds: 0 } });
    try {
        const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        assert.equal(tracks(r).subtitleTools?.overlay, true);
        const held = r.h.fake.hold(`/playback/${id}/replan`);
        r.server.next.push({ terminal: "subtitle_unavailable" });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assert.equal(tracks(r).subtitleTools?.overlay, false, "AVPlay draws the French rendition");
        r.avplay.tracks = [];
        held.release();
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase === "playing" || view.phase === "paused");
        assert.equal(view.captions?.text, "Signs", "the restore fell back to the app-drawn sidecar");
        assert.equal(view.tracks.subtitleTools?.overlay, true);
    } finally { r.controller.destroy(); }
});

test("a kept HLS plan whose track AVPlay re-selects hides Delay and Appearance even though the plan has an artifact", async () => {
    const r = await rig();
    frenchInventory(r);
    for (let n = 0; n < 3; n++) r.h.fake.script("/captions?token=signs", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSigns" });
    const artifact = { url: `${r.h.fake.origin}/api/v2/captions?token=signs`, format: "vtt", timing_origin_seconds: 0 };
    const { decisionRendition: _signs, ...signs } = renditionPlan(1, "English Signs", 1);
    r.server.next.push({ ...signs, subtitleArtifact: artifact });
    try {
        const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        assert.equal(tracks(r).subtitleTools?.overlay, true);
        const report = r.h.fake.hold(`/playback/${id}/replan`);
        const { decisionRendition: _french, ...french } = renditionPlan(5, "French", 2);
        r.server.next.push({ ...french, subtitleArtifact: artifact });
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        r.controller.selectSubtitle("file:42:subtitle:0");
        await settle(r);
        const correction = r.h.fake.hold(`/playback/${id}/replan`);
        report.release();
        await settle(r);
        assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack TEXT")).at(-1), "setSelectTrack TEXT 3", "AVPlay draws the kept plan's French track");
        assert.equal(tracks(r).subtitleTools?.overlay, false);
        correction.release();
    } finally { r.controller.destroy(); }
});

test("published rendition order wins over incomplete language metadata", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) },
        { index: 3, type: "TEXT", extra_info: "{}" },
    ];
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(r.avplay.calls.filter(call => call.startsWith("setSelectTrack")).at(-1), "setSelectTrack TEXT 3");
    r.controller.destroy();
});

test("report recovery preserves the latest queued subtitle across plan adoption", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const path = `/playback/${id}/replan`;
    for (let index = 0; index < 3; index++) r.h.fake.dropNextAnswer(path);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    for (const milliseconds of [1000, 2000, 1000]) {
        await r.h.clock.advance(milliseconds);
        await settle(r);
    }
    await playReplacement(r);
    assert.deepEqual(replans(r.h).at(-1)?.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:0" } });
    r.controller.destroy();
});

test("hidden replacement preparation replays the latest queued subtitle", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ ...renditionPlan(5, "French", 2), url: () => "/api/v2/replacement" });
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    held.release();
    await settle(r);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await settle(r);
    r.controller.restore();
    await settle(r);
    assert.equal(replans(r.h).length, 2);
    assert.deepEqual(replans(r.h)[1]?.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:0" } });
    r.controller.destroy();
});

test("hidden preparation aligns the selected subtitle on restore", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.play({ ...MOVIE, startSeconds: 0 });
    await settle(r);
    r.controller.suspend();
    r.avplay.finishPrepare();
    await settle(r);
    r.controller.restore();
    await settle(r);
    assert.equal(last(r.views).phase, "playing");
    assert.equal(r.avplay.calls.includes("setSelectTrack TEXT 3"), true);
    r.controller.destroy();
});

test("a refused rendition report preserves the newer queued sidecar choice", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push({ terminal: "subtitle_unavailable" });
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    held.release();
    await settle(r);
    assert.equal(replans(r.h).length, 2);
    r.controller.destroy();
});

test("start and replans advertise embedded subtitles but no HLS subtitle rendition feature, even when the server offers all of them", async () => {
    const r = await rig();
    r.server.extraCapabilityFeatures.push("hls_subtitle_renditions_v1", "hls_remux_subtitle_renditions_v1", "hls_subtitle_renditions_all_v1");
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const startFeatures = only(requests(r.h, "/playback/start")).body?.client_features;
    r.controller.selectAudio("file:42:audio:1");
    await settle(r);
    const replanFeatures = only(replans(r.h)).client_features;
    for (const features of [startFeatures, replanFeatures]) {
        assert.ok(Array.isArray(features));
        for (const token of ["playback_plan_v3", "embedded_subtitles_v1"]) {
            assert.equal(features.includes(token), true, token);
        }
        for (const token of ["hls_subtitle_renditions_v1", "hls_remux_subtitle_renditions_v1", "hls_subtitle_renditions_all_v1"]) {
            assert.equal(features.includes(token), false, token);
        }
    }
    r.controller.destroy();
});

test("a listed HLS subtitle rendition switches in place and a same-stream answer does not reopen", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 0, type: "VIDEO", extra_info: "{\"fourCC\":\"H264\",\"Width\":\"1920\",\"Height\":\"1080\",\"Bit_rate\":\"477000\"}" },
        { index: 2, type: "TEXT", extra_info: "{\"track_num\":\"0\",\"track_lang\":\"eng\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
        { index: 3, type: "TEXT", extra_info: "{\"track_num\":\"1\",\"track_lang\":\"fra\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
    ];
    const opens = r.avplay.urls.length;
    const closes = r.avplay.calls.filter((call) => call === "close").length;
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(r.avplay.urls.length, opens, "AVPlay keeps the open stream");
    assert.equal(r.avplay.calls.includes("setSelectTrack TEXT 3"), true);
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(last(r.views).phase, "playing");
    const body = only(replans(r.h));
    assert.equal(body.operation, "track_change");
    assert.equal("failure" in body, false);
    assert.deepEqual(body.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:5" } });
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
    r.controller.destroy();
});

test("Off on a rendition stream hides subtitles without restarting", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: "{\"track_num\":\"0\",\"track_lang\":\"eng\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
    ];
    const opens = r.avplay.urls.length;
    r.server.next.push({ ...renditionPlan(1, "English Signs", 1), clearSubtitle: true });
    r.controller.selectSubtitle(undefined);
    await settle(r);
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.calls.includes("setSilentSubtitle true"), true);
    assert.equal(tracks(r).selectedSubtitleId, undefined);
    assert.equal(tracks(r).subtitleMode, "off");
    const body = only(replans(r.h));
    assert.equal(Object.hasOwn(body.selected_tracks ?? {}, "subtitle"), false);
    r.controller.destroy();
});

test("pause remains available while a subtitle report is pending", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.setPaused(true);
    assert.equal(r.avplay.state, "PAUSED");
    r.controller.setPaused(false);
    assert.equal(r.avplay.state, "PLAYING");
    held.release();
    await settle(r);
    r.controller.destroy();
});

test("an unlisted HLS subtitle requires a replan even with matching language", async () => {
    const r = await rig();
    frenchInventory(r);
    const file = r.server.file("42");
    r.server.files.set("42", { ...file, inventory: file.inventory.map(row => row.combined_index === 5 ? { ...row, language: "eng" } : row) });
    r.server.next.push({ ...renditionPlan(1, "English Signs", 1), hlsRenditions: RENDITIONS.slice(0, 1) });
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 2, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    r.controller.destroy();
});

test("a non-local subtitle pick waits for a pending rendition report", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    held.release();
    await settle(r);
    assert.equal(replans(r.h).length, 2);
    assert.deepEqual(replans(r.h)[1]?.selected_tracks, { audio: { id: "file:42:audio:0", index: 0 }, subtitle: { id: "file:42:subtitle:0" } });
    r.controller.destroy();
});

test("ambiguous original embedded subtitles replan with native selection disabled", async () => {
    const r = await rig();
    r.avplay.tracks = [2, 3].map(index => ({ index, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }));
    r.server.next.push({ subtitle: 1, hlsRenditions: [], timeline: STREAM_TIMELINE }, { subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=fixture`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=fixture", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nFallback" });
    r.controller.play({ ...MOVIE, startSeconds: 0 });
    await settle(r);
    r.avplay.finishPrepare();
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    const context = replans(r.h)[0]?.client_playback_context as { deliveries: { original_http: { subtitles: { embedded_text: boolean } } } };
    assert.equal(context.deliveries.original_http.subtitles.embedded_text, false);
    await playReplacement(r);
    r.avplay.tick(1000);
    const view = last(r.views);
    assert.ok(view.phase === "playing");
    assert.equal(view.captions?.text, "Fallback");
    assert.equal(replans(r.h).length, 1);
    r.controller.destroy();
});

test("an HLS subtitle alignment failure is explicit instead of claiming a selected track", async () => {
    const r = await rig();
    frenchInventory(r);
    r.avplay.tracks = [];
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    r.controller.play({ ...MOVIE, startSeconds: 0 });
    await settle(r);
    r.avplay.finishPrepare();
    await settle(r);
    assert.equal(last(r.views).phase, "error");
    assert.equal(replans(r.h).length, 0);
    r.controller.destroy();
});

for (const refusal of ["terminal", "validation"] as const) {
    test(`an ambiguous native subtitle fallback ends loading on ${refusal} refusal`, async () => {
        const r = await rig();
        r.avplay.tracks = [2, 3].map(index => ({ index, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }));
        r.server.next.push({ subtitle: 1, hlsRenditions: [], timeline: STREAM_TIMELINE });
        r.controller.play({ ...MOVIE, startSeconds: 0 });
        await settle(r);
        const id = only([...r.server.sessions.keys()]);
        if (refusal === "terminal") r.server.next.push({ terminal: "subtitle_unavailable" });
        else r.h.fake.script(`/playback/${id}/replan`, problem(422, "validation_failed", "Unavailable subtitle"));
        r.avplay.finishPrepare();
        await settle(r);
        assert.equal(last(r.views).phase, "error");
        r.controller.destroy();
    });
}

test("reselecting the shown rendition cancels a queued non-local subtitle", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    r.controller.selectSubtitle("file:42:subtitle:5");
    held.release();
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
    r.controller.destroy();
});

test("a queued rendition that could not be applied reopens the confirmed stream", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2), renditionPlan(1, "English Signs", 1));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.avplay.tracks = [];
    r.controller.selectSubtitle("file:42:subtitle:1");
    held.release();
    await settle(r);
    assert.equal(r.avplay.urls.length, 2);
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    await playReplacement(r);
    assert.equal(replans(r.h).length, 2);
    r.controller.destroy();
});

test("a refused queued sidecar restores the confirmed rendition after an intermediate Off", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2), { terminal: "subtitle_unavailable" });
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle(undefined);
    r.controller.selectSubtitle("file:42:subtitle:0");
    held.release();
    await settle(r);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
    assert.deepEqual(r.avplay.calls.slice(-2), ["setSelectTrack TEXT 3", "setSilentSubtitle false"], "AVPlay draws the confirmed rendition again, shown");
    r.controller.destroy();
});

test("a failed reselect of the reported rendition reopens instead of retaining muted subtitles", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [{ index: 3, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.server.next.push(renditionPlan(5, "French", 2));
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle(undefined);
    r.avplay.tracks = [];
    r.controller.selectSubtitle("file:42:subtitle:5");
    held.release();
    await settle(r);
    assert.equal(r.avplay.urls.length, 2);
    assert.equal(replans(r.h).length, 1);
    r.controller.destroy();
});

test("a confirmed rendition becomes the rollback choice for a refused queued Off", async () => {
    const r = await rig();
    frenchInventory(r);
    r.server.next.push(renditionPlan(1, "English Signs", 1));
    const id = await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 2, type: "TEXT", extra_info: JSON.stringify({ track_num: "0", track_lang: "eng", subtitle_type: "0", fourCC: "TTML" }) },
        { index: 3, type: "TEXT", extra_info: JSON.stringify({ track_num: "1", track_lang: "fra", subtitle_type: "0", fourCC: "TTML" }) },
    ];
    r.server.next.push(renditionPlan(5, "French", 2), { terminal: "subtitle_unavailable" });
    const held = r.h.fake.hold(`/playback/${id}/replan`);
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    r.controller.selectSubtitle(undefined);
    held.release();
    await settle(r);
    assert.equal(replans(r.h).length, 2);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:5");
    assert.deepEqual(r.avplay.calls.slice(-2), ["setSelectTrack TEXT 3", "setSilentSubtitle false"], "AVPlay draws the confirmed rendition again, shown");
    r.controller.destroy();
});

test("an original-file embedded text switch clears sidecar captions", async () => {
    const r = await rig();
    r.server.next.push({ timeline: STREAM_TIMELINE, subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=fixture`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=fixture", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nSidecar" });
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tick(1000);
    const before = last(r.views);
    assert.ok(before.phase === "playing");
    assert.equal(before.captions?.text, "Sidecar");
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_num: "0", track_lang: "eng", subtitle_type: "0", fourCC: "TTML" }) }];
    r.controller.selectSubtitle("file:42:subtitle:1");
    const after = last(r.views);
    assert.ok(after.phase === "playing");
    assert.equal(after.captions?.text ?? "", "");
    assert.equal(replans(r.h).length, 0);
    r.controller.destroy();
});

test("an original-file embedded text track is loaded as a file through one replan that keeps the open stream (#538)", async () => {
    const r = await rig();
    r.server.next.push({ timeline: STREAM_TIMELINE });
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.avplay.tracks = [
        { index: 4, type: "TEXT", extra_info: "{\"track_num\":\"0\",\"track_lang\":\"eng\",\"subtitle_type\":\"0\",\"fourCC\":\"TTML\"}" },
    ];
    r.server.next.push({ timeline: STREAM_TIMELINE, subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=forced`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=forced", { status: 200, text: "WEBVTT\n\n00:00.000 --> 00:30.000\nForced" });
    const calls = r.avplay.calls.length;
    r.controller.selectSubtitle("file:42:subtitle:1");
    await settle(r);
    assert.equal(r.avplay.calls.slice(calls).some(call => call.startsWith("open") || call.startsWith("setSelectTrack TEXT")), false, "no reopen and no AVPlay text");
    assert.equal(replans(r.h).length, 1);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    assert.equal(last(r.views).phase, "playing");
    r.controller.destroy();
});

/** A converted embedded SRT, as the server writes it: hours, cue id, settings, tags, and an inline timestamp. */
const EMBEDDED_SRT_VTT = [
    "\uFEFFWEBVTT",
    "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0",
    "",
    "NOTE converted embedded SRT",
    "",
    "21",
    "00:14:16.400 --> 00:14:19.800 line:90% align:middle",
    "<b>Good morning.</b>",
    "<00:14:17.200>from the east",
    "",
].join("\n");

const EMBEDDED_SDH_VTT = [
    "WEBVTT",
    "",
    "21",
    "00:14:16.400 --> 00:14:19.800",
    "Hearing impaired.",
    "",
].join("\n");

const EMBEDDED_SIGN = { text: "Good morning.\nfrom the east", placement: { alignment: 2, position: { x: 0.5, y: 0.9 } } };

function embeddedEnglishSrts(r: Rig): void {
    const file = r.server.file("42");
    const embedded = file.inventory[1];
    assert.ok(embedded !== undefined);
    r.server.files.set("42", {
        ...file,
        inventory: [
            ...file.inventory,
            { ...embedded, track_id: "file:42:subtitle:5", combined_index: 5, codec: "subrip", language: "eng", label: "English", forced: false, hearing_impaired: false },
            { ...embedded, track_id: "file:42:subtitle:6", combined_index: 6, codec: "subrip", language: "eng", label: "English", forced: false, hearing_impaired: true },
        ],
    });
}

function openStreamPath(url: string): string {
    const opened = new URL(url);
    opened.searchParams.delete("token");
    return `${opened.pathname}${opened.search}`;
}

test("a direct-play sidecar at the resume seek shows its cue text before the next clock tick", async () => {
    const r = await rig();
    embeddedEnglishSrts(r);
    r.h.fake.script("/captions?token=resume", { status: 200, text: EMBEDDED_SRT_VTT });
    r.server.next.push({
        subtitle: 5,
        subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=resume`, format: "vtt", timing_origin_seconds: 0 },
        // The file plan begins at 0. player_start is the resume. Cue times are absolute source time.
        timeline: {
            source_start_seconds: 0,
            stream_origin_seconds: 0,
            player_start_seconds: 857.2,
            timeline_offset_seconds: 0,
            can_seek_anywhere: true,
            seek_restoration: "player_position",
        },
    });
    await playMovie(r, { ...MOVIE, startSeconds: 857.2 });
    const view = last(r.views);
    assert.equal(view.phase, "playing");
    assert.equal(r.avplay.positionMs, 857200);
    assert.equal(r.avplay.state, "PLAYING");
    if (view.phase === "playing") {
        assert.deepEqual(view.captions?.positioned, [EMBEDDED_SIGN]);
        assert.equal(view.captions?.text, "");
    }
    r.controller.destroy();
});

for (const answer of ["slow", "silent"] as const) test(`an embedded-track extract that is ${answer === "slow" ? "slow to start still draws its cues" : "silent for a minute says it could not load"}`, async () => {
    const r = await rig();
    embeddedEnglishSrts(r);
    // A large remux: the server demuxes for tens of seconds before the extract answers.
    const extract = r.h.fake.hold("/captions?token=extract");
    r.h.fake.script("/captions?token=extract", { status: 200, text: EMBEDDED_SRT_VTT });
    r.server.next.push({
        subtitle: 5,
        subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=extract`, format: "vtt", timing_origin_seconds: 0 },
        timeline: { source_start_seconds: 0, stream_origin_seconds: 0, player_start_seconds: 857.2, timeline_offset_seconds: 0, can_seek_anywhere: true, seek_restoration: "player_position" },
    });
    await playMovie(r, { ...MOVIE, startSeconds: 857.2 });
    const status = (): string | undefined => { const view = last(r.views); return view.phase === "playing" || view.phase === "paused" ? view.captions?.status : undefined; };
    assert.equal(status(), "loading");
    if (answer === "slow") {
        await r.h.clock.advance(40000);
        assert.equal(status(), "loading", "past the old 15 s cap the extract is still awaited");
        extract.release();
        await settle(r);
        assert.equal(status(), "ready");
    } else {
        await r.h.clock.advance(59999);
        assert.equal(status(), "loading");
        await r.h.clock.advance(1);
        await settle(r);
        assert.equal(status(), "failed");
        const view = last(r.views);
        assert.ok(view.phase === "playing" && view.tracks?.notices.includes("Subtitle data couldn’t be loaded. Turn subtitles off and on to retry."));
    }
    r.controller.destroy();
});

test("an embedded SRT sidecar on the same direct-play URL switches without reopening and shows the cue", async () => {
    const r = await rig();
    embeddedEnglishSrts(r);
    // Samsung does not list these SRT rows as TEXT tracks, so setSelectTrack cannot take them.
    r.avplay.tracks = [];
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    r.controller.seekToSeconds(857.2);
    r.avplay.finishSeek();
    await settle(r);
    assert.equal(r.avplay.positionMs, 857200);
    assert.equal(r.avplay.state, "PLAYING");
    const streamUrl = openStreamPath(only(r.avplay.urls));
    const opens = r.avplay.urls.length;
    const closes = r.avplay.calls.filter((call) => call === "close").length;
    r.h.fake.script("/captions?token=en", { status: 200, text: EMBEDDED_SRT_VTT });
    r.h.fake.script("/captions?token=sdh", { status: 200, text: EMBEDDED_SDH_VTT });
    const artifact = (token: string) => ({ url: `${r.h.fake.origin}/api/v2/captions?token=${token}`, format: "vtt", timing_origin_seconds: 0 });
    r.server.next.push(
        { url: () => streamUrl, subtitle: 5, subtitleArtifact: artifact("en") },
        { url: () => streamUrl, subtitle: 6, subtitleArtifact: artifact("sdh") },
        { url: () => streamUrl, clearSubtitle: true },
    );
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(only(replans(r.h)).operation, "track_change");
    assert.equal(r.avplay.urls.length, opens, "the picture stays on the open stream");
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(r.avplay.state, "PLAYING");
    assert.equal(r.avplay.positionMs, 857200);
    let view = last(r.views);
    assert.equal(view.phase, "playing");
    if (view.phase === "playing") assert.deepEqual(view.captions?.positioned, [EMBEDDED_SIGN]);
    r.controller.selectSubtitle("file:42:subtitle:6");
    await settle(r);
    assert.equal(replans(r.h).length, 2);
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(r.avplay.state, "PLAYING");
    view = last(r.views);
    assert.equal(view.phase, "playing");
    if (view.phase === "playing") {
        assert.equal(view.captions?.text, "Hearing impaired.");
        assert.equal(view.captions?.positioned, undefined);
    }
    r.controller.selectSubtitle(undefined);
    await settle(r);
    assert.equal(replans(r.h).length, 3);
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(r.avplay.state, "PLAYING");
    view = last(r.views);
    assert.equal(view.phase, "playing");
    if (view.phase === "playing") assert.equal(view.captions?.text ?? "", "");
    r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
    assert.equal(r.controller.incidentTrace()?.first?.stage, "playing");
    r.controller.destroy();
});

test("a subtitle replan that only renews the stream token keeps the open picture", async () => {
    const r = await rig();
    embeddedEnglishSrts(r);
    r.avplay.tracks = [];
    await playMovie(r);
    const opens = r.avplay.urls.length;
    const closes = r.avplay.calls.filter((call) => call === "close").length;
    const opened = new URL(only(r.avplay.urls));
    r.h.fake.script("/captions?token=en", { status: 200, text: EMBEDDED_SRT_VTT });
    r.server.next.push({
        url: () => `${opened.pathname}?st=renewed`,
        subtitle: 5,
        subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=en`, format: "vtt", timing_origin_seconds: 0 },
    });
    r.controller.selectSubtitle("file:42:subtitle:5");
    await settle(r);
    assert.equal(replans(r.h).length, 1);
    assert.equal(only(replans(r.h)).operation, "track_change");
    assert.equal(r.avplay.urls.length, opens);
    assert.equal(r.avplay.calls.filter((call) => call === "close").length, closes);
    assert.equal(r.avplay.state, "PLAYING");
    r.controller.destroy();
});

test("a subtitle replan that changes the stream URL still reopens", async () => {
    const r = await rig();
    embeddedEnglishSrts(r);
    r.avplay.tracks = [];
    await playMovie(r, { ...MOVIE, startSeconds: 0 });
    const opens = r.avplay.urls.length;
    r.h.fake.script("/captions?token=burn", { status: 200, text: EMBEDDED_SDH_VTT });
    r.server.next.push({
        url: () => "/api/v2/stream/replacement?st=new",
        delivery: "server_transcode_hls",
        protocol: "hls",
        subtitle: 6,
        subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=burn`, format: "vtt", timing_origin_seconds: 0 },
    });
    r.controller.selectSubtitle("file:42:subtitle:6");
    await settle(r);
    assert.equal(r.avplay.urls.length, opens + 1);
    assert.equal(r.avplay.state, "IDLE");
    r.controller.destroy();
});

function withUnplayable(r: Rig, ordinal: number): void {
    const file = r.server.file("42");
    r.server.files.set("42", { ...file, inventory: file.inventory.map((entry, index) => index === ordinal ? { ...entry, unplayable: true } : entry) });
}

test("Auto with no subtitle language skips a default track the plan flags unplayable and takes the forced one", async () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const catalog = catalogTracks(decision.plan.subtitle.inventory).map((track, index) => index === 2 ? { ...track, isDefault: true as const } : track);
    const r = await rig();
    withUnplayable(r, 2);
    scriptWatch(r, { effective_subtitle_mode: "auto", effective_show_forced_subtitles: true });
    try {
        await playMovie(r, { ...MOVIE, subtitleTracks: catalog });
        assert.equal(replans(r.h).some(body => (body.selected_tracks as { subtitle?: { id?: string } } | undefined)?.subtitle?.id === "file:42:subtitle:2"), false, "no replan names the unplayable track");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    } finally { r.controller.destroy(); }
});

test("Auto with no subtitle language keeps the plan's selection when the server plays another version", async () => {
    const decision = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(decision.outcome, "playable");
    if (decision.outcome !== "playable") return;
    const catalog = catalogTracks(decision.plan.subtitle.inventory).map((track, index) => index === 2 ? { ...track, isDefault: true as const } : track);
    const r = await rig();
    r.server.next.push({ effectiveFileId: "43" });
    r.h.fake.script("/watch/movie-1?file_id=43", { status: 200, body: { content_id: "movie-1", versions: [{ file_id: "43", audio_tracks: r.server.files.get("43")?.audio }], effective_subtitle_mode: "auto", effective_show_forced_subtitles: true } });
    try {
        await playMovie(r, { ...MOVIE, subtitleTracks: catalog });
        assert.equal([...r.server.sessions.values()][0]?.effectiveFileId, "43");
        assert.equal(replans(r.h).length, 0, "the requested file's default flag says nothing about the version that plays");
        assert.equal(tracks(r).selectedSubtitleId, undefined);
    } finally { r.controller.destroy(); }
});

test("the plan decoder reads the unplayable flag and treats an absent one as playable", () => {
    const base = fixture("playback_start_opaque_ids");
    const plan: Record<string, unknown> = { ...(base.playback_plan as Record<string, unknown>) };
    const subtitle = plan.subtitle as { inventory: Record<string, unknown>[] };
    const decode = (flag: unknown) => {
        const inventory = subtitle.inventory.map((entry, index) => index === 3 ? { ...entry, ...(flag === undefined ? {} : { unplayable: flag }) } : entry);
        const decision = decodePlaybackDecision({ ...base, playback_plan: { ...plan, subtitle: { ...subtitle, inventory } } });
        assert.ok(decision.outcome === "playable");
        return decision.plan.subtitle.inventory.map(entry => entry.unplayable);
    };
    assert.deepEqual(decode(true), [undefined, undefined, undefined, true, undefined]);
    assert.deepEqual(decode(false), [undefined, undefined, undefined, false, undefined]);
    assert.deepEqual(decode(undefined), [undefined, undefined, undefined, undefined, undefined]);
    assert.throws(() => decode("yes"));
});

test("a track the plan flags unplayable is listed as unavailable and Select never sends it", async () => {
    const r = await rig();
    withUnplayable(r, 2);
    await playMovie(r);
    const view = tracks(r);
    assert.deepEqual(view.subtitles.map(choice => choice.unavailable === true), [false, false, false, true, false]);
    assert.match(view.subtitles[3]?.detail ?? "", /Unsupported format/);
    assert.doesNotMatch(view.subtitles[1]?.detail ?? "", /Unsupported format/);

    const before = replans(r.h).length;
    r.controller.selectSubtitle("file:42:subtitle:2");
    await settle(r);
    assert.equal(replans(r.h).length, before, "no track_change reaches the server");
    assert.equal(tracks(r).selectedSubtitleId, undefined);
    assert.deepEqual(tracks(r).notices, []);
    r.controller.destroy();
});

test("playable choices and Off stay usable beside an unplayable track", async () => {
    const r = await rig();
    withUnplayable(r, 2);
    r.server.next.push({ subtitle: 1 });
    await playMovie(r);
    assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");
    r.controller.selectSubtitle(undefined);
    await settle(r);
    assert.equal(only(replans(r.h)).operation, "track_change");
    r.controller.destroy();
});

test("Details subtitle intent naming an unplayable track starts with subtitles off instead of failing", async () => {
    const r = await rig();
    withUnplayable(r, 1);
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.ok(plan.outcome === "playable");
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } } };
    try {
        r.controller.play(request);
        await settle(r);
        r.avplay.finishPrepare();
        await settle(r);
        const view = last(r.views);
        assert.ok(view.phase !== "error", "playback is not ended");
        assert.equal(r.avplay.calls.filter(call => call.startsWith("open")).length, 1);
        assert.equal(replans(r.h).some(body => "subtitle" in (body.selected_tracks as object)), false, "no replan names the unplayable track");
    } finally { r.controller.destroy(); }
});

test("a saved subtitle preference naming an unplayable track falls back to the next playable pick; an explicit pick starts Off", async () => {
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.ok(plan.outcome === "playable");
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const signature = { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired };
    for (const saved of [true, false]) {
        const r = await rig();
        withUnplayable(r, 1);
        r.h.fake.script("/watch/movie-1?file_id=42", { status: 200, body: { content_id: "movie-1", versions: [{ file_id: "42", audio_tracks: r.server.files.get("42")?.audio }], effective_subtitle_mode: "always", effective_subtitle_language: "eng", effective_show_forced_subtitles: false, effective_subtitle_track_signature: { source: "embedded", language: "eng", codec: "ass", label: "English (Signs)", forced: true, hearing_impaired: false } } });
        if (saved) {
            r.server.next.push({}, { subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
            r.h.fake.script("/captions?token=synthetic", { status: 200, text: "WEBVTT\n\n00:12.000 --> 00:14.000\nEnglish" });
        }
        try {
            r.controller.play({ ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track", signature, ...(saved ? { saved: true as const } : {}) } });
            await settle(r);
            const view = last(r.views);
            assert.ok(view.phase !== "error", "playback is not ended");
            const chosen = replans(r.h).flatMap(body => "subtitle" in (body.selected_tracks as object) ? [(body.selected_tracks as { subtitle: { id: string } }).subtitle.id] : []);
            assert.deepEqual(chosen, saved ? ["file:42:subtitle:0"] : [], saved ? "the next playable English row" : "an explicit pick plays on with subtitles off");
        } finally { r.controller.destroy(); }
    }
});

test("a saved subtitle that cannot play still starts when the preferences cannot be read", async () => {
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.ok(plan.outcome === "playable");
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    const r = await rig();
    withUnplayable(r, 1);
    r.h.fake.script("/watch/movie-1?file_id=42", problem(404, "not_found", "Unavailable"));
    const signature = { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired };
    try {
        r.controller.play({ ...MOVIE, subtitle: { kind: "track", signature, saved: true } });
        await settle(r);
        assert.notEqual(last(r.views).phase, "error", JSON.stringify(last(r.views)));
        assert.equal(r.avplay.urls.length, 1);
        assert.equal(replans(r.h).some(body => "subtitle" in (body.selected_tracks as object)), false);
    } finally { r.controller.destroy(); }
});

test("a downloaded subtitle the plan flags unplayable is reported as saved but not turned on", async () => {
    for (const listedUpFront of [false, true]) {
        const r = await rig();
        const file = r.server.files.get("42");
        assert.ok(file);
        const last4 = file.inventory.length - 1;
        const flagged = (inventory: typeof file.inventory) => inventory.map((entry, index) => index === last4 ? { ...entry, sync_key: "stored-7", unplayable: true } : entry);
        if (listedUpFront) r.server.files.set("42", { ...file, inventory: flagged(file.inventory) });
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        r.h.fake.script("/subtitles/providers/status", { status: 200, body: { schema_version: 1, enabled: true, providers: ["opensubtitles"], revision: "r", state: "available", allowed: true } });
        r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }] } } } });
        r.h.fake.script("/subtitles/search", { status: 200, body: { results: [{ id: "opaque-result", provider: "opensubtitles", language: "en", release_name: "Example.Release", format: "srt", score: 82, downloads: 12, hearing_impaired: true }], warnings: [] } });
        r.h.fake.script("/subtitles/download", { status: 200, body: { subtitle: { id: "7", media_file_id: "42", provider: "opensubtitles", language: "en", format: "srt", release_name: "Example.Release", score: 82, hearing_impaired: true, created_at: "2026-01-02T03:04:05.678Z" } } });
        r.controller.subtitleTool({ kind: "search-open" });
        await settle(r);
        r.controller.subtitleTool({ kind: "search-language", code: "en" });
        await settle(r);
        if (!listedUpFront) r.server.files.set("42", { ...file, inventory: flagged(file.inventory) });
        r.controller.subtitleTool({ kind: "search-download", key: "opensubtitles:opaque-result" });
        for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
        const shown = tracks(r);
        assert.equal(shown.selectedSubtitleId, undefined, "the unplayable row is not turned on");
        assert.match(shown.subtitleTools?.search.message ?? "", /saved but couldn't be turned on/i);
        r.controller.destroy();
    }
});

test("an AI result whose stored track is unplayable is marked unavailable", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "fr" }] } } } });
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "completed", result_subtitle_id: "opaque-result" } } });
    const file = r.server.file("42");
    r.server.files.set("42", { ...file, inventory: file.inventory.map((entry, index) => index === 4 ? { ...entry, sync_key: "stored-opaque-result", unplayable: true } : entry) });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.startSubtitleAI("en");
    await r.h.clock.advance(0);
    const result = tracks(r).ai?.results[0];
    assert.equal(result?.id, "opaque-result");
    assert.equal(result?.unavailable, true);
    const before = replans(r.h).length;
    r.controller.selectAIResult("opaque-result");
    await settle(r);
    assert.equal(replans(r.h).length, before, "Select does not reach the server");
    r.controller.destroy();
});

test("a pending AI result the refreshed plan flags unplayable is reported as saved but not turned on", async () => {
    const r = await rig();
    r.h.fake.script("/subtitles/ai/status", { status: 200, body: { state: "available", allowed: true, enabled: false, transcribe_enabled: true } });
    r.h.fake.script("/subtitles/ai/quota", ...Array.from({ length: 3 }, () => ({ status: 200, body: { limited: true, remaining: 2, period: "month" } })));
    r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "fr" }] } } } });
    r.h.fake.script("/subtitles/ai/translate", { status: 202, body: { job: { id: "opaque-job", media_file_id: "42", kind: "transcribe", source_index: 0, target_language: "", status: "completed", result_subtitle_id: "opaque-result" } } });
    await playMovie(r);
    await r.h.clock.advance(0);
    r.controller.startSubtitleAI("en");
    await r.h.clock.advance(0);
    assert.equal(tracks(r).ai?.results[0]?.id, "opaque-result");
    const file = r.server.file("42");
    const embedded = file.inventory[1];
    assert.ok(embedded !== undefined);
    r.server.files.set("42", { ...file, inventory: [...file.inventory, { ...embedded, track_id: "file:42:subtitle:5", combined_index: 5, sync_key: "stored-opaque-result", unplayable: true }] });
    r.controller.selectAIResult("opaque-result");
    for (let step = 0; step < 8; step++) await r.h.clock.advance(0);
    const shown = tracks(r);
    assert.equal(shown.selectedSubtitleId, undefined, "the unplayable row is not turned on");
    assert.match(shown.ai?.message ?? "", /saved but couldn't be turned on/i);
    r.controller.destroy();
});

test("a pre-play sidecar choice draws mm:ss WebVTT cues with italic tags and reports its load state", async () => {
    const r = await rig();
    const plan = decodePlaybackDecision(fixture("playback_start_opaque_ids"));
    assert.equal(plan.outcome, "playable");
    if (plan.outcome !== "playable") return;
    const track = plan.plan.subtitle.inventory[1];
    assert.ok(track);
    r.server.next.push({ subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/stream/s1/subtitles/0.vtt`, format: "vtt", timing_origin_seconds: 0 } });
    const mediaToken = await r.h.core.session.mediaToken();
    r.h.fake.script(`/stream/s1/subtitles/0.vtt?token=${mediaToken}`, { status: 200, text: "WEBVTT\n\n01:06.750 --> 01:09.249\n<i>First</i>\n\n05:03.700 --> 05:04.700\n<i>Second</i>\nline" });
    const request = { ...MOVIE, audioTrackId: "file:42:audio:1", subtitle: { kind: "track" as const, signature: { source: track.source, language: track.language, codec: track.codec, label: track.label, forced: track.forced, hearingImpaired: track.hearingImpaired } }, subtitleTracks: catalogTracks(plan.plan.subtitle.inventory) };
    try {
        await playMovie(r, request);
        r.avplay.tick(304300);
        const view = r.views[r.views.length - 1];
        assert.ok(view?.phase === "playing");
        assert.equal(view.captions?.text, "Second\nline", JSON.stringify(view.tracks.notices));
        assert.deepEqual({ status: view.captions?.status, cueCount: view.captions?.cueCount, instant: view.captions?.instant }, { status: "ready", cueCount: 2, instant: 304.3 });
    } finally { r.controller.destroy(); }
});

test("a sidecar that fails to download reports failed with no cues", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 0, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=synthetic`, format: "vtt", timing_origin_seconds: 0 } });
    r.h.fake.script("/captions?token=synthetic", { status: 404 });
    try {
        await playMovie(r);
        r.avplay.tick(5000);
        const view = r.views[r.views.length - 1];
        assert.ok(view?.phase === "playing");
        assert.deepEqual({ text: view.captions?.text, status: view.captions?.status, cueCount: view.captions?.cueCount }, { text: "", status: "failed", cueCount: 0 });
    } finally { r.controller.destroy(); }
});

/** A German catalog landing: the language is shown and the file registered, as `loadShownLanguage` does. */
function landGerman(): void {
    setAppLanguage("de", SHIPPED_LANGUAGES, ["en-AU"]);
    registerCatalog("de", JSON.parse(readFileSync(new URL("../../src/i18n/catalog/de.json", import.meta.url), "utf8")) as Record<string, string>);
}
const audioLabels = (view: TrackView): string[] => view.audio.state === "ready" ? view.audio.choices.map(choice => `${choice.label} | ${choice.detail}`) : [];

test("refreshView sends the subtitles again in the order an Arabic catalog sorts them (#695)", async () => {
    const r = await rig();
    try {
        await playMovie(r);
        r.controller.setPaused(true);
        await settle(r);
        const ids = (): string[] => tracks(r).subtitles.map(choice => choice.id);
        const english = ids();
        setAppLanguage("ar", SHIPPED_LANGUAGES, ["en-AU"]);
        registerCatalog("ar", JSON.parse(readFileSync(new URL("../../src/i18n/catalog/ar.json", import.meta.url), "utf8")) as Record<string, string>);
        r.controller.refreshView();
        const arabic = ids();
        assert.deepEqual([...arabic].sort(), [...english].sort(), "the same tracks");
        // Arabic collation (Intl.Collator("ar")): الإسبانية (Spanish), الإنجليزية (English, both tracks), الفرنسية (French), اليابانية (Japanese).
        assert.deepEqual(arabic, ["file:42:subtitle:4", "file:42:subtitle:0", "file:42:subtitle:1", "file:42:subtitle:3", "file:42:subtitle:2"], `the exact Arabic order, not merely a different one: ${english.join(",")} -> ${arabic.join(",")}`);
    } finally { setAppLanguage(null); r.controller.destroy(); }
});

test("refreshView sends a paused view again in the shown language, and only when the screen asks", async () => {
    const r = await rig();
    try {
        await playMovie(r);
        r.controller.setPaused(true);
        await settle(r);
        assert.deepEqual(audioLabels(tracks(r)).slice(0, 2), ["English | EAC3 · 5.1 · Default", "Japanese | AAC · Stereo"]);
        const before = r.views.length;
        landGerman();
        assert.equal(r.views.length, before, "a landing catalog sends nothing by itself: the screen asks once no Select is held");
        r.controller.refreshView();
        assert.equal(r.views.length, before + 1);
        assert.deepEqual(audioLabels(tracks(r)).slice(0, 2), [`Englisch | EAC3 · 5.1 · ${translate("detail.trackDefault", undefined, "de")}`, `Japanisch | AAC · ${translate("detail.stereo", undefined, "de")}`]);
    } finally { setAppLanguage(null); r.controller.destroy(); }
});

// ApplePlaybackQuality.swift:63 (silo-apple b54fefb1) labels the automatic choice with Apple's options.auto.
test("the quality picker's Auto choice reads in the shown language", async () => {
    const r = await rig();
    try {
        r.server.next.push({ availableQualities: QUALITIES });
        await playMovie(r);
        landGerman();
        r.controller.refreshView();
        assert.deepEqual(tracks(r).quality?.choices[0], { id: "auto", label: "Automatisch" });
    } finally { setAppLanguage(null); r.controller.destroy(); }
});

test("refreshView leaves a loading view alone: a restore in progress is not replaced by playback controls", async () => {
    const r = await rig();
    try {
        await playMovie(r);
        r.controller.suspend();
        r.controller.restore();
        assert.deepEqual(last(r.views), { phase: "loading", title: "Movie", detail: "restoring" });
        const before = r.views.length;
        r.controller.refreshView();
        assert.equal(r.views.length, before, "nothing is sent while the stream is being restored");
    } finally { r.controller.destroy(); }
});

// --- #874: audio and subtitle evidence and failures ---

/** Gives file 42's embedded subtitle a synthetic label and cue text that must never reach a report. */
function taintSubtitleLabels(r: Rig): void {
    const file = r.server.file("42");
    r.server.files.set("42", { ...file, inventory: file.inventory.map(entry => ({ ...entry, label: "SYNTH_TRACK label" })) });
}

for (const lostAnswer of [false, true]) test(`a caption failure without a native fallback records ${lostAnswer ? "a connection loss" : "the HTTP status"}`, async () => {
    const r = await rig();
    taintSubtitleLabels(r);
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=gone`, format: "vtt", timing_origin_seconds: 0 } });
    const path = "/captions?token=gone";
    if (lostAnswer) r.h.fake.dropNextAnswer(path);
    else r.h.fake.script(path, { status: 503, text: "unavailable" });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "fra" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        const captured = r.controller.mediaFailure();
        assert.ok(captured !== undefined);
        assert.deepEqual([captured.failure.stage, captured.failure.out, captured.failure.code], ["caption_load", "failed", "caption_load_failed"]);
        const incident = mediaIncident(captured.trace, captured.failure);
        assert.equal(incident.cat, "audio_subtitles");
        assert.equal(incident.http, lostAnswer ? undefined : 503);
        assert.equal(incident.kind, lostAnswer ? "network" : undefined);
        assert.equal(incidentAutoEligible(incident), !lostAnswer);
        assert.ok(incident.t.includes("caption_load:fail:caption_load_failed"), incident.t.join(", "));
        const evidence = r.controller.mediaEvidence();
        assert.ok(evidence !== undefined);
        assert.deepEqual([evidence.subtitle.drawnBy, evidence.subtitle.load], ["overlay", "failed"]);
        const record = publicMediaEvidence(evidence);
        assert.equal("cues" in record.s, false, "a failed load reports no cue count");
        assert.doesNotMatch(JSON.stringify({ record, incident }), /SYNTH_TRACK/, "track labels never enter the record");
    } finally { r.controller.destroy(); }
});

test("#874 a caption file AVPlay stands in for is a recovered, manual-only caption-load incident", async () => {
    const r = await rig();
    r.server.next.push({ delivery: "original_http", subtitle: 1, subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=large`, format: "vtt", timing_origin_seconds: 0 } });
    const held = r.h.fake.hold("/captions?token=large");
    r.h.fake.script("/captions?token=large", { status: 200, text: "WEBVTT\n\n" + "x".repeat(4 * 1024 * 1024) });
    r.avplay.tracks = [{ index: 4, type: "TEXT", extra_info: JSON.stringify({ track_lang: "eng" }) }];
    try {
        await playMovie(r, { ...MOVIE, startSeconds: 0 });
        await settle(r);
        held.release();
        await settle(r);
        const captured = r.controller.mediaFailure();
        assert.ok(captured !== undefined);
        assert.deepEqual([captured.failure.stage, captured.failure.out], ["caption_load", "recovered"]);
        assert.equal(incidentAutoEligible(mediaIncident(captured.trace, captured.failure)), false);
        const evidence = r.controller.mediaEvidence();
        assert.deepEqual([evidence?.subtitle.drawnBy, evidence?.subtitle.load], ["avplay", "fallback"]);
    } finally { r.controller.destroy(); }
});

test("#874 an embedded subtitle switch refused with 409 and drawn by AVPlay is a recovered switch carrying the observed status", async () => {
    const { r, id } = await embeddedSwitchRig();
    try {
        r.h.fake.script(`/playback/${id}/replan`, problem(409, "conflict", "Conflict"));
        r.controller.selectSubtitle("file:42:subtitle:5");
        await settle(r);
        assertAVPlayDrawsFrench(r);
        const captured = r.controller.mediaFailure();
        assert.ok(captured !== undefined);
        assert.deepEqual([captured.failure.stage, captured.failure.out, captured.failure.code, captured.failure.http], ["subtitle_switch", "recovered", "http_409", 409]);
        assert.deepEqual(r.controller.mediaEvidence()?.switch, { kind: "subtitle", result: "recovered", code: "http_409" });
        assert.equal(incidentAutoEligible(mediaIncident(captured.trace, captured.failure)), false, "AVPlay rescued it, so it stays manual");
    } finally { r.controller.destroy(); }
});

test("#874 an unavailable subtitle selection is an expected refusal; the next switch that plays settles as succeeded", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.selectSubtitle("file:42:subtitle:0");
    await settle(r);
    assert.equal(tracks(r).change.state, "refused");
    const refused = r.controller.mediaFailure();
    assert.ok(refused !== undefined);
    assert.deepEqual([refused.failure.stage, refused.failure.out, refused.failure.code], ["subtitle_switch", "refused", "subtitle_burn_in_source_unsupported"]);
    assert.equal(incidentAutoEligible(mediaIncident(refused.trace, refused.failure)), false);

    r.controller.selectSubtitle("file:42:subtitle:2");
    await settle(r);
    await playReplacement(r);
    assert.deepEqual(r.controller.mediaEvidence()?.switch, { kind: "subtitle", result: "ok" });
    assert.equal(r.controller.mediaFailure()?.failure.n, 1, "a success adds no failure");
});

test("#874 a successful audio change reports the source track and AVPlay's own audio row separately from the plan", async () => {
    const r = await rig();
    await playMovie(r);
    r.controller.selectAudio("file:42:audio:1");
    assert.deepEqual(r.controller.mediaEvidence()?.switch, { kind: "audio", result: "pending" });
    await settle(r);
    await playReplacement(r);
    const evidence = r.controller.mediaEvidence();
    assert.ok(evidence !== undefined);
    assert.deepEqual(evidence.switch, { kind: "audio", result: "ok" });
    assert.equal(r.controller.mediaFailure(), undefined);
    // File 42's second audio_tracks row; the plan's ordinal names it.
    assert.deepEqual([evidence.audio.language, evidence.audio.source], ["ja", { codec: "aac", channels: 2 }]);
    // AVPlay's current AUDIO row in the fake: `audio/mpeg`, two channels.
    assert.deepEqual(evidence.audio.observed, { codec: "mpeg", channels: 2 });
    assert.deepEqual(publicMediaEvidence(evidence).a.obs, { c: "mpeg", ch: 2 });
});

test("#874 subtitles Off reports nothing drawn, no load and no cue count", async () => {
    const r = await rig();
    r.server.next.push({ subtitle: 1 });
    await playMovie(r);
    r.controller.selectSubtitle(undefined);
    await settle(r);
    await playReplacement(r);
    const evidence = r.controller.mediaEvidence();
    assert.ok(evidence !== undefined);
    assert.deepEqual([evidence.subtitle.mode, evidence.subtitle.drawnBy, evidence.subtitle.load, evidence.switch], ["off", "none", "not_needed", { kind: "subtitle", result: "ok" }]);
    const record = publicMediaEvidence(evidence);
    assert.deepEqual(record.s, { mode: "off", via: "none", ld: "not_needed", sec: false });
});

function hlsOverlayShape(
    delivery: "server_remux_hls" | "server_transcode_hls",
    st: string,
    overrides: Partial<NonNullable<Rig["server"]["next"][number]>> = {},
) {
    return {
        delivery,
        protocol: "hls",
        container: "hls",
        url: (id: string) => `/api/v2/stream/${id}/master.m3u8?st=${st}`,
        timeline: {
            source_start_seconds: 115,
            stream_origin_seconds: 0,
            player_start_seconds: 115,
            timeline_offset_seconds: 0,
        },
        ...overrides,
    };
}

for (const delivery of ["server_remux_hls", "server_transcode_hls"] as const) {
    test(`downloading an overlay subtitle during ${delivery} keeps AVPlay open and renders cues (#1089)`, async () => {
        const r = await rig();
        try {
            r.server.next.push(hlsOverlayShape(delivery, "s1"));
            const id = await playMovie(r, { ...MOVIE, startSeconds: 115 });
            assert.equal(r.avplay.positionMs, 115000);

            r.h.fake.script("/subtitles/providers/status", { status: 200, body: { schema_version: 1, enabled: true, providers: ["opensubtitles"], revision: "r", state: "available", allowed: true } });
            r.h.fake.script("/settings/contract", { status: 200, body: { option_sets: { playback_subtitle_languages: { options: [{ value: "en", label: "English" }] } } } });
            r.h.fake.script("/subtitles/search", { status: 200, body: { results: [{ id: "opaque-result", provider: "opensubtitles", language: "en", release_name: "Example.Release", format: "srt", score: 82, downloads: 12, hearing_impaired: false }], warnings: [] } });
            r.h.fake.script("/subtitles/download", { status: 200, body: { subtitle: { id: "7", media_file_id: "42", provider: "opensubtitles", language: "en", format: "srt", release_name: "Example.Release", score: 82, hearing_impaired: false, created_at: "2026-01-02T03:04:05.678Z" } } });

            r.controller.subtitleTool({ kind: "search-open" });
            await settle(r);
            r.controller.subtitleTool({ kind: "search-language", code: "en" });
            await settle(r);

            const file = r.server.files.get("42");
            assert.ok(file !== undefined);
            const lastIndex = file.inventory.length - 1;
            r.server.files.set("42", {
                ...file,
                inventory: file.inventory.map((entry, index) => index === lastIndex ? { ...entry, sync_key: "stored-7" } : entry),
            });
            r.h.fake.script("/captions?token=dl7", { status: 200, text: "WEBVTT\n\n01:50.000 --> 02:10.000\nDownloaded HLS line" });
            r.server.next.push(
                hlsOverlayShape(delivery, "s1"),
                hlsOverlayShape(delivery, "s1", {
                    subtitle: 4,
                    subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=dl7`, format: "vtt", timing_origin_seconds: 0 },
                }),
            );

            const callsBefore = r.avplay.calls.length;
            const urlsBefore = r.avplay.urls.length;
            r.controller.subtitleTool({ kind: "search-download", key: "opensubtitles:opaque-result" });
            for (let step = 0; step < 8; step++) await r.h.clock.advance(0);

            assert.equal(r.avplay.urls.length, urlsBefore, "no stream reopen across stored refresh and selection");
            assert.equal(
                r.avplay.calls.slice(callsBefore).some(call => call === "close" || call.startsWith("open ") || call === "prepareAsync" || call.startsWith("seekTo ")),
                false,
                `unexpected transport restart calls: ${r.avplay.calls.slice(callsBefore).join(", ")}`,
            );
            assert.equal(r.avplay.state, "PLAYING");
            assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:4");
            const view = last(r.views);
            assert.ok(view.phase === "playing");
            assert.equal(view.captions?.text, "Downloaded HLS line");
            assert.ok(r.server.sessions.get(id) !== undefined);
        } finally { r.controller.destroy(); }
    });
}

test("switching overlay tracks and Off on HLS keeps AVPlay open without reopening (#1089)", async () => {
    const r = await rig();
    try {
        r.h.fake.script("/captions?token=en", { status: 200, text: "WEBVTT\n\n01:50.000 --> 02:10.000\nEnglish HLS" });
        r.h.fake.script("/captions?token=fr", { status: 200, text: "WEBVTT\n\n01:50.000 --> 02:10.000\nFrench HLS" });
        r.server.next.push(hlsOverlayShape("server_remux_hls", "s1", {
            subtitle: 0,
            subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=en`, format: "vtt", timing_origin_seconds: 0 },
        }));
        await playMovie(r, { ...MOVIE, startSeconds: 115 });

        const callsBefore = r.avplay.calls.length;
        const urlsBefore = r.avplay.urls.length;

        r.server.next.push(
            hlsOverlayShape("server_remux_hls", "s1", {
                subtitle: 1,
                subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=fr`, format: "vtt", timing_origin_seconds: 0 },
            }),
            hlsOverlayShape("server_remux_hls", "s1", { clearSubtitle: true }),
        );

        r.controller.selectSubtitle("file:42:subtitle:1");
        await settle(r);
        let view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.captions?.text, "French HLS");
        assert.equal(tracks(r).selectedSubtitleId, "file:42:subtitle:1");

        r.controller.selectSubtitle(undefined);
        await settle(r);
        view = last(r.views);
        assert.ok(view.phase === "playing");
        assert.equal(view.captions?.text ?? "", "");
        assert.equal(tracks(r).selectedSubtitleId, undefined);
        assert.equal(r.avplay.urls.length, urlsBefore);
        assert.equal(
            r.avplay.calls.slice(callsBefore).some(call => call === "close" || call.startsWith("open ") || call === "prepareAsync" || call.startsWith("seekTo ")),
            false,
        );
        r.avplay.listener?.onerror("PLAYER_ERROR_NOT_SUPPORTED_FORMAT");
        assert.equal(r.controller.incidentTrace()?.first?.stage, "playing");
    } finally { r.controller.destroy(); }
});

test("HLS overlay replans still reopen when URL, delivery, timeline, recipe, or burn-in changes (#1089)", async () => {
    type CaseShape = Partial<NonNullable<Rig["server"]["next"][number]>> & { readonly burnIn?: boolean };
    const cases: readonly [string, CaseShape][] = [
        ["url path", { url: (id: string) => `/api/v2/stream/${id}/variant.m3u8?st=s1` }],
        ["renewed st", { url: (id: string) => `/api/v2/stream/${id}/master.m3u8?st=s2` }],
        ["non-st query", { url: (id: string) => `/api/v2/stream/${id}/master.m3u8?st=s1&v=2` }],
        ["delivery", { delivery: "server_transcode_hls" }],
        ["timeline", { timeline: { source_start_seconds: 115, stream_origin_seconds: 110, player_start_seconds: 5, timeline_offset_seconds: 110 } }],
        ["recipe", { recipeKbps: 4000 }],
        ["burn_in", { burnIn: true }],
    ];

    for (const [label, { burnIn, ...override }] of cases) {
        const r = await rig();
        try {
            r.server.next.push(hlsOverlayShape("server_remux_hls", "s1"));
            await playMovie(r, { ...MOVIE, startSeconds: 115 });
            const urlsBefore = r.avplay.urls.length;
            const replanShape = hlsOverlayShape("server_remux_hls", "s1", {
                subtitle: 1,
                ...(burnIn === true ? {} : { subtitleArtifact: { url: `${r.h.fake.origin}/api/v2/captions?token=fr`, format: "vtt", timing_origin_seconds: 0 } }),
                ...override,
            });
            r.h.fake.script("/captions?token=fr", { status: 200, text: "WEBVTT\n\n01:50.000 --> 02:10.000\nFrench HLS" });
            r.server.next.push(replanShape);

            r.controller.selectSubtitle("file:42:subtitle:1");
            await settle(r);
            assert.equal(r.avplay.urls.length, urlsBefore + 1, `${label}: expected reopen`);
            assert.equal(r.avplay.state, "IDLE", `${label}: replacement waiting on prepareAsync`);
        } finally { r.controller.destroy(); }
    }
});
